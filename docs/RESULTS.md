# Local results

Measured on an Apple M5 Max with 18 CPU cores, 128 GiB RAM, macOS 27.0.1, Node 22.18.0, and Docker Engine 29.5.2 in Colima. The engine ran Postgres 15 Alpine in Docker and Worker code in Miniflare workerd. The Supabase CLI integration ran Postgres 17.11 with pg_net 0.20.4.

## Burst delivery

```sh
npm ci && npm run load
```

Each run committed 800 distinct events in one SQL statement, evenly distributed across eight endpoints. Each body had a 1,024-byte content field plus the JSON envelope and event number. The endpoint concurrency limit was eight and its rate cap was 1,000 attempts per second. The Miniflare service-binding receiver verified each request using the official `standardwebhooks` library and returned HTTP 204. The receiver recorded its own completion immediately after verification.

Throughput divides delivered rows by elapsed time from the enqueue statement's return to the poll that observed all terminal rows. Latency measures from the same commit acknowledgment to signature verification at the receiver. The sweeper ran on its two-second alarms. Burst timing against those alarms affects the spread between runs.

| Run | Enqueue (ms) | Deliveries/s | p50 (ms) | p95 (ms) | p99 (ms) | Invalid signatures or duplicate IDs |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 55.0 | 348.7 | 360.9 | 2,172.0 | 2,203.3 | 0 |
| 2 | 52.0 | 351.9 | 307.2 | 2,187.4 | 2,216.1 | 0 |
| 3 | 56.9 | 188.9 | 2,433.5 | 4,166.4 | 4,196.7 | 0 |

The burst measurements include Postgres, the local Hyperdrive binding, the sweeper and endpoint gates, signing, receiver verification, and durable finalization. WAN, public DNS and TLS, real Hyperdrive, and R2 transfer use a different path and are outside these measurements.

## Behavior under failure

- A rolled-back producer transaction sent zero requests. Two concurrent same-key appends yielded one event and one valid delivery.
- An interrupted Worker left a leased attempt. The test accelerated expiry while the Worker was down, then observed two requests with one stable delivery ID and one surviving final result. Fencing also rejected the old token explicitly.
- A scripted receiver returned 429 with a three-second Retry-After, then two 503s. The test verified the retry delay, stable ID and dead-letter entry.
- The endpoint gate delivered seven requests with at most two active receivers and at most three starts in the tested rolling one-second window.
- Supabase's pg_net returned one HTTP 202 after a two-row commit and the Worker delivered both events. The rollback produced no doorbell and no event.
- Browser replay was exercised against the running demo. Five initial deliveries succeeded, three failed with a visible HTTP 422, and one failed event replayed successfully after the fixture recovered.
