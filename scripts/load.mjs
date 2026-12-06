import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Webhook } from "standardwebhooks";
import { eventually, localWorker, postgres } from "./local.mjs";

const total = 800;
const endpoints = 8;
const concurrency = 8;
const bodyBytes = 1024;
const service = await postgres();
let worker;
try {
  const delivered = new Map();
  const verifiers = new Map();
  const invalid = [];
  worker = await localWorker(service.url, {
    receiver: async (request) => {
      const path = new URL(request.url).pathname;
      const headers = Object.fromEntries(request.headers);
      const id = headers["webhook-id"];
      try {
        const raw = await request.text();
        const payload = verifiers.get(path).verify(raw, headers);
        assert.equal(payload.data.content.length, bodyBytes);
        if (delivered.has(id)) throw new Error("Duplicate webhook ID");
        delivered.set(id, performance.now());
        return new Response(null, { status: 204 });
      } catch (error) {
        invalid.push(error.message);
        return new Response(null, { status: 422 });
      }
    },
  });
  for (let i = 0; i < endpoints; i++) {
    const response = await worker.api("/api/endpoints", {
      method: "POST",
      body: {
        name: `Load receiver ${i}`,
        url: `https://receiver.test/load-${i}`,
        event_types: [`load.${i}`],
        concurrency,
        rate_per_second: 1000,
      },
    });
    assert.equal(response.status, 201);
    verifiers.set(
      `/load-${i}`,
      new Webhook((await response.json()).signing_secret),
    );
  }
  const wake = await worker.api("/api/sweep", { method: "POST" });
  assert.equal(wake.status, 202);
  await wake.text();
  const begin = performance.now();
  await service.db.query(
    `
    SELECT webhooks.enqueue('load.' || (i % $1), jsonb_build_object('n', i::integer, 'content', repeat('x', $2)))
    FROM generate_series(1, $3::integer) i`,
    [endpoints, bodyBytes, total],
  );
  const sending = performance.now();
  await eventually(async () => {
    assert.deepEqual(invalid, []);
    const {
      rows: [row],
    } = await service.db.query(
      "SELECT count(*)::integer AS count FROM webhooks.outbox WHERE state = 'delivered'",
    );
    return row.count === total;
  }, 60_000);
  const finished = performance.now();
  const durations = [...delivered.values()]
    .map((time) => time - sending)
    .sort((a, b) => a - b);
  const quantile = (p) =>
    Number(durations[Math.ceil(p * durations.length) - 1].toFixed(1));
  assert.equal(delivered.size, total);
  assert.deepEqual(invalid, []);
  console.log(
    JSON.stringify({
      deliveries: total,
      endpoints,
      concurrency,
      payloadFieldBytes: bodyBytes,
      problemDeliveries: invalid.length,
      enqueueMs: Number((sending - begin).toFixed(1)),
      committedThroughputPerSec: Number(
        ((total * 1000) / (finished - sending)).toFixed(1),
      ),
      commitToReceiverMs: {
        p50: quantile(0.5),
        p95: quantile(0.95),
        p99: quantile(0.99),
      },
    }),
  );
} finally {
  try {
    await worker?.close();
  } finally {
    await service.close();
  }
}
