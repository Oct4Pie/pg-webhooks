import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { connect, migrate, projectDir } from "./local.mjs";

const run = promisify(execFile);
const command = "node_modules/.bin/supabase";

export async function supabase() {
  const project = await projectDir();
  const workdir = resolve(project.directory);
  let db;
  let started = false;
  const { stdout } = await run("docker", [
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  const invoke = (args) =>
    run(command, [...args, "--workdir", workdir], {
      timeout: 900_000,
      maxBuffer: 4_000_000,
      env: {
        ...process.env,
        DOCKER_HOST: process.env.DOCKER_HOST || stdout.trim(),
      },
    });
  const close = async () => {
    try {
      await db?.end();
    } finally {
      try {
        if (started) await invoke(["stop", "--no-backup"]);
      } finally {
        await project.close();
      }
    }
  };

  try {
    await invoke(["init"]);
    const file = `${workdir}/supabase/config.toml`;
    let config = await readFile(file, "utf8");
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    config = config.replace(/^port = 54322$/m, `port = ${port}`);
    config = config.replace(
      /^project_id = .*$/m,
      `project_id = "${workdir.split("/").at(-1)}"`,
    );
    const excluded =
      "gotrue,realtime,storage-api,imgproxy,kong,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor";
    await writeFile(file, config);
    started = true;
    try {
      await invoke(["start", "-x", excluded]);
    } catch (error) {
      throw new Error(
        `Supabase local start failed (exit ${error.code ?? "unknown"}): ${error.stderr?.slice(-2000)}`,
      );
    }
    const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    db = connect(url);
    await db.connect();
    await db.query("CREATE EXTENSION IF NOT EXISTS pg_net");
    await migrate(db);
    await db.query(await readFile("sql/doorbell.sql", "utf8"));
    return { url, db, close };
  } catch (error) {
    await close();
    throw error;
  }
}
