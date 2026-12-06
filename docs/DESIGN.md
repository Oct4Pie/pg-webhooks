# CommitRelay design

CommitRelay is for small backend teams that already write to Postgres and want to send business events to customer or partner endpoints. They need to commit the business change and the intent to deliver together, then see and fix delivery failures without running a webhook server or granting logical replication access.

The [pg_net retry issue](https://github.com/supabase/pg_net/issues/110) and [Supabase retries discussion](https://github.com/orgs/supabase/discussions/17664) describe missing retry orchestration. The [multi-insert issue](https://github.com/supabase/pg_net/issues/86) is a historical report of lost sends under load. Recent requests ask for [Standard Webhooks signing](https://github.com/orgs/supabase/discussions/54157) and [HTTP push with a dead-letter queue](https://github.com/orgs/supabase/discussions/54447). A [third-party Supabase guide](https://hookdeck.com/webhooks/platforms/guide-to-supabase-webhooks-features-and-best-practices) also describes limited retries in some configurations. The product gap is one transaction, durable delivery state, signatures and operator-controlled replay.

## Architecture

```mermaid
flowchart LR
    App[Producer transaction] --> PG[(Postgres events and outbox)]
    PG -. optional pg_net wakeup .-> W[Worker API and dashboard]
    Cron[Minute cron] --> Sweep[Sweep Durable Object]
    W --> Sweep
    Sweep -->|Due endpoint IDs| PG
    Sweep --> Gate[Durable Object per endpoint]
    Gate -->|Claim and finalize via Hyperdrive| PG
    Gate --> R2[(R2 large bodies)]
    Gate -->|Signed HTTPS POST| Receiver[Receiver]
    W -->|Manage and replay via Hyperdrive| PG
```

- Enqueue snapshots current subscriptions into one outbox row per endpoint in the caller's transaction. Each event type and idempotency key identify one event until retention removes it. The first payload wins. SQL calls and insert triggers use the same enqueue function.
- Each claim is a short transaction using SKIP LOCKED. It commits a fresh fencing token, expiration and attempt record atomically. A stale claimant cannot finalize after lease expiration or overwrite another claim. Expired attempts consume the budget since a receiver may already have seen them.
- Delivery is at least once within the configured attempt budget. Receivers deduplicate by the stable delivery ID and commit their side effect with that deduplication record. A network timeout or Worker loss after the receiver commits can cause duplicates. Ordering is unspecified. Replay creates a new delivery ID and retains the source ID.
- The sweep alarm re-arms before dispatch. Cron repairs missing alarms and runs retention. The optional pg_net doorbell accelerates wakeup after commit and carries no event data. It sends at most one wakeup per transaction. Endpoints have isolated concurrency and persistent rolling rate budgets in their Durable Objects.
- Postgres is the initial durable payload store. Large bodies are copied under deterministic keys to R2 before the database reference replaces the inline payload. Retention records object deletion work in Postgres so it can retry across failures. Inline and R2 paths send the same JSON bytes.
- Each signing secret is encrypted with a random data key. A Worker secret wraps the data key. Rotation changes the current endpoint secret and keeps the former secret active for a bounded overlap. The API discloses fresh signing secrets once.
- Endpoint URLs use HTTPS on port 443. The transport resolves A and AAAA records, checks address ranges, dials a checked IP, and validates TLS against the configured host. It never follows redirects. Cloudflare blocks raw TCP to its own IP ranges. An [open workerd report](https://github.com/cloudflare/workerd/issues/6903) describes missing SNI on pinned sockets on the production edge. The transport fails closed and production receiver compatibility needs a smoke test.
- Use the direct Neon URL for migrations and the pooled URL for application traffic. Worker database access uses Hyperdrive with caching disabled. Hyperdrive supplies request pooling over a restricted origin login. Claims need transaction locks only.

## Alternatives

pg_net alone is convenient for best-effort notifications. It is useful as a doorbell here. Publishing directly to QStash adds a separate HTTP write to the producer flow. Sequin uses logical replication and works well when the producer cannot change. Hasura and Svix can own webhook infrastructure when teams already run them or want their broader platforms. A separate Cloudflare queue would add a second durability boundary and leave the system needing the SQL outbox and sweeper anyway.

## Failure and capacity limits

- Each alarm looks at up to 24 due endpoints, starting after the last endpoint processed. Each endpoint gate takes one batch at a time, with an upper bound on work between sweeps. Its durable rate window counts admitted HTTP attempts and the worker holds its concurrency slots through finalization. The observed receiver arrival rate also depends on DNS and network latency.
- A final expired lease creates a dead letter even when no HTTP response was recorded. Operators can distinguish an expired attempt from an HTTP failure in attempt history.
- R2 uses a staged object key in the event row. If a write fails, Postgres still has the bytes. Repeat uploads use the same key and bytes. An event leaves the database only after retention and removal of its delivery references. The garbage table survives a failure between deleting the database row and deleting the object.
- SQL owners can inspect queued payloads, which are stored under the database or bucket's normal access controls. Per-endpoint signing secrets use the additional envelope protection. Keep the R2 bucket private and keep the KEK separate from database and bucket backups.
- Revoking or disabling an endpoint may leave an already admitted request in flight. Paused deliveries keep their original endpoint and remain visible while disabled.
