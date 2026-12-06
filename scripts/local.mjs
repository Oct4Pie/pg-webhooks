import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import pg from "pg";

const run = promisify(execFile);
const config = JSON.parse(
  await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
);
const migration = new URL("../sql/commitrelay--1.0.0.sql", import.meta.url);
const image = "postgres:15-alpine";
const id = () => randomBytes(6).toString("hex");

export async function eventually(probe, duration = 15_000) {
  const deadline = Date.now() + duration;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await wait(80);
  }
  throw new Error("Timed out waiting for local service or result", {
    cause: lastError,
  });
}

export function connect(url) {
  return new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 1_000,
  });
}

export async function migrate(db) {
  await db.query(await readFile(migration, "utf8"));
}

export async function postgres() {
  const name = `commitrelay-pg-${id()}`;
  const password = id();
  const remove = ["rm", "-f", "-v", name];
  const removeOnExit = () => {
    // Miniflare exits synchronously on signals, so async finally blocks may not run.
    try {
      execFileSync("docker", remove, { stdio: "ignore", timeout: 10_000 });
    } catch {}
  };
  const close = async () => {
    await run("docker", remove);
    process.off("exit", removeOnExit);
  };
  await run(
    "docker",
    [
      "run",
      "--detach",
      "--name",
      name,
      "--publish",
      "127.0.0.1::5432",
      "--env",
      `POSTGRES_PASSWORD=${password}`,
      image,
    ],
    { timeout: 600_000 },
  );
  process.once("exit", removeOnExit);
  let db;
  try {
    const { stdout } = await run("docker", ["port", name, "5432/tcp"]);
    const url = `postgresql://postgres:${password}@${stdout.trim()}/postgres`;
    db = await eventually(async () => {
      const candidate = connect(url);
      try {
        await candidate.connect();
        return candidate;
      } catch (error) {
        await candidate.end();
        throw error;
      }
    }, 60_000);
    await migrate(db);
    return {
      name,
      db,
      url,
      close: async () => {
        try {
          await db.end();
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    try {
      await db?.end();
    } finally {
      await close();
    }
    throw error;
  }
}

let bundle;
export async function localWorker(
  url,
  { receiver, keys, persist, host = "127.0.0.1" } = {},
) {
  if (keys === undefined) {
    keys = {
      API_KEY: randomBytes(32).toString("hex"),
      KEK: randomBytes(32).toString("base64"),
      DOORBELL_KEY: randomBytes(32).toString("hex"),
    };
  }
  bundle ??= build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    conditions: ["workerd"],
    external: ["cloudflare:*"],
    loader: { ".html": "text" },
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire("/index.mjs");',
    },
    sourcemap: "inline",
    target: "es2023",
  }).then((result) => result.outputFiles[0].text);
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: [
        { type: "ESModule", path: "index.mjs", contents: await bundle },
      ],
      name: config.name,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: Object.fromEntries(
        config.durable_objects.bindings.map((binding) => [
          binding.name,
          { className: binding.class_name, useSQLite: true },
        ]),
      ),
      hyperdrives: { DATABASE: url },
      r2Buckets: { PAYLOADS: "commitrelay-payloads" },
      bindings: { ...config.vars, ...keys },
      serviceBindings: receiver
        ? {
            LOCAL_RECEIVER: async (request) => {
              const result = await receiver(request);
              return new Response(result.body, result);
            },
          }
        : {},
      ...(persist && { resourcePersistencePath: persist }),
      unsafeTriggerHandlers: true,
      cf: false,
      host,
      port: 0,
    }),
  );
  try {
    const address = await worker.ready;
    const api = async (
      path,
      { method = "GET", body, token = keys.API_KEY } = {},
    ) =>
      worker.dispatchFetch(new URL(path, address).href, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    return { worker, address, api, keys, close: () => worker.dispose() };
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

export async function projectDir() {
  const directory = `.local/commitrelay-${id()}`;
  await mkdir(directory, { recursive: true });
  return {
    directory,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}
