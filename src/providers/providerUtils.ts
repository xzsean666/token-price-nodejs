import { TokenPriceError } from "../domain/errors";
import { isHttpTransportError, type HttpResponse } from "../transport/HttpTransport";

export function parseRetryAfterMs(response: HttpResponse): number | undefined {
  const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
  const raw = Array.isArray(value) ? value[0] : value;
  const seconds = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1_000) : undefined;
}

export function normalizeProviderTransportError(
  provider: string,
  label: string,
  value: unknown,
): TokenPriceError | null {
  if (!isHttpTransportError(value)) return null;
  const message =
    value.code === "REQUEST_TIMEOUT"
      ? `${label} request timed out.`
      : value.code === "PROXY_ERROR"
        ? `${label} request failed at the proxy boundary.`
        : value.code === "REQUEST_ABORTED"
          ? `${label} request was aborted.`
          : `${label} network request failed.`;
  return new TokenPriceError({
    code: value.code as any,
    message,
    retryable: value.retryable,
    provider,
  });
}

export function orderedRoundRobinEndpoints(endpoints: readonly string[], startIndex: number): readonly string[] {
  const start = startIndex % endpoints.length;
  return Object.freeze(endpoints.map((_, index) => endpoints[(start + index) % endpoints.length]!));
}
