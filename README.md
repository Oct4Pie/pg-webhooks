# CommitRelay

CommitRelay adds a webhook to the same Postgres transaction as the application change. After commit, a Cloudflare Worker sends the signed request. The dashboard shows attempts and lets you replay dead letters.

![CommitRelay dashboard showing delivery status, attempt counts, and replay actions](docs/media/deliveries.png)

## Quick start

Use Node 22 or later and start Docker before running the demo.

```sh
npm ci && npm run demo
```

Open the printed URL, inspect the failed delivery, and click Replay. Three local bursts reached 189 to 352 deliveries/s. All 2,400 signatures verified. [Measurements](docs/RESULTS.md)

[API](docs/API.md) · [Design](docs/DESIGN.md) · [Deploy on Cloudflare with Neon or Supabase](docs/DEPLOY.md) · [MIT](LICENSE)

I used AI coding tools. With Docker running, `npm test` checks signed delivery and replay.
