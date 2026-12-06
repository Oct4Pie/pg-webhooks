# Deployment and roadmap

## Deploy to Cloudflare

Use Workers Paid, an existing Postgres 15+ database, `psql`, and Node 22+. Start on a staging database or branch. Run these steps once per install.

1. Create a dedicated runtime login and apply the SQL as your migration role. `psql` prompts for the new Postgres password without echoing it. Pass your existing trusted backend database role as `producer_role`. If multiple roles write the source table, grant enqueue to each of them.

   ```sh
   npm ci
   psql "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -c 'CREATE ROLE commitrelay_runtime LOGIN'
   psql "$DATABASE_URL_UNPOOLED" -c '\password commitrelay_runtime'
   psql "$DATABASE_URL_UNPOOLED" -X -1 -v ON_ERROR_STOP=1 -f sql/commitrelay--1.0.0.sql
   psql "$DATABASE_URL_UNPOOLED" -X -1 -v ON_ERROR_STOP=1 \
     -v runtime_role=commitrelay_runtime -v producer_role="$PRODUCER_ROLE" -f sql/grants.sql
   ```

2. Set `HYPERDRIVE_ORIGIN_URL` to the direct database URL whose user and password belong to the runtime login. Keep using the pooled `DATABASE_URL` for application producers. Hyperdrive provides pooled request traffic for the Worker. Use a direct origin for Supabase, as Cloudflare specifies. [Supabase Hyperdrive configuration](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/)

   ```sh
   npx wrangler login
   npx wrangler hyperdrive create commitrelay --connection-string="$HYPERDRIVE_ORIGIN_URL" --caching-disabled
   npx wrangler r2 bucket create commitrelay-payloads
   ```

   Paste the returned ID into the `DATABASE` entry in `wrangler.jsonc`. If `commitrelay-payloads` is in use, choose a new bucket name and change the binding's bucket name to match.

3. Generate the Worker secrets once. Store the KEK in your password manager before deployment. Redeploy with the same key so the Worker can still decrypt the signing secrets already in Postgres.

   ```sh
   umask 077
   mkdir -p .local
   node --input-type=module -e '
     import {randomBytes} from "node:crypto";
     console.log(JSON.stringify({
       API_KEY: randomBytes(32).toString("hex"),
       KEK: randomBytes(32).toString("base64"),
       DOORBELL_KEY: randomBytes(32).toString("hex")
     }));
   ' > .local/worker-secrets.json
   npx wrangler deploy --secrets-file .local/worker-secrets.json
   ```

4. Export `WORKER_URL` from Wrangler's output and load the management key from your password manager as `COMMITRELAY_API_KEY`. Set `RECEIVER_URL` to an HTTPS endpoint you control that can respond on port 443 with a trusted certificate. Follow the [receiver setup and verification examples](API.md).

   ```sh
   curl --fail-with-body "$WORKER_URL/healthz"
   curl --fail-with-body -X POST "$WORKER_URL/api/sweep" \
     -H "Authorization: Bearer $COMMITRELAY_API_KEY"
   ```

   Register the endpoint, enqueue a uniquely keyed event, and check that the receiver verifies the signature and the dashboard shows Delivered. Repeat with a staged 503 and recovery. Test the actual receiver hostname. Cloudflare blocks outbound raw TCP to its own IPs and has an open SNI report for IP-pinned connections on the edge. A local pass cannot certify that your hostname works on the edge. [Workers TCP restrictions](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) · [workerd SNI issue](https://github.com/cloudflare/workerd/issues/6903)

### Deploy button for a public fork

Cloudflare's button needs an existing public GitHub or GitLab URL. From a public fork, run this to generate the button Markdown. The deploy wizard provisions bindings and still needs your database origin, database grants, and Worker secrets.

```sh
PUBLIC_SOURCE_URL="$(git remote get-url origin)"
node -e 'const url = new URL(process.argv[1]); if (url.protocol !== "https:" || !["github.com", "gitlab.com"].includes(url.hostname)) throw Error("Use the public HTTPS repository URL"); console.log("[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=" + encodeURIComponent(url.href.replace(/\.git$/, "")) + ")");' "$PUBLIC_SOURCE_URL"
```

[Cloudflare Deploy Button reference](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

## Next

- Verify raw TLS and Cloudflare-fronted receivers on a staging Worker. Evaluate an egress option that can enforce public-only connections and preserve SNI for those receivers.
- Add tenant-independent metrics for oldest pending delivery, dead-letter rate, and claim recovery. Alert before increasing traffic.
- Add KEK rewrapping with versioned keys. Signing-key rotation currently works per endpoint.
- Revisit sweep sharding and storage and query costs after collecting deployment measurements.
