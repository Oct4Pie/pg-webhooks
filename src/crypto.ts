import type { Envelope } from "./types";

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function bytes(value: string) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function aes(key: Uint8Array<ArrayBuffer>) {
  if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encrypt(
  key: CryptoKey,
  data: Uint8Array<ArrayBuffer>,
  context: string,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      key,
      data,
    ),
  );
  const result = new Uint8Array(iv.length + encrypted.length);
  result.set(iv);
  result.set(encrypted, iv.length);
  return base64(result);
}

async function decrypt(key: CryptoKey, value: string, context: string) {
  const raw = bytes(value);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: raw.subarray(0, 12),
        additionalData: encoder.encode(context),
      },
      key,
      raw.subarray(12),
    ),
  );
}

export async function newSecret(kek: string, endpoint: string) {
  const material = crypto.getRandomValues(new Uint8Array(32));
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const envelope: Envelope = {
    wrapped: await encrypt(await aes(bytes(kek)), dataKey, `key:${endpoint}`),
    body: await encrypt(await aes(dataKey), material, `signing:${endpoint}`),
  };
  return { envelope, signingSecret: `whsec_${base64(material)}` };
}

export async function openSecret(
  kek: string,
  endpoint: string,
  secret: Envelope,
) {
  const key = await decrypt(
    await aes(bytes(kek)),
    secret.wrapped,
    `key:${endpoint}`,
  );
  return decrypt(await aes(key), secret.body, `signing:${endpoint}`);
}

export async function sign(
  id: string,
  body: string,
  keys: Uint8Array<ArrayBuffer>[],
) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const message = encoder.encode(`${id}.${timestamp}.${body}`);
  const signatures = await Promise.all(
    keys.map(async (key) => {
      const hmac = await crypto.subtle.importKey(
        "raw",
        key,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      return `v1,${base64(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, message)))}`;
    }),
  );
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
  };
}

export async function authorized(request: Request, key?: string) {
  if (!key || key.length < 32) return false;
  const [expected, received] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${key}`)),
    crypto.subtle.digest(
      "SHA-256",
      encoder.encode(request.headers.get("authorization") ?? ""),
    ),
  ]);
  let difference = 0;
  const left = new Uint8Array(expected);
  const right = new Uint8Array(received);
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}
