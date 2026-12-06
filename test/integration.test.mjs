import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Webhook } from "standardwebhooks";
import {
  connect,
  eventually,
  localWorker,
  postgres,
  projectDir,
} from "../scripts/local.mjs";

let service, worker, db, project, runtimeUrl;
const seen = [];
const handlers = new Map();

async function receiver(request) {
  const path = new URL(request.url).pathname;
  const received = {
    path,
    body: await request.text(),
    headers: Object.fromEntries(request.headers),
    time: Date.now(),
  };
  seen.push(received);
  return handlers.get(path)?.(received) ?? new Response(null, { status: 204 });
}

before(async () => {
  service = await postgres();
  db = service.db;
  project = await projectDir();
  await db.query(
    "CREATE ROLE relay_runtime LOGIN PASSWORD 'local-runtime-only'; CREATE ROLE relay_producer",
  );
  const grants = await readFile("sql/grants.sql", "utf8");
  await db.query(
    grants
      .replaceAll(':"runtime_role"', "relay_runtime")
      .replaceAll(':"producer_role"', "relay_producer"),
  );
  runtimeUrl = new URL(service.url);
  runtimeUrl.username = "relay_runtime";
  runtimeUrl.password = "local-runtime-only";
  worker = await localWorker(runtimeUrl.href, {
    receiver,
    persist: project.directory,
  });
});

after(async () => {
  try {
    await worker?.close();
  } finally {
    try {
      await service?.close();
    } finally {
      await project?.close();
    }
  }
});

async function api(path, options, expected = 200) {
  const response = await worker.api(path, options);
  const body = await response.json();
  assert.equal(response.status, expected, JSON.stringify(body));
  return body;
}

function create(type, extra) {
  return api(
    "/api/endpoints",
    {
      method: "POST",
      body: {
        name: type,
        url: `https://receiver.test/${type}`,
        event_types: [type],
        ...extra,
      },
    },
    201,
  );
}

async function enqueue(type, payload = { value: 1 }, key = null) {
  const {
    rows: [row],
  } = await db.query("SELECT webhooks.enqueue($1, $2::jsonb, $3) AS id", [
    type,
    JSON.stringify(payload),
    key,
  ]);
  return row.id;
}

async function outbox(event, state) {
  const {
    rows: [row],
  } = await db.query(
    "SELECT * FROM webhooks.outbox WHERE event_id = $1 ORDER BY created_at DESC LIMIT 1",
    [event],
  );
  return row && (!state || state === row.state) ? row : null;
}

function sweep() {
  return api("/api/sweep", { method: "POST" }, 202);
}

test("Install the PGXN package on Postgres 15", async () => {
  const docker = (...args) =>
    execFileSync("docker", args, { encoding: "utf8" });
  const share = docker("exec", service.name, "pg_config", "--sharedir").trim();
  docker(
    "cp",
    "commitrelay.control",
    `${service.name}:${share}/extension/commitrelay.control`,
  );
  docker(
    "cp",
    "sql/commitrelay--1.0.0.sql",
    `${service.name}:${share}/extension/commitrelay--1.0.0.sql`,
  );
  await db.query("CREATE DATABASE commitrelay_package");
  const target = new URL(service.url);
  target.pathname = "/commitrelay_package";
  const packageDb = connect(target.href);
  await packageDb.connect();
  try {
    await packageDb.query("CREATE EXTENSION commitrelay");
    const result = await packageDb.query(
      "SELECT webhooks.enqueue('package.installed', '{}') AS id",
    );
    assert.match(result.rows[0].id, /^[a-f0-9-]{36}$/);
  } finally {
    await packageDb.end();
  }
});

test("Skip locked rows and reject stale leases", async () => {
  const endpoint = await create("fence", { max_attempts: 2 });
  const event = await enqueue("fence");
  const first = await outbox(event);
  const other = connect(service.url);
  await other.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT id FROM webhooks.outbox WHERE id = $1 FOR UPDATE", [
      first.id,
    ]);
    const skipped = await other.query(
      "SELECT * FROM webhooks.claim($1, 1, 60)",
      [endpoint.id],
    );
    assert.equal(skipped.rowCount, 0);
    const {
      rows: [claim],
    } = await db.query("SELECT * FROM webhooks.claim($1, 1, 0)", [endpoint.id]);
    await db.query("COMMIT");
    const finish = (token) =>
      other.query("SELECT webhooks.finish($1, $2, 204, NULL, NULL) AS ok", [
        first.id,
        token,
      ]);
    assert.equal((await finish(claim.lease_token)).rows[0].ok, false);
    const {
      rows: [replacement],
    } = await other.query("SELECT * FROM webhooks.claim($1, 1, 60)", [
      endpoint.id,
    ]);
    assert.notEqual(replacement.lease_token, claim.lease_token);
    assert.equal((await finish(claim.lease_token)).rows[0].ok, false);
    assert.equal((await finish(replacement.lease_token)).rows[0].ok, true);
    const detail = await api(`/api/deliveries/${first.id}`);
    assert.deepEqual(
      detail.attempts.map((attempt) => attempt.outcome),
      ["expired", "delivered"],
    );
  } finally {
    await db.query("ROLLBACK");
    await other.end();
  }
});

test("Guard producer access and deduplicate writes", async () => {
  await api("/api/endpoints", { token: "invalid" }, 401);
  await api(
    "/api/endpoints",
    { method: "POST", body: { name: "local", url: "https://127.0.0.1" } },
    400,
  );
  const endpoint = await create("transaction");
  await db.query("BEGIN; SET LOCAL ROLE relay_producer");
  const rolledBack = await enqueue("transaction", { uncommitted: true });
  await sweep();
  await wait(450);
  assert.equal(seen.filter((item) => item.path === "/transaction").length, 0);
  await db.query("ROLLBACK");
  assert.equal(await outbox(rolledBack), null);
  await db.query("BEGIN; SET LOCAL ROLE relay_producer");
  await assert.rejects(
    db.query("SELECT secret FROM webhooks.endpoints"),
    (error) => error.code === "42501",
  );
  await db.query("ROLLBACK");

  const other = connect(service.url);
  await other.connect();
  try {
    await db.query("BEGIN; SET LOCAL ROLE relay_producer");
    const event = await enqueue("transaction", { value: "first" }, "stable");
    const duplicate = other.query(
      "SELECT webhooks.enqueue('transaction', '{\"value\":\"duplicate\"}', 'stable') AS id",
    );
    await db.query("COMMIT");
    assert.equal((await duplicate).rows[0].id, event);
    await sweep();
    const delivered = await eventually(() => outbox(event, "delivered"));
    const requests = seen.filter((item) => item.path === "/transaction");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers["webhook-id"], delivered.id);
    assert.deepEqual(
      new Webhook(endpoint.signing_secret).verify(
        requests[0].body,
        requests[0].headers,
      ),
      { data: { value: "first" }, type: "transaction" },
    );
  } finally {
    await other.end();
  }
});

test("Honor Retry-After and dead-letter failed deliveries", async () => {
  const endpoint = await create("retry", { max_attempts: 3 });
  handlers.set("/retry", () => {
    const count = seen.filter((item) => item.path === "/retry").length;
    return new Response(
      null,
      count === 1
        ? { status: 429, headers: { "retry-after": "3" } }
        : { status: 503 },
    );
  });
  const event = await enqueue("retry");
  await sweep();
  const first = await eventually(async () => {
    const job = await outbox(event, "pending");
    return job?.attempt_count === 1 && job;
  });
  const detail = await api(`/api/deliveries/${first.id}`);
  assert.equal(detail.attempts[0].http_status, 429);
  assert.ok(
    first.available_at.getTime() - Date.parse(detail.attempts[0].finished_at) >=
      2999,
  );
  await sweep();
  await wait(350);
  assert.equal(seen.filter((item) => item.path === "/retry").length, 1);

  const dead = await eventually(() => outbox(event, "dead"), 18_000);
  assert.equal(dead.attempt_count, 3);
  const record = await db.query(
    "SELECT reason FROM webhooks.dead_letters WHERE delivery_id = $1",
    [dead.id],
  );
  assert.equal(record.rows[0].reason, "HTTP 503");
  const hits = seen.filter((item) => item.path === "/retry");
  assert.equal(hits.length, 3);
  assert.ok(hits.every((item) => item.headers["webhook-id"] === dead.id));
  assert.ok(hits[1].time - hits[0].time >= 2990);
  const failure = await api(
    `/api/deliveries?state=dead&endpoint_id=${endpoint.id}`,
  );
  assert.equal(failure.items[0].id, dead.id);
});

test("Limit request concurrency and rate", async () => {
  await create("limits", { concurrency: 2, rate_per_second: 3 });
  let active = 0;
  let maximum = 0;
  handlers.set("/limits", async () => {
    maximum = Math.max(maximum, ++active);
    await wait(220);
    active--;
    return new Response(null, { status: 204 });
  });
  await db.query(
    "SELECT webhooks.enqueue('limits', jsonb_build_object('n', n)) FROM generate_series(1, 7) n",
  );
  await Promise.all([sweep(), sweep(), sweep()]);
  await eventually(
    async () =>
      (
        await db.query(`
    SELECT count(*)::integer AS count FROM webhooks.outbox o JOIN webhooks.events e ON e.id = o.event_id
    WHERE e.event_type = 'limits' AND o.state = 'delivered'`)
      ).rows[0].count === 7,
  );
  const hits = seen.filter((item) => item.path === "/limits");
  assert.equal(maximum, 2);
  assert.equal(hits.length, 7);
  for (const item of hits)
    assert.ok(
      hits.filter((hit) => hit.time >= item.time && hit.time < item.time + 980)
        .length <= 3,
    );
});

test("Retry with the same ID after restart", { timeout: 25_000 }, async () => {
  await create("restart");
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  handlers.set("/restart", async () => {
    await pending;
    return new Response(null, { status: 204 });
  });
  const event = await enqueue("restart");
  await sweep();
  await eventually(() => seen.find((item) => item.path === "/restart"));
  const old = await outbox(event, "leased");
  assert.equal(old.attempt_count, 1);
  const keys = worker.keys;
  try {
    await worker.close();
  } finally {
    release();
  }
  const interrupted = await outbox(event, "leased");
  assert.equal(interrupted.id, old.id);
  // Age the committed lease while the Worker is down to avoid a minute-long test.
  await db.query(
    "UPDATE webhooks.outbox SET available_at = now() - interval '1 second' WHERE id = $1",
    [old.id],
  );
  handlers.delete("/restart");
  worker = await localWorker(runtimeUrl.href, {
    receiver,
    keys,
    persist: project.directory,
  });
  await sweep();
  const recovered = await eventually(() => outbox(event, "delivered"));
  assert.equal(recovered.attempt_count, 2);
  const requests = seen.filter((item) => item.path === "/restart");
  assert.deepEqual(
    requests.map((item) => item.headers["webhook-id"]),
    [old.id, old.id],
  );
});

test("Replay an R2 payload through key rotation", async () => {
  const original = await create("large");
  const event = await enqueue("large", { content: "🙂".repeat(20_000) });
  await sweep();
  const delivered = await eventually(() => outbox(event, "delivered"));
  const {
    rows: [stored],
  } = await db.query(
    "SELECT object_key, body FROM webhooks.events WHERE id = $1",
    [event],
  );
  assert.equal(stored.body, null);
  assert.equal(stored.object_key, `events/${event}.json`);
  const bucket = await worker.worker.getR2Bucket("PAYLOADS");
  assert.equal(
    await (await bucket.get(stored.object_key)).text(),
    seen.find((item) => item.path === "/large").body,
  );

  const key = randomUUID();
  const filter = {
    event_id: event,
    endpoint_id: original.id,
    from: new Date(Date.now() - 60_000).toISOString(),
    request_id: key,
  };
  const rotation = await api(`/api/endpoints/${original.id}/rotate`, {
    method: "POST",
    body: { overlap_seconds: 120 },
  });
  await api(
    `/api/endpoints/${original.id}/rotate`,
    { method: "POST", body: {} },
    409,
  );
  const [replay, repeated] = await Promise.all([
    api("/api/replay", { method: "POST", body: filter }, 202),
    api("/api/replay", { method: "POST", body: filter }, 202),
  ]);
  assert.equal(replay.items.length, 1);
  assert.deepEqual(replay, repeated);
  assert.equal(replay.items[0].replay_of, delivered.id);
  assert.notEqual(replay.items[0].id, delivered.id);
  await eventually(() => outbox(event, "delivered"));
  const rotated = seen.filter((item) => item.path === "/large").at(-1);
  assert.equal(rotated.headers["webhook-id"], replay.items[0].id);
  for (const secret of [original.signing_secret, rotation.signing_secret]) {
    assert.equal(
      new Webhook(secret).verify(rotated.body, rotated.headers).data.content
        .length,
      40_000,
    );
  }
  await db.query(
    "UPDATE webhooks.endpoints SET previous_until = now() - interval '1 second' WHERE id = $1",
    [original.id],
  );
  const currentEvent = await enqueue("large", { current: true });
  await sweep();
  await eventually(() => outbox(currentEvent, "delivered"));
  const current = seen.filter((item) => item.path === "/large").at(-1);
  assert.throws(() =>
    new Webhook(original.signing_secret).verify(current.body, current.headers),
  );
  assert.deepEqual(
    new Webhook(rotation.signing_secret).verify(current.body, current.headers)
      .data,
    { current: true },
  );
  assert.equal(
    JSON.stringify(await api("/api/endpoints")).includes(
      rotation.signing_secret,
    ),
    false,
  );

  await db.query(
    "UPDATE webhooks.outbox SET finished_at = now() - interval '40 days' WHERE event_id = $1",
    [event],
  );
  await db.query(
    "UPDATE webhooks.events SET created_at = now() - interval '40 days' WHERE id = $1",
    [event],
  );
  const cron = await worker.worker.dispatchFetch(
    new URL("/cdn-cgi/local/scheduled?cron=*+*+*+*+*", worker.address),
  );
  assert.equal(cron.status, 200, await cron.text());
  await eventually(async () => !(await bucket.get(stored.object_key)));
  assert.equal(await outbox(event), null);
  assert.equal(
    (await db.query("SELECT id FROM webhooks.events WHERE id = $1", [event]))
      .rowCount,
    0,
  );
});
