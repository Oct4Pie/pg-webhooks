# CommitRelay

CommitRelay sends signed, retried webhooks from your Postgres transactions. It gives backend teams using plain Postgres, Supabase, or Neon a delivery log, dead letters, and replay without a separate webhook server or CDC.

A database update and a separate publish call can fail on opposite sides of a commit. Teams using Supabase also ask for retry orchestration and for signed HTTP push with a dead-letter queue. CommitRelay stores the outbox in the transaction and moves delivery to a Cloudflare Worker. [pg_net retries](https://github.com/supabase/pg_net/issues/110) · [Supabase retry discussion](https://github.com/orgs/supabase/discussions/17664) · [Signed push request](https://github.com/orgs/supabase/discussions/54447)

![CommitRelay dashboard showing delivered and failed events with attempt counts and replay actions](docs/media/deliveries.png)

## Try it locally

From a checkout, run this with Node 22+ and Docker.

```sh
npm ci && npm run demo
```

Open the printed dashboard URL and unlock it with the printed local key. Open **Failed**, inspect the HTTP 422 attempt, then choose **Replay**. Refresh **All deliveries** to see the replay succeed with a new delivery ID. The demo starts Docker Postgres, local workerd, and a receiver that verifies each signature with the official Standard Webhooks library. Ctrl+C removes the demo database and stops the Worker. For a non-interactive check, run `npm run demo -- --smoke`.

## Use your own database

Use [the deployment steps](docs/ROADMAP.md#deploy-to-cloudflare) for the Worker and follow [the API reference](docs/API.md) to register your first endpoint. Postgres 15+ needs no extensions. For managed databases, apply the plain SQL migration with `psql`. For a self-managed PostgreSQL server with PGXS, run `make install` with access to the server's extension directory and then `CREATE EXTENSION commitrelay;` in the database. Both routes install the same SQL. To set up restricted database roles, use `sql/grants.sql`.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](docs/ROADMAP.md#deploy-button-for-a-public-fork)

### Supabase in 5 minutes

With the Worker and its endpoint ready, copy the direct URL from your Supabase Connect panel as `DATABASE_URL_UNPOOLED`. Apply the migration and grants from the deployment guide, or apply the SQL in the Supabase SQL Editor. Grant the producer function to your trusted server-side database role. Keep `webhooks` out of Data API exposed schemas.

Optional faster wakeup uses [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net). Enable it and run this against your migration connection. Use the separate doorbell secret from your Worker deployment.

```sh
psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions'
psql "$DATABASE_URL_UNPOOLED" -X -1 -v ON_ERROR_STOP=1 -f sql/doorbell.sql
psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 \
  -v doorbell_url="$WORKER_URL/doorbell" -v doorbell_key="$DOORBELL_KEY" <<'SQL'
INSERT INTO webhooks.doorbell (url, token)
VALUES (:'doorbell_url', :'doorbell_key')
ON CONFLICT (singleton) DO UPDATE SET url = excluded.url, token = excluded.token;
SQL
```

Some Supabase database roles can read queued pg_net headers. The dedicated key can wake the sweep and has no permission to manage deliveries. [Supabase pg_net header access](https://supabase.com/kb/troubleshooting/database-roles-can-read-request-headers-queued-by-pg_net-ad6357)

### Neon in 5 minutes

Copy the direct Neon connection string as `DATABASE_URL_UNPOOLED` for the migration and grants. Use your branch's pooled `DATABASE_URL` for writes from the application. For the Worker, give Hyperdrive the direct origin with the restricted runtime role as shown in the [deployment steps](docs/ROADMAP.md#deploy-to-cloudflare). The minute cron starts and repairs the fast sweeper. [Cloudflare Neon integration](https://developers.cloudflare.com/workers/databases/third-party-integrations/neon/)

After registering a subscriber for the event, put enqueue beside your business write.

```sql
BEGIN;
-- Write your business changes here.
SELECT webhooks.enqueue('invoice.paid', '{"invoice_id":902,"amount":1900}', 'invoice:902:paid');
COMMIT;
```

## How it compares

| Project | Starts from | Use it when |
|---|---|---|
| CommitRelay | SQL outbox in the producer transaction | You control the transaction and want signed delivery, attempts, and replay with Workers. |
| [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net) | Asynchronous SQL HTTP | You need a low-friction notification or want to build custom delivery handling. |
| [QStash](https://upstash.com/docs/qstash/howto/publishing) | An HTTP publish call | You already have a reliable handoff from the database, or your producers publish outside Postgres. |
| [Sequin](https://sequinstream.com/docs/reference/configuration) | Postgres logical replication | You want to capture row changes without editing writers. |
| [Svix](https://www.svix.com/open-source-webhook-service/) | An outbound webhook service | You want a mature delivery service and customer portal and can publish to it from the app. |

## Verification

Three 800-delivery bursts on an Apple M5 Max reached **189–352 deliveries per second**. All 2,400 requests verified with the official Standard Webhooks library. Across those runs, p95 commit-to-receiver latency was 2.17–4.17 seconds. The receiver ran locally. [Workload and per-run measurements](docs/RESULTS.md)

Run the same command as CI from a fresh checkout.

```sh
npm ci && npm test
```

The suite runs the Worker and Durable Objects in Miniflare, Postgres 15 in Docker, and the database from a separate local Supabase CLI stack for pg_net. It pulls test images as needed and removes its containers at exit. See [measured throughput, latency and test coverage](docs/RESULTS.md). [Design](docs/DESIGN.md) documents the delivery contract and the production TLS compatibility limit.

## How this was built

Built with AI coding agents, with verification through source review, property tests, Docker integration tests, browser interaction and local load measurements.

## License

[MIT](LICENSE).
