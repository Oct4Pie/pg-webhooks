export const LEASE_SECONDS = 60;
export const HTTP_TIMEOUT_MS = 10_000;
export const SWEEP_MS = 2_000;
export const OBJECT_THRESHOLD = 64 * 1024;

const RETRY_AFTER_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

export function retryDelay(
  attempt: number,
  retryAfter: string | null,
  now = Date.now(),
  random = Math.random(),
) {
  const ceiling = Math.min(900_000, 2_000 * 2 ** (attempt - 1));
  const backoff = Math.round(ceiling * (0.5 + random * 0.5));
  if (!retryAfter) return backoff;
  const delay = /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * 1000
    : Date.parse(retryAfter) - now;
  return Math.max(backoff, Math.min(RETRY_AFTER_LIMIT_MS, delay || 0));
}

export function retryable(status: number) {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}
