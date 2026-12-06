import ipaddr from "ipaddr.js";

export class UnsafeEndpoint extends Error {}

export function endpointUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeEndpoint("Invalid endpoint URL");
  }
  const host = url.hostname.replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ||
    host.length > 253 ||
    ipaddr.isValid(host) ||
    /\.(localhost|local|internal|onion|invalid|lan|home|arpa|example)$/.test(
      host,
    )
  ) {
    throw new UnsafeEndpoint(
      "Use an HTTPS URL on port 443 with a public hostname",
    );
  }
  url.hostname = host;
  return url;
}

export function publicAddress(value: string) {
  if (!ipaddr.isValid(value) || value.includes("%")) return false;
  const address = ipaddr.parse(value);
  if (address.range() !== "unicast") return false;
  if (address.kind() === "ipv4") return true;
  const v6 = address as ipaddr.IPv6;
  return (
    v6.match(ipaddr.IPv6.parse("2000::"), 3) &&
    !v6.match(ipaddr.IPv6.parse("2001::"), 23) &&
    !v6.match(ipaddr.IPv6.parse("3fff::"), 20)
  );
}

async function resolveAddresses(host: string, signal: AbortSignal) {
  const records = await Promise.all(
    ["A", "AAAA"].map(async (type) => {
      const url = new URL("https://cloudflare-dns.com/dns-query");
      url.search = new URLSearchParams({ name: host, type }).toString();
      const response = await fetch(url, {
        headers: { accept: "application/dns-json" },
        redirect: "error",
        signal,
      });
      if (!response.ok) throw new Error("DNS lookup failed");
      const result = await response.json<{
        Status: number;
        Answer?: { type: number; data: string }[];
      }>();
      if (result.Status !== 0 && result.Status !== 3)
        throw new Error("DNS lookup failed");
      return (result.Answer ?? [])
        .filter((record) => record.type === 1 || record.type === 28)
        .map((record) => record.data);
    }),
  );
  return records.flat();
}

const decoder = new TextDecoder("latin1");

export async function readResponse(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let headers = "";
  let consumed = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Incomplete HTTP response");
      headers += decoder.decode(
        value.subarray(0, 16_384 - consumed - headers.length),
      );
      let boundary: number;
      while ((boundary = headers.indexOf("\r\n\r\n")) !== -1) {
        const [line, ...fields] = headers.slice(0, boundary).split("\r\n");
        const status = Number(
          /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: |$)/.exec(line)?.[1],
        );
        if (!status || status === 101) throw new Error("Invalid HTTP response");
        if (status >= 200) {
          const retryAfter = fields.find((field) =>
            /^retry-after:/i.test(field),
          );
          return {
            status,
            retryAfter: retryAfter?.slice("retry-after:".length).trim() ?? null,
          };
        }
        consumed += boundary + 4;
        headers = headers.slice(boundary + 4);
      }
      if (consumed + headers.length >= 16_384)
        throw new Error("HTTP response headers too large");
    }
  } finally {
    reader.releaseLock();
  }
}

export type Dial = (
  ip: string,
  host: string,
  signal: AbortSignal,
) => Promise<{
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close: () => Promise<void>;
}>;

export async function postPinned(
  value: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  dial: Dial,
  resolve = resolveAddresses,
) {
  const url = endpointUrl(value);
  const addresses = await resolve(url.hostname, signal);
  if (addresses.some((address) => !publicAddress(address))) {
    throw new UnsafeEndpoint("Endpoint DNS returned a non-public address");
  }
  if (!addresses.length) throw new Error("Endpoint hostname has no addresses");
  const ip = ipaddr.parse(addresses[0]).toString();
  signal.throwIfAborted();
  const socket = await dial(ip, url.hostname, signal);
  const close = () => {
    void socket.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const encoder = new TextEncoder();
    const payload = encoder.encode(body);
    const lines = [
      `POST ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.hostname}`,
      "Connection: close",
      `Content-Length: ${payload.length}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      "",
      "",
    ];
    const writer = socket.writable.getWriter();
    try {
      await writer.write(encoder.encode(lines.join("\r\n")));
      await writer.write(payload);
    } finally {
      writer.releaseLock();
    }
    return await readResponse(socket.readable);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}
