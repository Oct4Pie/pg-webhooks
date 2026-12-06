import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import fc from "fast-check";
import { Webhook } from "standardwebhooks";

async function load(file) {
  const result = await build({
    entryPoints: [file],
    bundle: true,
    format: "esm",
    write: false,
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
}

const { retryDelay, retryable } = await load("src/policy.ts");
const { postPinned, endpointUrl, publicAddress, readResponse, UnsafeEndpoint } =
  await load("src/transport.ts");
const { newSecret, openSecret, sign } = await load("src/crypto.ts");

test("Bound backoff and honor Retry-After", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 20 }),
      fc.double({ min: 0, max: 1, noNaN: true }),
      (attempt, jitter) => {
        const ceiling = Math.min(900_000, 2000 * 2 ** (attempt - 1));
        const delay = retryDelay(attempt, null, 0, jitter);
        assert.ok(delay >= ceiling / 2 && delay <= ceiling);
      },
    ),
    { numRuns: 1000 },
  );
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retryDelay(1, "9", now, 0), 9_000);
  assert.equal(
    retryDelay(1, new Date(now + 23_000).toUTCString(), now, 0),
    23_000,
  );
  assert.equal(retryDelay(1, "-15", now, 0), 1_000);
  assert.equal(retryDelay(1, "garbage", now, 0), 1_000);
  assert.equal(
    retryDelay(1, "9999999999999999999999999999", now, 0),
    604_800_000,
  );
  for (const status of [408, 425, 429, 500, 503, 599])
    assert.ok(retryable(status));
  for (const status of [200, 301, 404, 422]) assert.ok(!retryable(status));
});

test("Reject private addresses and invalid URLs", () => {
  for (const address of [
    "127.0.0.1",
    "169.254.169.254",
    "100.100.100.200",
    "192.168.1.5",
    "10.0.0.1",
    "172.16.0.1",
    "0.0.0.0",
    "198.18.0.1",
    "239.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a9fe:a9fe",
    "2001:db8::1",
    "2002:7f00:1::1",
    "3fff::1",
  ])
    assert.equal(publicAddress(address), false, address);

  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
      (a, b) => {
        assert.equal(publicAddress(`127.${a}.${b}.1`), false);
        assert.equal(publicAddress(`169.254.${a}.${b}`), false);
        assert.equal(publicAddress(`100.${64 + (a % 64)}.${b}.9`), false);
      },
    ),
    { numRuns: 1000 },
  );

  for (const url of [
    "https://2130706433",
    "https://0x7f000001",
    "https://0177.1",
    "https://[::1]",
    "https://metadata.google.internal",
    "https://localhost.",
    "http://api.acme.com",
    "https://user@api.acme.com/",
    "https://api.acme.com:8443/",
    "https://api.acme.com/#x",
  ]) {
    assert.throws(() => endpointUrl(url), UnsafeEndpoint, url);
  }
  assert.equal(
    endpointUrl("https://API.ACME.COM.:443/path").hostname,
    "api.acme.com",
  );
  assert.equal(publicAddress("8.8.8.8"), true);
  assert.equal(publicAddress("2606:4700:4700::1111"), true);
});

function responseStream(...chunks) {
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(Buffer.from(chunk)));
      controller.close();
    },
  });
}

test("Pin the dial target and stop at redirects", async () => {
  let lookups = 0;
  const dials = [];
  const sent = [];
  const dial = async (ip, hostname) => {
    dials.push([ip, hostname]);
    return {
      readable: responseStream(
        "HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 302 Fo",
        "und\r\nLocation: https://169.254.169.254/latest\r\nRetry-After: 9\r\n\r\n",
      ),
      writable: new WritableStream({
        write(chunk) {
          sent.push(Buffer.from(chunk));
        },
      }),
      close: async () => {},
    };
  };
  const resolve = async () => (++lookups === 1 ? ["8.8.8.8"] : ["127.0.0.1"]);
  const signal = AbortSignal.timeout(1000);
  const result = await postPinned(
    "https://api.acme.com/hook?q=1",
    '{"ok":"✓"}',
    {},
    signal,
    dial,
    resolve,
  );
  assert.deepEqual(result, { status: 302, retryAfter: "9" });
  assert.deepEqual(dials, [["8.8.8.8", "api.acme.com"]]);
  assert.equal(lookups, 1);
  assert.match(
    Buffer.concat(sent).toString(),
    /^POST \/hook\?q=1 HTTP\/1\.1\r\nHost: api\.acme\.com\r\n/,
  );
  await assert.rejects(
    postPinned("https://api.acme.com", "", {}, signal, dial, async () => [
      "8.8.8.8",
      "169.254.169.254",
    ]),
    UnsafeEndpoint,
  );
  assert.equal(dials.length, 1);
  await assert.rejects(
    readResponse(responseStream("HTTP/1.1 200 OK\r\nX: " + "a".repeat(20_000))),
    /too large/,
  );
});

test("Verify signatures from both keys", async () => {
  const kek = Buffer.alloc(32, 5).toString("base64");
  const old = await newSecret(kek, "endpoint");
  const current = await newSecret(kek, "endpoint");
  const raw = await Promise.all(
    [current, old].map((secret) =>
      openSecret(kek, "endpoint", secret.envelope),
    ),
  );
  assert.equal(
    JSON.stringify(current.envelope).includes(current.signingSecret.slice(6)),
    false,
  );
  await assert.rejects(openSecret(kek, "different-endpoint", current.envelope));
  const body = '{"text":"café"}';
  const headers = await sign("delivery", body, raw);
  for (const secret of [current, old]) {
    assert.deepEqual(new Webhook(secret.signingSecret).verify(body, headers), {
      text: "café",
    });
    assert.throws(() =>
      new Webhook(secret.signingSecret).verify('{"text":"tampered"}', headers),
    );
  }
});
