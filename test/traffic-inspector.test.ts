import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyProtocol, testOrigin, TrafficSummary } from '../src/discovery/traffic-inspector.js';

test('traffic diagnostics require explicit loopback origin and no URL secrets', () => {
  assert.equal(testOrigin('https://127.0.0.1:8443/'), 'https://127.0.0.1:8443');
  for (const url of ['https://example.com', 'http://localhost:8080', 'http://user:secret@127.0.0.1',
    'http://127.0.0.1/?token=secret', 'http://127.0.0.1/private', 'file:///etc/passwd']) {
    assert.throws(() => testOrigin(url));
  }
});

test('recognizes bounded protocol families without retaining header values', () => {
  assert.equal(classifyProtocol('text/event-stream; charset=utf-8'), 'sse');
  assert.equal(classifyProtocol('application/grpc-web+proto'), 'grpc');
  assert.equal(classifyProtocol('application/x-ndjson'), 'ndjson');
  assert.equal(classifyProtocol('application/problem+json'), 'json');
  assert.equal(classifyProtocol('unknown-secret'), 'other');
});

test('report contains only bounded status classes and aggregate measurements', () => {
  const summary = new TrafficSummary();
  summary.record('sse', 'POST', 201, 10, 200);
  summary.record('sse', 'POST', 202, 20, 400);
  summary.record('other', 'secret-method', 999, Number.NaN);
  summary.drop();
  summary.fail();
  const result = summary.snapshot();
  assert.equal(result.exchanges.length, 2);
  assert.equal(result.exchanges[0]?.count, 2);
  assert.equal(result.exchanges[0]?.duration_ms_mean, 15);
  assert.equal(result.exchanges[0]?.response_bytes_reported, 600);
  assert.equal(result.exchanges[1]?.method, 'OTHER');
  assert.equal(result.dropped, 1);
  assert.equal(result.failed, 1);
  assert.ok(!JSON.stringify(result).includes('secret-method'));
});
