# Design

```mermaid
flowchart LR
    App[Producer transaction] --> PG[(Postgres outbox)]
    PG -. pg_net after commit .-> API[Worker dashboard and API]
    Cron[Minute cron] --> Sweep[Sweep Durable Object]
    API --> Sweep
    API <-->|Hyperdrive| PG
    Sweep <-->|Due endpoints| PG
    Sweep --> Gate[Durable Object per endpoint]
    Gate <-->|Claim and finish via Hyperdrive| PG
    Gate <--> R2[(Large payloads)]
    Gate -->|Signed HTTPS POST| Receiver[Receiver]
```

- Use a SQL outbox so the write and delivery intent commit together. A separate HTTP publish can fail after commit, and logical replication requires replication access.
- Commit a 60-second lease, fencing token, and attempt together with `SKIP LOCKED` so HTTP runs outside the transaction. Expiry uses up an attempt because the receiver may already have acted. A final expired attempt becomes a dead letter.
- Keep the same delivery ID on retries so the receiver can deduplicate after a timeout. Delivery is at least once within the attempt budget, with no ordering guarantee. Replay gets a fresh ID for an intentional resend.
- Re-arm the two-second alarm before dispatch so the next sweep survives a failed batch. Minute cron repairs alarms and runs retention. The optional pg_net doorbell sends at most one wakeup per transaction, with no event data. A second queue would still need the outbox and sweeper.
- Rotate through up to 24 due endpoints per sweep so busy endpoints leave room for others. Each endpoint has its own rolling one-second rate budget and holds concurrency slots through finalization. Disabling an endpoint leaves queued deliveries in place and an admitted request can still finish.
- Stage bodies over 64 KiB under a deterministic R2 key and keep the SQL copy until upload succeeds. A direct-to-R2 write would put the first durable copy outside the producer transaction. Keep deletion work in Postgres until R2 acknowledges it.
- Wrap each signing key's data key with a Worker secret so SQL backups alone cannot decrypt signing keys. Payloads use the database and private bucket's access controls. Keep the wrapping key separate from both backups.
- Resolve A and AAAA records, dial a checked public IP on port 443, and verify TLS against the receiver hostname. A hostname dial could resolve again after validation. Delivery stops at redirects.

Cloudflare blocks raw TCP to its own IP ranges. The workerd report describes missing SNI on pinned sockets. Delivery fails if TLS validation fails. Test your receiver's hostname before going live. See the [Workers TCP restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) and [workerd SNI report](https://github.com/cloudflare/workerd/issues/6903).
