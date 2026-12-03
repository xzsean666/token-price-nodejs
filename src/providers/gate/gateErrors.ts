import { TokenPriceError } from "../../domain/errors";
import type { HttpResponse } from "../../transport/HttpTransport";
import { normalizeProviderTransportError, parseRetryAfterMs } from "../providerUtils";

export function classifyGateResponse(response: HttpResponse): TokenPriceError | null {
  if (response.status >= 200 && response.status < 300) return null;
  if (response.status === 404) return error("MARKET_NOT_FOUND", "Gate Spot USDT market was not found.", false);
  if (response.status === 429) return error("RATE_LIMITED", "Gate rate limit was reached.", true, parseRetryAfterMs(response));
  if (response.status === 408) return error("REQUEST_TIMEOUT", "Gate request timed out.", true);
  if (response.status >= 500 && response.status <= 599) return error("PROVIDER_UNAVAILABLE", "Gate is temporarily unavailable.", true, parseRetryAfterMs(response));
  return error("INVALID_PROVIDER_RESPONSE", "Gate returned an unexpected HTTP response.", false);
}

export function normalizeGateTransportError(value: unknown): TokenPriceError | null {
  return normalizeProviderTransportError("gate", "Gate", value);
}

function error(code: TokenPriceError["code"], message: string, retryable: boolean, retryAfterMs?: number): TokenPriceError {
  return new TokenPriceError({ code, message, retryable, provider: "gate", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}
