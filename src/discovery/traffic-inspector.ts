/** Opt-in, fresh-context diagnostics for a user-controlled test origin.
 * Never attaches to an existing authenticated browser or inspects credentials,
 * payloads, raw URL paths, query strings, or WebSocket frames.
 */
import { chromium, type Page, type Request } from 'playwright';

export type Protocol = 'sse' | 'ndjson' | 'json' | 'grpc' | 'websocket' | 'other';
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'OTHER';
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const MAX_PENDING = 256;

export function testOrigin(input: string): string {
  const url = new URL(input);
  if (!['127.0.0.1', '[::1]'].includes(url.hostname)
      || !['https:', 'http:'].includes(url.protocol)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Traffic diagnostics require a numeric loopback test origin without credentials or path');
  }
  return url.origin;
}

export function classifyProtocol(contentType: string): Protocol {
  const type = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (type === 'text/event-stream') return 'sse';
  if (['application/x-ndjson', 'application/ndjson', 'application/json-seq'].includes(type)) return 'ndjson';
  if (/^application\/grpc(?:-web)?(?:\+[a-z0-9-]+)?$/.test(type)) return 'grpc';
  if (type === 'application/json' || /^application\/[a-z0-9.-]+\+json$/.test(type)) return 'json';
  return 'other';
}

interface Summary {
  protocol: Protocol;
  method: Method;
  status: number;
  count: number;
  duration_ms_total: number;
  response_bytes_reported: number;
  response_size_known: number;
}

export class TrafficSummary {
  private readonly records = new Map<string, Summary>();
  private dropped = 0;
  private failed = 0;

  record(protocol: Protocol, method: string, status: number, duration: number, bytes?: number): void {
    const normalized: Method = METHODS.has(method) ? method as Method : 'OTHER';
    const code = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
    // Group by status class; fixed cardinality even for hostile peers.
    const group = Math.floor(code / 100) * 100;
    const key = protocol + ':' + normalized + ':' + group;
    let item = this.records.get(key);
    if (!item) {
      item = { protocol, method: normalized, status: group, count: 0,
        duration_ms_total: 0, response_bytes_reported: 0, response_size_known: 0 };
      this.records.set(key, item);
    }
    item.count++;
    item.duration_ms_total += Number.isFinite(duration) ? Math.max(0, Math.min(duration, 120_000)) : 0;
    if (bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) {
      item.response_bytes_reported += Math.min(bytes, 1_000_000_000);
      item.response_size_known++;
    }
  }

  drop(): void { this.dropped++; }
  fail(): void { this.failed++; }

  snapshot() {
    return {
      version: 1, scope: 'loopback-test-origin', dropped: this.dropped, failed: this.failed,
      exchanges: [...this.records.values()].map(item => ({ ...item,
        duration_ms_mean: Math.round(item.duration_ms_total / item.count * 100) / 100
      })),
    };
  }
}

export function observeTestPage(page: Page, origin: string, summary: TrafficSummary): () => void {
  const allowed = testOrigin(origin);
  const starts = new Map<Request, number>();
  let active = true;
  const sameOrigin = (value: string): boolean => {
    try {
      const url = new URL(value);
      if (url.protocol === 'ws:') url.protocol = 'http:';
      if (url.protocol === 'wss:') url.protocol = 'https:';
      return url.origin === allowed;
    } catch { return false; }
  };
  const onRequest = (request: Request): void => {
    if (!sameOrigin(request.url())) return;
    if (starts.size >= MAX_PENDING) { summary.drop(); return; }
    starts.set(request, performance.now());
  };
  const onFailed = (request: Request): void => {
    if (starts.delete(request)) summary.fail();
  };
  const onFinished = (request: Request): void => {
    const start = starts.get(request);
    if (start === undefined) return;
    // Keep the slot reserved through async metadata reads.
    const duration = performance.now() - start;
    void (async () => {
      try {
        const response = await request.response();
        if (!response || !active) return;
        // Read only the two allowlisted header names, never allHeaders().
        const type = await response.headerValue('content-type');
        const length = await response.headerValue('content-length');
        if (!active) return;
        summary.record(classifyProtocol(type ?? ''), request.method(), response.status(),
          duration, length !== null && /^\d{1,15}$/.test(length) ? Number(length) : undefined);
      } catch { if (active) summary.fail(); }
      finally { starts.delete(request); }
    })();
  };
  const onSocket = (socket: { url(): string }): void => {
    if (sameOrigin(socket.url())) summary.record('websocket', 'GET', 0, 0);
  };
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  page.on('requestfailed', onFailed);
  page.on('websocket', onSocket);
  return () => {
    active = false;
    page.off('request', onRequest);
    page.off('requestfinished', onFinished);
    page.off('requestfailed', onFailed);
    page.off('websocket', onSocket);
    starts.clear();
  };
}

export async function runTrafficInspector(args: string[]): Promise<number> {
  if (args.length < 1 || args.length > 2) {
    console.error('Usage: kitt-reverse-proxy inspect-traffic <loopback-origin> [seconds:1..120]');
    return 2;
  }
  let origin: string;
  try { origin = testOrigin(args[0]!); }
  catch { console.error('Invalid loopback test origin'); return 2; }
  const seconds = args[1] === undefined ? 30 : Number(args[1]);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) {
    console.error('Duration must be an integer from 1 to 120 seconds');
    return 2;
  }
  // Fresh browser, no imported storage or user profile; TLS verification remains on.
  const browser = await chromium.launch({ headless: false, chromiumSandbox: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // Restrict ordinary browser requests to the test origin; do not forward
    // external resources or access existing sessions.
    await context.route('**/*', route => {
      try {
        if (new URL(route.request().url()).origin === origin) return route.continue();
      } catch { /* deny malformed URL */ }
      return route.abort();
    });
    // Playwright routing is separate for WebSockets.
    await context.routeWebSocket('**/*', ws => {
      try {
        const url = new URL(ws.url());
        if (url.protocol === 'ws:') url.protocol = 'http:';
        if (url.protocol === 'wss:') url.protocol = 'https:';
        if (url.origin === origin) { ws.connectToServer(); return; }
      } catch { /* deny malformed URL */ }
      ws.close();
    });
    const page = await context.newPage();
    const summary = new TrafficSummary();
    const detach = observeTestPage(page, origin, summary);
    try {
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await new Promise<void>(resolve => {
        const timer = setTimeout(finish, seconds * 1000);
        function finish() {
          clearTimeout(timer);
          page.off('close', finish);
          resolve();
        }
        page.once('close', finish);
        if (page.isClosed()) finish();
      });
      console.log(JSON.stringify(summary.snapshot(), null, 2));
    } catch {
      console.error('Test navigation failed; verify the local origin and certificate');
      return 1;
    } finally { detach(); }
    return 0;
  } finally { await browser.close(); }
}
