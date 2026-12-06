# Deploy to Cloudflare

Use Workers Paid, Postgres 15+, `psql`, and Node 22+. Start with staging.

1. Set `DATABASE_URL_UNPOOLED` to the direct migration connection and `PRODUCER_ROLE` to your trusted backend role. Use the same grants file for any other producer roles.

   ```sh
   npm ci
   psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -c 'CREATE ROLE commitrelay_runtime LOGIN'
   psql "$DATABASE_URL_UNPOOLED" -c '\password commitrelay_runtime'
   psql "$DATABASE_URL_UNPOOLED" -X -1 -v ON_ERROR_STOP=1 -f sql/commitrelay--1.0.0.sql
   psql "$DATABASE_URL_UNPOOLED" -X -1 -v ON_ERROR_STOP=1 \
     -v runtime_role=commitrelay_runtime -v producer_role="$PRODUCER_ROLE" -f sql/grants.sql
   ```

   The base SQL requires no extensions. On self-managed Postgres with PGXS, you can run `make install` and `CREATE EXTENSION commitrelay;` in place of applying the migration. On Supabase, you can apply the SQL in the SQL Editor with the role names substituted for the psql variables. Keep `webhooks` out of exposed Data API schemas.

2. Set `HYPERDRIVE_ORIGIN_URL` to the direct database URL for `commitrelay_runtime`. Use the pooled URL for application writes. See the [Supabase origin setup](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/) and [Neon origin setup](https://developers.cloudflare.com/workers/databases/third-party-integrations/neon/).

   ```sh
   npx wrangler login
   npx wrangler hyperdrive create commitrelay --connection-string="$HYPERDRIVE_ORIGIN_URL" --caching-disabled
   npx wrangler r2 bucket create commitrelay-payloads
   ```

   Paste the Hyperdrive ID into the `DATABASE` binding in `wrangler.jsonc`. If the bucket name is taken, create a private bucket with a different name and update `PAYLOADS` to match.

3. Generate the secrets once. Back up `KEK` in your password manager and reuse it on deploys so existing signing keys remain readable.

   ```sh
   umask 077
   mkdir -p .local
   node --input-type=module -e '
     import { randomBytes } from "node:crypto";
     console.log(JSON.stringify({
       API_KEY: randomBytes(32).toString("hex"),
       KEK: randomBytes(32).toString("base64"),
       DOORBELL_KEY: randomBytes(32).toString("hex"),
     }));
   ' > .local/worker-secrets.json
   npx wrangler deploy --secrets-file .local/worker-secrets.json
   ```

4. Set `WORKER_URL` from Wrangler's output and load `API_KEY` as `COMMITRELAY_API_KEY`.

   ```sh
   curl --fail-with-body "$WORKER_URL/healthz"
   curl --fail-with-body -X POST "$WORKER_URL/api/sweep" \
     -H "Authorization: Bearer $COMMITRELAY_API_KEY"
   ```

   [Register your HTTPS receiver](API.md), enqueue an event with a fresh key, verify its signature, and check for Delivered in the dashboard. Repeat with a staged 503 and recovery on the actual hostname. See the [TLS limits](DESIGN.md).

## Optional Supabase wakeup

On the direct connection as the schema owner, enable pg_net and configure the doorbell with the separate Worker secret. Minute cron starts and repairs the sweeper on both Supabase and Neon. Some Supabase roles can read queued pg_net headers, so use the key that can only wake the sweeper. [Header access](https://supabase.com/kb/troubleshooting/database-roles-can-read-request-headers-queued-by-pg_net-ad6357)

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

## Deploy button

For an existing public GitHub or GitLab fork, URL-encode its public HTTPS URL without the `.git` suffix in the [Cloudflare Deploy Button](https://developers.cloudflare.com/workers/platform/deploy-buttons/):

```md
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=PUBLIC_REPO_URL)
```

The wizard still needs the database origin, grants, and Worker secrets from above.
