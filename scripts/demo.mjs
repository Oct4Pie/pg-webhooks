import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { Webhook } from "standardwebhooks";
import { eventually, localWorker, postgres, projectDir } from "./local.mjs";

const args = new Set(process.argv.slice(2));
const capture = args.has("--capture");
const smoke = args.has("--smoke");
let signal;
let finish;
const stopping = new Promise((resolve) => {
  finish = resolve;
});
for (const name of ["SIGINT", "SIGTERM"])
  process.on(name, () => {
    signal = name;
    finish();
  });

const service = await postgres();
let worker;
try {
  const verifiers = new Map();
  const received = new Map();
  const rejected = new Set(["/warehouse"]);
  worker = await localWorker(service.url, {
    receiver: async (request) => {
      const path = new URL(request.url).pathname;
      const id = request.headers.get("webhook-id");
      const verifier = verifiers.get(path);
      if (!verifier) return new Response(null, { status: 404 });
      verifier.verify(
        await request.text(),
        Object.fromEntries(request.headers),
      );
      received.set(id, (received.get(id) ?? 0) + 1);
      return new Response(null, { status: rejected.has(path) ? 422 : 204 });
    },
  });

  for (const [name, path, eventTypes] of [
    ["Billing service", "/billing", ["invoice.paid", "invoice.voided"]],
    ["Warehouse sync", "/warehouse", ["order.ready", "order.cancelled"]],
    ["Account events", "/accounts", ["account.created", "account.verified"]],
  ]) {
    const result = await worker.api("/api/endpoints", {
      method: "POST",
      body: {
        name,
        url: `https://receiver.test${path}`,
        event_types: eventTypes,
      },
    });
    assert.equal(result.status, 201);
    verifiers.set(path, new Webhook((await result.json()).signing_secret));
  }

  for (const [type, data] of [
    ["account.created", { account: 713 }],
    ["invoice.paid", { invoice: 1201, amount: 1999 }],
    ["order.ready", { order: 844 }],
    ["account.verified", { account: 713 }],
    ["invoice.voided", { invoice: 1203 }],
    ["order.cancelled", { order: 908 }],
    ["invoice.paid", { invoice: 1204, amount: 4900 }],
    ["order.ready", { order: 917 }],
  ]) {
    await service.db.query("SELECT webhooks.enqueue($1, $2::jsonb)", [
      type,
      JSON.stringify(data),
    ]);
  }
  await worker.api("/api/sweep", { method: "POST" });
  await eventually(async () => {
    const { rows } = await service.db.query(
      "SELECT state, count(*)::integer AS count FROM webhooks.outbox GROUP BY state",
    );
    return (
      rows.some((row) => row.state === "delivered" && row.count === 5) &&
      rows.some((row) => row.state === "dead" && row.count === 3)
    );
  });
  assert.equal(received.size, 8);
  const {
    rows: [failure],
  } = await service.db.query(
    "SELECT id FROM webhooks.outbox WHERE state = 'dead' ORDER BY created_at DESC",
  );
  rejected.clear();

  if (capture) {
    const { chromium } = await import("playwright");
    const project = await projectDir();
    try {
      const browser = await chromium.launchPersistentContext(
        project.directory,
        {
          channel: "chrome",
          headless: true,
          viewport: { width: 1210, height: 775 },
          deviceScaleFactor: 1,
        },
      );
      try {
        const page = browser.pages()[0];
        await page.goto(worker.address.href);
        await page.getByLabel("API key").fill(worker.keys.API_KEY);
        await page.getByRole("button", { name: "Unlock" }).click();
        await page.getByText("8 deliveries", { exact: true }).waitFor();
        await mkdir("docs/media", { recursive: true });
        await page.screenshot({ path: "docs/media/deliveries.png" });
        await page.getByRole("button", { name: "Failed", exact: true }).click();
        await page.getByText("3 deliveries", { exact: true }).waitFor();
        await page
          .getByRole("button", { name: "Details", exact: true })
          .first()
          .click();
        await page
          .getByRole("dialog")
          .getByRole("listitem")
          .filter({ hasText: "HTTP 422" })
          .waitFor();
        await page.getByRole("button", { name: "Close", exact: true }).click();
        page.once("dialog", (dialog) => dialog.accept());
        await page
          .getByRole("button", { name: "Replay", exact: true })
          .first()
          .click();
        await page.getByText("Replay queued.", { exact: false }).waitFor();
      } finally {
        await browser.close();
      }
    } finally {
      await project.close();
    }
  } else if (smoke) {
    const response = await worker.api("/api/replay", {
      method: "POST",
      body: { delivery_id: failure.id },
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).items.length, 1);
  }

  if (capture || smoke) {
    await eventually(
      async () =>
        (
          await service.db.query(
            "SELECT id FROM webhooks.outbox WHERE replay_of = $1 AND state = 'delivered'",
            [failure.id],
          )
        ).rowCount === 1,
    );
    assert.equal(received.size, 9);
    console.log(
      "Verified eight signed deliveries and a successful signed replay.",
    );
  } else if (!signal) {
    console.log(`Dashboard: ${worker.address.href}`);
    console.log(`Local management key: ${worker.keys.API_KEY}`);
    console.log(
      "Five deliveries succeeded and three failed. Replay a failure to see it succeed.",
    );
    console.log(
      "Press Ctrl+C to stop the Worker and remove its test database.",
    );
    await stopping;
  }
} finally {
  try {
    await worker?.close();
  } finally {
    await service.close();
  }
}
