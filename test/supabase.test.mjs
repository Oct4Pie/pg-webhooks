import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { eventually, localWorker } from "../scripts/local.mjs";
import { supabase } from "../scripts/supabase.mjs";

test(
  "Wake the Worker with pg_net after commit",
  { timeout: 920_000 },
  async (t) => {
    const service = await supabase();
    t.after(service.close);
    const requests = [];
    const worker = await localWorker(service.url, {
      host: "0.0.0.0",
      receiver: async (request) => {
        requests.push(await request.json());
        return new Response(null, { status: 204 });
      },
    });
    t.after(worker.close);

    const context = execFileSync("docker", ["context", "show"], {
      encoding: "utf8",
    }).trim();
    const isLinux = process.platform === "linux";
    let gateway = context.startsWith("colima")
      ? "host.lima.internal"
      : "host.docker.internal";
    if (isLinux) {
      gateway = execFileSync(
        "docker",
        [
          "network",
          "inspect",
          "bridge",
          "--format",
          "{{(index .IPAM.Config 0).Gateway}}",
        ],
        { encoding: "utf8" },
      ).trim();
    }
    const doorbell = `http://${gateway}:${worker.address.port}/doorbell`;
    await service.db.query(
      "INSERT INTO webhooks.doorbell (url, token) VALUES ($1, $2)",
      [doorbell, worker.keys.DOORBELL_KEY],
    );
    const created = await worker.api("/api/endpoints", {
      method: "POST",
      body: {
        name: "Supabase inserts",
        url: "https://receiver.test/supabase",
        event_types: ["orders.inserted"],
      },
    });
    assert.equal(created.status, 201, await created.text());

    await service.db.query(`
    CREATE TABLE public.commitrelay_orders (id integer PRIMARY KEY, amount integer NOT NULL);
    CREATE TRIGGER send_order AFTER INSERT ON public.commitrelay_orders FOR EACH ROW
    EXECUTE FUNCTION webhooks.enqueue_insert('orders.inserted', 'id');`);
    await service.db.query(
      "BEGIN; INSERT INTO public.commitrelay_orders VALUES (1, 50), (2, 75)",
    );
    await wait(250);
    assert.equal(requests.length, 0);
    const audit = await service.db.query(
      "SELECT count(*)::integer AS count FROM net._http_response",
    );
    assert.equal(audit.rows[0].count, 0);
    await service.db.query("ROLLBACK");
    assert.equal(
      (
        await service.db.query(
          "SELECT count(*)::integer AS count FROM webhooks.events",
        )
      ).rows[0].count,
      0,
    );
    await service.db.query(
      "INSERT INTO public.commitrelay_orders VALUES (1, 50), (2, 75)",
    );
    try {
      await eventually(async () => {
        const { rows } = await service.db.query(
          "SELECT status_code, error_msg FROM net._http_response",
        );
        return rows.filter((row) => row.status_code === 202).length === 1;
      }, 15_000);
    } catch (error) {
      const { rows } = await service.db.query(
        "SELECT status_code, error_msg FROM net._http_response",
      );
      throw new Error(
        `pg_net did not reach the Worker: ${JSON.stringify(rows)}`,
        { cause: error },
      );
    }
    await eventually(
      async () =>
        (
          await service.db.query(
            "SELECT count(*)::integer AS count FROM webhooks.outbox WHERE state = 'delivered'",
          )
        ).rows[0].count === 2,
    );
    assert.deepEqual(
      requests.sort((a, b) => a.data.id - b.data.id),
      [
        { type: "orders.inserted", data: { id: 1, amount: 50 } },
        { type: "orders.inserted", data: { id: 2, amount: 75 } },
      ],
    );
  },
);
