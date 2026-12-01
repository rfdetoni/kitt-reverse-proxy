# Traffic inspector: controlled test diagnostics

`kitt-reverse-proxy inspect-traffic https://127.0.0.1:8443 30`

Use this opt-in CLI to diagnose **your own local test service**, using an
ordinary trusted TLS certificate. It starts a fresh visible browser with
no saved authentication or imported browser storage. The numeric
loopback origin must be supplied explicitly. Ordinary requests and
WebSockets to other origins are blocked by browser routing.

The JSON report includes protocol families (SSE, NDJSON, JSON, gRPC by
MIME type, and WebSocket creation), HTTP method, status class, count,
mean completed-request duration, and advertised Content-Length when
available. Open streams may be absent from completed-request statistics.
The size is a header estimate, not measured wire bytes. The inspector
does not decode WebSocket or gRPC frames, infer model names or discover
private endpoint paths. It never reads bodies, cookies, authorization
headers or credentials, and never records full URLs. It does not perform
TLS interception, install certificates, attach to other apps or relay
requests using captured tokens. No data is persisted and the browser
closes after the bounded observation period. Browser sandbox and TLS
verification are enabled; no fallback disables them.

The existing KITT provider registry remains the way to connect inference
adapters for documented, authorized endpoints.
