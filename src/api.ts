import type { Client } from "pg";
import { newSecret } from "./crypto";
import { endpointUrl, UnsafeEndpoint } from "./transport";
import type { Env } from "./types";

class InputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fields =
  "id, name, url, enabled, concurrency, rate_per_second, max_attempts, created_at, previous_until";

function uuid(value: unknown) {
  if (typeof value !== "string" || !UUID.test(value))
    throw new InputError("Expected a UUID");
  return value;
}

function optionalUuid(value: unknown) {
  return value == null ? null : uuid(value);
}

function string(value: unknown, name: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new InputError(`${name} must be between 1 and ${max} characters`);
  }
  return value.trim();
}

function integer(value: unknown, min: number, max: number) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new InputError(`Expected an integer between ${min} and ${max}`);
  }
  return value;
}

function timestamp(value: unknown) {
  if (value == null) return null;
  const text = string(value, "timestamp", 35);
  if (
    !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(text) ||
    !Number.isFinite(Date.parse(text))
  ) {
    throw new InputError(
      "Use an ISO 8601 timestamp with an explicit time zone",
    );
  }
  return new Date(text);
}

function subscriptions(value: unknown) {
  if (!Array.isArray(value) || value.length > 100)
    throw new InputError("Supply up to 100 event types");
  return [...new Set(value.map((item) => string(item, "event type", 200)))];
}

async function input(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new InputError("Expected a JSON object");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let count = 0;
  let raw = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      count += value.length;
      if (count > 32_768) {
        await reader.cancel();
        throw new InputError("Request body exceeds 32 KiB", 413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(raw + decoder.decode());
    if (!data || Array.isArray(data) || typeof data !== "object")
      throw new Error();
    return data;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Expected a JSON object");
  } finally {
    reader.releaseLock();
  }
}

async function createEndpoint(db: Client, env: Env, request: Request) {
  const body = await input(request);
  const id = crypto.randomUUID();
  const name = string(body.name, "name", 100);
  const url = endpointUrl(string(body.url, "url", 2048));
  const types = subscriptions(body.event_types ?? []);
  const concurrency = integer(body.concurrency ?? 4, 1, 16);
  const rate = integer(body.rate_per_second ?? 20, 1, 1000);
  const attempts = integer(body.max_attempts ?? 8, 1, 20);
  const { envelope, signingSecret } = await newSecret(env.KEK, id);
  const {
    rows: [endpoint],
  } = await db.query(
    `
    WITH created AS (
      INSERT INTO webhooks.endpoints (id, name, url, secret, concurrency, rate_per_second, max_attempts)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${fields}
    ), subscribed AS (
      INSERT INTO webhooks.subscriptions SELECT created.id, unnest($8::text[]) FROM created
    )
    SELECT * FROM created`,
    [id, name, url.href, envelope, concurrency, rate, attempts, types],
  );
  return Response.json(
    { ...endpoint, event_types: types, signing_secret: signingSecret },
    { status: 201 },
  );
}

async function updateEndpoint(db: Client, request: Request, id: string) {
  const body = await input(request);
  const enabled = body.enabled ?? null;
  if (enabled !== null && typeof enabled !== "boolean")
    throw new InputError("enabled must be a boolean");
  const name = body.name == null ? null : string(body.name, "name", 100);
  const concurrency =
    body.concurrency == null ? null : integer(body.concurrency, 1, 16);
  const rate =
    body.rate_per_second == null
      ? null
      : integer(body.rate_per_second, 1, 1000);
  const attempts =
    body.max_attempts == null ? null : integer(body.max_attempts, 1, 20);
  const types =
    body.event_types == null ? null : subscriptions(body.event_types);
  const {
    rows: [endpoint],
  } = await db.query(
    `
    WITH changed AS (
      UPDATE webhooks.endpoints SET enabled = coalesce($2, enabled), name = coalesce($3, name),
        concurrency = coalesce($4, concurrency), rate_per_second = coalesce($5, rate_per_second),
        max_attempts = coalesce($6, max_attempts)
      WHERE id = $1 RETURNING ${fields}
    ), removed AS (
      DELETE FROM webhooks.subscriptions s USING changed c WHERE s.endpoint_id = c.id
        AND $7::text[] IS NOT NULL AND s.event_type <> ALL($7)
    ), added AS (
      INSERT INTO webhooks.subscriptions SELECT changed.id, unnest($7::text[]) FROM changed
      ON CONFLICT DO NOTHING
    )
    SELECT changed.*, coalesce($7, ARRAY(SELECT event_type FROM webhooks.subscriptions WHERE endpoint_id = $1
      ORDER BY event_type)) AS event_types FROM changed`,
    [id, enabled, name, concurrency, rate, attempts, types],
  );
  if (!endpoint) throw new InputError("Endpoint not found", 404);
  return Response.json(endpoint);
}

async function rotate(db: Client, env: Env, id: string, request: Request) {
  const body = await input(request);
  const overlap = integer(body.overlap_seconds ?? 86_400, 0, 604_800);
  const { envelope, signingSecret } = await newSecret(env.KEK, id);
  const {
    rows: [endpoint],
  } = await db.query(
    `
    UPDATE webhooks.endpoints SET secret = $2,
      previous_secret = CASE WHEN $3::integer > 0 THEN secret END,
      previous_until = CASE WHEN $3::integer > 0 THEN now() + make_interval(secs => $3) END
    WHERE id = $1 AND (previous_until IS NULL OR previous_until <= now()) RETURNING ${fields}`,
    [id, envelope, overlap],
  );
  if (!endpoint) {
    const { rowCount } = await db.query(
      "SELECT 1 FROM webhooks.endpoints WHERE id = $1",
      [id],
    );
    if (!rowCount) throw new InputError("Endpoint not found", 404);
    throw new InputError("A rotation overlap is already active", 409);
  }
  return Response.json({ ...endpoint, signing_secret: signingSecret });
}

async function deliveries(db: Client, search: URLSearchParams) {
  const state = search.get("state");
  if (state && !["pending", "leased", "delivered", "dead"].includes(state))
    throw new InputError("Invalid delivery state");
  const cursor = optionalUuid(search.get("cursor"));
  const endpoint = optionalUuid(search.get("endpoint_id"));
  const event = optionalUuid(search.get("event_id"));
  const limit = integer(Number(search.get("limit") ?? 50), 1, 100);
  const { rows } = await db.query(
    `
    SELECT o.id, o.event_id, o.endpoint_id, o.state, o.attempt_count, o.max_attempts, o.available_at,
      o.created_at, o.finished_at, o.replay_of, e.event_type, p.name AS endpoint, d.reason,
      (SELECT a.http_status FROM webhooks.attempts a WHERE a.delivery_id = o.id AND a.number = o.attempt_count) AS http_status
    FROM webhooks.outbox o
    JOIN webhooks.events e ON e.id = o.event_id
    JOIN webhooks.endpoints p ON p.id = o.endpoint_id
    LEFT JOIN webhooks.dead_letters d ON d.delivery_id = o.id
    WHERE ($1::text IS NULL OR o.state = $1) AND ($2::uuid IS NULL OR o.endpoint_id = $2)
      AND ($3::uuid IS NULL OR o.event_id = $3)
      AND ($4::uuid IS NULL OR (o.created_at, o.id) < (SELECT created_at, id FROM webhooks.outbox WHERE id = $4))
    ORDER BY o.created_at DESC, o.id DESC LIMIT $5`,
    [state || null, endpoint, event, cursor, limit + 1],
  );
  const items = rows.slice(0, limit);
  return Response.json({
    items,
    next_cursor: rows.length > limit ? items.at(-1).id : null,
  });
}

async function replay(db: Client, request: Request) {
  const body = await input(request);
  const delivery = optionalUuid(body.delivery_id);
  const event = optionalUuid(body.event_id);
  const endpoint = optionalUuid(body.endpoint_id);
  const from = timestamp(body.from);
  const to = timestamp(body.to);
  if (!delivery && !event && !endpoint && !from && !to)
    throw new InputError("Supply a replay filter");
  if (from && to && from >= to) throw new InputError("from must be before to");
  const limit = integer(body.limit ?? 100, 1, 1000);
  const key = optionalUuid(body.request_id) ?? crypto.randomUUID();
  const { rows } = await db.query(
    `
    WITH originals AS (
      SELECT o.id, o.event_id, o.endpoint_id, p.max_attempts
      FROM webhooks.outbox o JOIN webhooks.endpoints p ON p.id = o.endpoint_id
      WHERE o.state IN ('dead', 'delivered') AND o.replay_of IS NULL
        AND ($1::uuid IS NULL OR o.id = $1)
        AND ($2::uuid IS NULL OR o.event_id = $2) AND ($3::uuid IS NULL OR o.endpoint_id = $3)
        AND ($4::timestamptz IS NULL OR o.created_at >= $4) AND ($5::timestamptz IS NULL OR o.created_at < $5)
      ORDER BY o.created_at, o.id LIMIT $6 FOR KEY SHARE OF o
    ), inserted AS (
      INSERT INTO webhooks.outbox (event_id, endpoint_id, max_attempts, replay_of, replay_request)
      SELECT event_id, endpoint_id, max_attempts, id, $7 FROM originals
      ON CONFLICT (replay_of, replay_request) DO UPDATE SET replay_request = excluded.replay_request
      RETURNING id, replay_of
    )
    SELECT id, replay_of FROM inserted`,
    [delivery, event, endpoint, from, to, limit, key],
  );
  return Response.json({ request_id: key, items: rows }, { status: 202 });
}

export async function api(
  db: Client,
  env: Env,
  request: Request,
  url: URL,
  wake: () => void,
) {
  const method = request.method;
  const path = url.pathname;
  try {
    if (method === "POST" && path === "/api/endpoints")
      return await createEndpoint(db, env, request);
    if (method === "GET" && path === "/api/endpoints") {
      const { rows } = await db.query(`SELECT ${fields},
        ARRAY(SELECT event_type FROM webhooks.subscriptions s WHERE s.endpoint_id = e.id ORDER BY event_type) AS event_types
        FROM webhooks.endpoints e ORDER BY created_at DESC, id`);
      return Response.json({ items: rows });
    }
    const endpointPath = /^\/api\/endpoints\/([^/]+)(\/rotate)?$/.exec(path);
    if (endpointPath && method === "POST" && endpointPath[2]) {
      return await rotate(db, env, uuid(endpointPath[1]), request);
    }
    if (endpointPath && method === "PATCH" && !endpointPath[2]) {
      const response = await updateEndpoint(db, request, uuid(endpointPath[1]));
      wake();
      return response;
    }
    if (method === "GET" && path === "/api/deliveries")
      return await deliveries(db, url.searchParams);
    const detail = /^\/api\/deliveries\/([^/]+)$/.exec(path);
    if (method === "GET" && detail) {
      const id = uuid(detail[1]);
      const {
        rows: [delivery],
      } = await db.query(
        `
        SELECT o.id, o.state, o.event_id, o.endpoint_id, o.created_at, o.replay_of, e.event_type,
          coalesce((SELECT jsonb_agg(a ORDER BY a.number) FROM webhooks.attempts a WHERE a.delivery_id = o.id), '[]') AS attempts
        FROM webhooks.outbox o JOIN webhooks.events e ON e.id = o.event_id WHERE o.id = $1`,
        [id],
      );
      if (!delivery) throw new InputError("Delivery not found", 404);
      return Response.json(delivery);
    }
    if (method === "POST" && path === "/api/replay") {
      const response = await replay(db, request);
      wake();
      return response;
    }
    if (method === "POST" && path === "/api/sweep") {
      wake();
      return Response.json({ scheduled: true }, { status: 202 });
    }
    return Response.json({ error: "Route not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof InputError || error instanceof UnsafeEndpoint) {
      return Response.json(
        { error: error.message },
        { status: error instanceof InputError ? error.status : 400 },
      );
    }
    throw error;
  }
}
