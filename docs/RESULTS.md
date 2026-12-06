# Local results

Apple M5 Max (18 cores, 128 GiB), macOS 27.0.1, Node 22.18.0, Docker Engine 29.5.2 in Colima, Postgres 15 Alpine, and Miniflare workerd.

`npm ci && npm run load`: 800 events in one statement, eight endpoints, 1,024-byte field plus JSON envelope and event number. Per endpoint: eight concurrent requests, 1,000 attempts/s. Local `standardwebhooks` verifier returns 204.

| Run | Enqueue (ms) | Deliveries/s | p50 (ms) | p95 (ms) | p99 (ms) | Bad signatures or duplicate IDs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 55.0 | 348.7 | 360.9 | 2,172.0 | 2,203.3 | 0 |
| 2 | 52.0 | 351.9 | 307.2 | 2,187.4 | 2,216.1 | 0 |
| 3 | 56.9 | 188.9 | 2,433.5 | 4,166.4 | 4,196.7 | 0 |

From commit acknowledgment to signature verification (latency) or finalization poll (throughput). Two-second alarms affect burst timing. The local binding excludes WAN, public DNS, TLS, real Hyperdrive, and R2 transfer.

- Rollback: zero requests. Two concurrent same-key writes: one event and delivery.
- Restart after forced expiry: two requests, same ID, one final result. Old token rejected.
- Three-second Retry-After (429), then two 503s: dead letter.
- Seven requests: two active at most, three starts per tested 980 ms window.
- Supabase CLI (Postgres 17.11, pg_net 0.20.4): two-row commit, one HTTP 202 wakeup, both deliveries. Rollback sent neither.
- Browser demo: five successes, three 422s, one successful replay.
