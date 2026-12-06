import { DurableObject } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";
import type { Client } from "pg";
import { database } from "./database";
import { openSecret, sign } from "./crypto";
import {
  HTTP_TIMEOUT_MS,
  LEASE_SECONDS,
  OBJECT_THRESHOLD,
  SWEEP_MS,
  retryDelay,
  retryable,
} from "./policy";
import { postPinned, UnsafeEndpoint, type Dial } from "./transport";
import type { Endpoint, Env, Job } from "./types";

const dial: Dial = async (ip, host, signal) => {
  const hostname = ip.includes(":") ? `[${ip}]` : ip;
  const socket = connect(
    { hostname, port: 443 },
    { secureTransport: "starttls", allowHalfOpen: false },
  );
  void socket.closed.catch(() => {});
  const close = () => {
    void socket.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    await socket.opened;
    const secure = socket.startTls({ expectedServerHostname: host });
    void secure.closed.catch(() => {});
    return secure;
  } catch (error) {
    close();
    throw error;
  } finally {
    signal.removeEventListener("abort", close);
  }
};

async function bodyFor(db: Client, env: Env, eventId: string) {
  const {
    rows: [event],
  } = await db.query<{ body: string | null; object_key: string | null }>(
    "SELECT body, object_key FROM webhooks.events WHERE id = $1",
    [eventId],
  );
  if (!event) throw new Error("Event payload is missing");
  if (event.body === null) {
    const object = await env.PAYLOADS.get(event.object_key!);
    if (!object) throw new Error("Event object is missing");
    return object.text();
  }
  if (new TextEncoder().encode(event.body).length > OBJECT_THRESHOLD) {
    const key = `events/${eventId}.json`;
    await db.query(
      "UPDATE webhooks.events SET object_key = $2 WHERE id = $1 AND object_key IS NULL",
      [eventId, key],
    );
    await env.PAYLOADS.put(key, event.body, {
      httpMetadata: { contentType: "application/json" },
    });
    await db.query(
      "UPDATE webhooks.events SET body = NULL WHERE id = $1 AND object_key = $2",
      [eventId, key],
    );
  }
  return event.body;
}

async function deliver(
  db: Client,
  env: Env,
  endpoint: Endpoint,
  job: Job,
  admit: () => Promise<void>,
) {
  let status: number | null = null;
  let error: string | null = null;
  let delay: number | null = null;
  try {
    const [body, current] = await Promise.all([
      bodyFor(db, env, job.event_id),
      openSecret(env.KEK, endpoint.id, endpoint.secret),
    ]);
    const keys = [current];
    if (
      endpoint.previous_secret &&
      endpoint.previous_until &&
      endpoint.previous_until.getTime() > Date.now()
    ) {
      keys.push(
        await openSecret(env.KEK, endpoint.id, endpoint.previous_secret),
      );
    }
    const headers = await sign(job.id, body, keys);
    await admit();
    const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    const response =
      env.LOCAL_RECEIVER && new URL(endpoint.url).hostname === "receiver.test"
        ? await env.LOCAL_RECEIVER.fetch(endpoint.url, {
            method: "POST",
            headers,
            body,
            redirect: "manual",
            signal,
          })
        : await postPinned(endpoint.url, body, headers, signal, dial);
    status = response.status;
    if ("headers" in response) await response.body?.cancel();
    if (status < 200 || status >= 300) {
      error =
        status >= 300 && status < 400
          ? `HTTP ${status} (redirect refused)`
          : `HTTP ${status}`;
      if (retryable(status)) {
        const retryAfter =
          "headers" in response
            ? response.headers.get("retry-after")
            : response.retryAfter;
        delay = retryDelay(job.attempt_count, retryAfter);
      }
    }
  } catch (cause) {
    error =
      cause instanceof UnsafeEndpoint
        ? cause.message
        : "Delivery I/O failed or timed out";
    if (!(cause instanceof UnsafeEndpoint))
      delay = retryDelay(job.attempt_count, null);
  }
  await db.query("SELECT webhooks.finish($1, $2, $3, $4, $5)", [
    job.id,
    job.lease_token,
    status,
    error,
    delay,
  ]);
}

export class EndpointGate extends DurableObject<Env> {
  private running = false;

  async fetch(request: Request) {
    if (this.running) return new Response(null, { status: 204 });
    const endpointId = new URL(request.url).pathname.slice(1);
    this.running = true;
    try {
      await database(this.env, async (db) => {
        const {
          rows: [endpoint],
        } = await db.query<Endpoint>(
          `SELECT id, url, secret, previous_secret, previous_until, concurrency, rate_per_second
            FROM webhooks.endpoints WHERE id = $1 AND enabled`,
          [endpointId],
        );
        if (!endpoint) return;
        let started = (await this.ctx.storage.get<number[]>("started")) ?? [];
        const deadline = Date.now() + 1_500;
        for (let batch = 0; batch < 8 && Date.now() < deadline; batch++) {
          const now = Date.now();
          started = started.filter((time) => time > now - 1000);
          const permits = Math.min(
            endpoint.concurrency,
            endpoint.rate_per_second - started.length,
          );
          if (permits <= 0) break;
          const { rows: jobs } = await db.query<Job>(
            "SELECT * FROM webhooks.claim($1, $2, $3)",
            [endpointId, permits, LEASE_SECONDS],
          );
          if (!jobs.length) break;
          const admit = async () => {
            started.push(Date.now());
            await this.ctx.storage.put("started", started.slice());
          };
          const outcomes = await Promise.allSettled(
            jobs.map((job) => deliver(db, this.env, endpoint, job, admit)),
          );
          if (outcomes.some((outcome) => outcome.status === "rejected")) {
            console.error("Could not finalize endpoint batch", endpointId);
            break;
          }
          if (jobs.length < permits) break;
        }
      });
      return new Response(null, { status: 204 });
    } finally {
      this.running = false;
    }
  }
}

export class Sweeper extends DurableObject<Env> {
  private running = false;

  async fetch() {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + 250)
      await this.ctx.storage.setAlarm(Date.now() + 50);
    return new Response(null, { status: 204 });
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    if (this.running) return;
    this.running = true;
    try {
      const cursor = (await this.ctx.storage.get<string>("cursor")) ?? null;
      const endpoints = await database(this.env, async (db) => {
        const { rows } = await db.query<{ id: string }>(
          `
          SELECT p.id FROM webhooks.endpoints p WHERE p.enabled AND EXISTS (
            SELECT 1 FROM webhooks.outbox o WHERE o.endpoint_id = p.id
              AND o.state IN ('pending', 'leased') AND o.available_at <= now()
          ) ORDER BY (p.id <= $1::uuid), p.id LIMIT 24`,
          [cursor],
        );
        return rows;
      });
      if (!endpoints.length) return;
      await this.ctx.storage.put("cursor", endpoints[endpoints.length - 1].id);
      const outcomes = await Promise.allSettled(
        endpoints.map(async ({ id }) => {
          const response = await this.env.ENDPOINTS.getByName(id).fetch(
            `https://gate/${id}`,
          );
          await response.body?.cancel();
          if (!response.ok) throw new Error("Endpoint gate failed");
        }),
      );
      if (outcomes.some((outcome) => outcome.status === "rejected"))
        console.error("Endpoint sweep partially failed");
    } finally {
      this.running = false;
    }
  }
}

export async function wake(env: Env) {
  const response = await env.SWEEPER.getByName("sweep").fetch(
    "https://sweeper/wake",
  );
  if (!response.ok) throw new Error("Could not schedule sweep");
}
