# Producer and receiver API

Set `RECEIVER_URL` to a public HTTPS URL on port 443 with a trusted certificate. Use `curl`, `jq`, and the management key to create a subscriber:

```sh
curl --fail-with-body -X POST "$WORKER_URL/api/endpoints" \
  -H "Authorization: Bearer $COMMITRELAY_API_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg url "$RECEIVER_URL" '{name:"Billing",url:$url,event_types:["invoice.paid"]}')"
```

Save `signing_secret` at the receiver. Only create and rotate return it. The management key grants full API access. Keep it out of browser scripts and URLs. The dashboard holds it in memory until lock or reload.

## Enqueue

Call `webhooks.enqueue` as a trusted role with `EXECUTE`, inside the same transaction as your business write:

```sql
BEGIN;
UPDATE invoices SET status = 'paid' WHERE id = 902;
SELECT webhooks.enqueue('invoice.paid', '{"invoice_id":902,"amount":1900}', 'invoice:902:paid');
COMMIT;
```

Reusing a key for the same event type returns the original event ID and keeps its payload and deliveries until retention removes it. A null key creates a new event each time. Subscriptions apply at enqueue time, including disabled endpoints, which hold their existing deliveries until re-enabled.

An insert trigger sends the entire new row. Use explicit enqueue to choose fields.

```sql
CREATE TRIGGER invoice_created AFTER INSERT ON public.invoices
FOR EACH ROW EXECUTE FUNCTION webhooks.enqueue_insert('invoice.created', 'id');
```

## Management routes

Send `Authorization: Bearer $COMMITRELAY_API_KEY` on each request.

| Route | Parameters |
| --- | --- |
| `GET /api/endpoints` | Lists endpoints and subscriptions. |
| `POST /api/endpoints` | `name`, `url`, `event_types`. Optional `concurrency` (1–16, default 4), `rate_per_second` (1–1000, default 20), `max_attempts` (1–20, default 8). |
| `PATCH /api/endpoints/:id` | Changes `name`, `enabled`, limits, or `event_types`. Attempt limits apply to new deliveries. Create a new endpoint to change the URL. |
| `POST /api/endpoints/:id/rotate` | Both keys sign for `overlap_seconds` (0–604800, default 86400). Returns 409 if an overlap is active. |
| `GET /api/deliveries` | `state`, `event_id`, `endpoint_id`, `limit`, `cursor`. Use the response's `next_cursor` for older rows. |
| `GET /api/deliveries/:id` | Delivery and attempt history. |
| `POST /api/replay` | At least one of `delivery_id`, `event_id`, `endpoint_id`, `from` (inclusive), `to` (exclusive). All filters must match. |
| `POST /api/sweep` | Schedules a sweep and returns 202. |

Replay selects terminal originals, oldest first (default 100, maximum 1,000). It keeps the event and endpoint and assigns a new ID, so side effects can repeat. Reuse the same UUID `request_id` and filters to retry a replay request within retention. Use an explicit time range for bulk replay.

## Receive

Verify the untouched body with [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks). In Node:

```js
import { Webhook } from "standardwebhooks";

const webhook = new Webhook(process.env.WEBHOOK_SIGNING_SECRET);
const headers = Object.fromEntries(request.headers);
const event = webhook.verify(await request.text(), headers);
const deliveryId = headers["webhook-id"];
```

The JSON body contains `type` and `data` and is limited to 1 MiB UTF-8. Record `deliveryId` under a unique key in the same transaction as your side effect. Return 2xx for a durable handoff, completed work, or an already processed ID. Retries keep the ID and sign a fresh timestamp.

Timeouts, network failures, 408, 425, 429, and 5xx retry. The HTTP deadline is 10 seconds. Backoff starts at 1–2 seconds with equal jitter and caps at 15 minutes. A valid Retry-After can extend the wait up to seven days. Other responses are terminal, including redirects.

Minute cron deletes terminal deliveries and attempts after `RETENTION_DAYS` (default 30). It also deletes old events with no delivery references. Pending and leased deliveries keep their payloads. Events without subscribers have no delivery to replay.
