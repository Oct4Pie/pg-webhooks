# Producer, receiver and operator reference

## Produce an event

Create an endpoint and subscribe it to the event type first. In the same transaction as your domain write, call the function as a trusted backend role with `EXECUTE`.

```sql
BEGIN;
-- Write your business changes here.
SELECT webhooks.enqueue('invoice.paid', '{"invoice_id":902,"amount":1900}', 'invoice:902:paid');
COMMIT;
```

The event type and idempotency key are unique together for as long as the event is retained. A null key makes each call a new event. Reusing a key returns the first event ID and keeps the first payload and subscriptions. Producers can enqueue with an enabled or disabled subscriber. Disabled endpoints accumulate deliveries until re-enabled. Register a new subscription before publishing so it receives the event. Existing outbox rows stay with their original endpoints when subscriptions change.

An insert trigger can use one column as the idempotency key. It sends the whole new row. Use explicit enqueue when you need to select fields or redact sensitive columns.

```sql
CREATE TRIGGER invoice_created AFTER INSERT ON public.invoices
FOR EACH ROW EXECUTE FUNCTION webhooks.enqueue_insert('invoice.created', 'id');
```

## Create and operate endpoints

Use `Authorization: Bearer $COMMITRELAY_API_KEY`. Treat the key as full administrative access. Keep it out of browser scripts and URLs. The dashboard holds it in memory until you lock or reload the page.

```sh
curl --fail-with-body -X POST "$WORKER_URL/api/endpoints" \
  -H "Authorization: Bearer $COMMITRELAY_API_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg url "$RECEIVER_URL" '{name:"Billing",url:$url,event_types:["invoice.paid"]}')"
```

Copy the returned `signing_secret` to the receiver's secret manager. The API only returns a signing secret on create or rotate. Registering an endpoint validates the URL format. Delivery checks DNS and connectivity on each attempt.

| Method and path | Input and behavior |
|---|---|
| `GET /api/endpoints` | List endpoint configurations and subscriptions. |
| `POST /api/endpoints` | `name`, `url`, `event_types`. Optional `concurrency` 1–16, default 4. `rate_per_second` 1–1000, default 20. `max_attempts` 1–20, default 8. |
| `PATCH /api/endpoints/:id` | Update `name`, `enabled`, limits, or replace `event_types`. Attempt budget applies to newly created deliveries. To change a URL, create a new endpoint. |
| `POST /api/endpoints/:id/rotate` | Optional `overlap_seconds` 0–604800, default 86400. Both keys sign during overlap. Active overlap blocks another rotation with HTTP 409. |
| `GET /api/deliveries` | Optional `state`, `event_id`, `endpoint_id`, `limit`, `cursor`. Pass the previous response's `next_cursor` to load older results. |
| `GET /api/deliveries/:id` | Delivery metadata and attempt history. |
| `POST /api/replay` | At least one of `delivery_id`, `event_id`, `endpoint_id`, `from`, `to`. Timestamps filter original delivery creation, inclusive from and exclusive to. All supplied filters must match. |
| `POST /api/sweep` | Schedule a sweep and return HTTP 202. Regular alarms handle deliveries from then on. |

Replay selects terminal original deliveries, oldest first. A replay retains the event and endpoint and has a new signed ID. Pass the same UUID `request_id` when retrying a replay request to deduplicate within retention. Keep the filters identical and use an explicit time range for a stable bulk selection. The default limit is 100 originals, maximum 1000. Replay can repeat the receiver's side effect, so use it intentionally.

## Verify and acknowledge

Verify the exact bytes first with a Standard Webhooks library. A receiver in Node can run the following after supplying the untouched request body and headers.

```js
import { Webhook } from "standardwebhooks";

const webhook = new Webhook(process.env.WEBHOOK_SIGNING_SECRET);
const headers = Object.fromEntries(request.headers);
const event = webhook.verify(await request.text(), headers);
const deliveryId = headers["webhook-id"];
// Insert deliveryId into a unique-key receipt table in the same transaction
// as your side effect, or pass it to an idempotent downstream service.
```

The body is `{"type":"invoice.paid","data":{...}}` with a maximum of 1 MiB UTF-8. Return 2xx once processing or a durable handoff succeeds. Retries keep the same `webhook-id` and sign a fresh timestamp. A duplicate delivery should also return 2xx.

Network failures, timeouts, 408, 425, 429 and 5xx are retryable. The delay uses exponential backoff with equal jitter from one to two seconds on the first failure and caps its backoff at 15 minutes. A valid `Retry-After` can extend that delay up to seven days. Other statuses are terminal. Redirects are terminal and never followed. The HTTP deadline is ten seconds.

The minute cron removes terminal attempts and deliveries after `RETENTION_DAYS` and removes unreferenced event bodies past the same retention threshold. Pending and leased deliveries keep their payloads. Events with no subscribers are eligible for retention cleanup and cannot be replayed from the dashboard. [Standard Webhooks specification and official libraries](https://github.com/standard-webhooks/standard-webhooks)
