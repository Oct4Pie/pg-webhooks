import { Client } from "pg";
import type { Env } from "./types";

export async function database<T>(
  env: Env,
  run: (db: Client) => Promise<T>,
): Promise<T> {
  const db = new Client({
    connectionString: env.DATABASE.connectionString,
    connectionTimeoutMillis: 4_000,
    query_timeout: 8_000,
  });
  let closing = false;
  db.on("error", () => {
    if (!closing) console.error("Postgres connection lost");
  });
  try {
    await db.connect();
    return await run(db);
  } finally {
    closing = true;
    await db.end();
  }
}

export async function cleanup(env: Env) {
  const days = Number(env.RETENTION_DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 365)
    throw new Error("Invalid retention period");
  await database(env, async (db) => {
    await db.query(`
      UPDATE webhooks.endpoints SET previous_secret = NULL, previous_until = NULL
      WHERE previous_until <= now()`);
    await db.query(
      `
      DELETE FROM webhooks.outbox WHERE id IN (
        SELECT id FROM webhooks.outbox
        WHERE finished_at < now() - make_interval(days => $1)
        ORDER BY finished_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      )`,
      [days],
    );
    await db.query(
      `
      WITH removed AS (
        DELETE FROM webhooks.events WHERE id IN (
          SELECT e.id FROM webhooks.events e
          WHERE e.created_at < now() - make_interval(days => $1)
            AND NOT EXISTS (SELECT 1 FROM webhooks.outbox o WHERE o.event_id = e.id)
          ORDER BY e.created_at LIMIT 1000 FOR UPDATE SKIP LOCKED
        )
        RETURNING object_key
      )
      INSERT INTO webhooks.object_gc SELECT object_key FROM removed WHERE object_key IS NOT NULL
      ON CONFLICT DO NOTHING`,
      [days],
    );
    const { rows } = await db.query<{ object_key: string }>(
      "SELECT object_key FROM webhooks.object_gc LIMIT 1000",
    );
    if (rows.length) {
      const keys = rows.map((row) => row.object_key);
      await env.PAYLOADS.delete(keys);
      await db.query(
        "DELETE FROM webhooks.object_gc WHERE object_key = ANY($1)",
        [keys],
      );
    }
  });
}
