import { api } from "./api";
import { authorized } from "./crypto";
import { cleanup, database } from "./database";
import { wake } from "./delivery";
import dashboard from "./dashboard.html";
import type { Env } from "./types";

export { EndpointGate, Sweeper } from "./delivery";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const schedule = () =>
      ctx.waitUntil(
        wake(env).catch(() => console.error("Could not wake sweeper")),
      );
    if (request.method === "GET" && url.pathname === "/") {
      const nonce = crypto.randomUUID();
      return new Response(dashboard.replaceAll("__NONCE__", nonce), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (request.method === "GET" && url.pathname === "/healthz")
      return new Response("ok");
    if (request.method === "POST" && url.pathname === "/doorbell") {
      if (!(await authorized(request, env.DOORBELL_KEY)))
        return new Response(null, { status: 401 });
      try {
        await wake(env);
        return new Response(null, { status: 202 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (!url.pathname.startsWith("/api/"))
      return new Response(null, { status: 404 });
    if (!(await authorized(request, env.API_KEY)))
      return Response.json({ error: "API key required" }, { status: 401 });
    try {
      const response = await database(env, (db) =>
        api(db, env, request, url, schedule),
      );
      response.headers.set("cache-control", "no-store");
      response.headers.set("x-content-type-options", "nosniff");
      return response;
    } catch (error) {
      console.error(
        "Management request failed",
        error instanceof Error ? error.name : "unknown",
      );
      return Response.json(
        { error: "Database or service unavailable" },
        { status: 503 },
      );
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(wake(env));
    ctx.waitUntil(cleanup(env));
  },
} satisfies ExportedHandler<Env>;
