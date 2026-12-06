# CommitRelay

CommitRelay sends signed webhooks from Postgres transactions through a Cloudflare Worker. It retries failed deliveries and keeps an attempt log with dead letters and replay.

A database commit and a separate HTTP publish can fail independently. CommitRelay writes the event and its deliveries in the same transaction as the business change. Postgres holds the queue, and Supabase's [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net) can wake the Worker while CommitRelay handles [retries](https://github.com/supabase/pg_net/issues/110) and [signed delivery](https://github.com/orgs/supabase/discussions/54157).

![CommitRelay dashboard showing delivery status, attempt counts, and replay actions](docs/media/deliveries.png)

## Quick start

From a checkout with Node 22+ and Docker running:

```sh
npm ci && npm run demo
```

Open the printed URL and enter the local key. Under Failed, inspect a 422 and click Replay. Refresh All deliveries to see the successful replay with a new ID. Ctrl+C stops the Worker and removes the demo database. Use `npm run demo -- --smoke` to check replay without a browser.

For Postgres 15+, Supabase, or Neon, follow the [deployment guide](docs/DEPLOY.md) and [register a receiver](docs/API.md).

## How it compares

| Tool | Where delivery starts |
| --- | --- |
| CommitRelay | An outbox row in your Postgres transaction |
| [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net) | An asynchronous HTTP request from SQL |
| [QStash](https://upstash.com/docs/qstash/howto/publishing) or [Svix](https://www.svix.com/open-source-webhook-service/) | A publish call from your application to a delivery service |
| [Sequin](https://sequinstream.com/docs/reference/configuration) | Postgres logical replication |

## Results

Three local bursts of 800 deliveries reached 189–352 deliveries/s, with p95 latency of 2.17–4.17 seconds from commit acknowledgment to signature verification. All 2,400 signatures verified. See the [measurements](docs/RESULTS.md) and [design](docs/DESIGN.md).

Run the same suite as CI with Docker running. It starts Miniflare, Postgres 15, and a separate local Supabase database for pg_net:

```sh
npm ci && npm test
```

## How this was built

AI coding agents helped build the project. Verification included source review, property tests, Docker integration tests, browser replay, and local load runs.

## License

[MIT](LICENSE)
