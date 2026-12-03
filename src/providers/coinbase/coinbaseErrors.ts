import { TokenPriceError } from "../../domain/errors";
import type { HttpResponse } from "../../transport/HttpTransport";
import { normalizeProviderTransportError, parseRetryAfterMs } from "../providerUtils";

export function classifyCoinbaseResponse(response: HttpResponse): TokenPriceError | null {
  if (response.status >= 200 && response.status < 300) return null;
  if (response.status === 404) return failure("MARKET_NOT_FOUND", "Coinbase active Spot USD market was not found.", false);
  if (response.status === 429) return failure("RATE_LIMITED", "Coinbase rate limit was reached.", true, parseRetryAfterMs(response));
  if (response.status === 408) return failure("REQUEST_TIMEOUT", "Coinbase request timed out.", true);
  if (response.status >= 500 && response.status <= 599) return failure("PROVIDER_UNAVAILABLE", "Coinbase is temporarily unavailable.", true, parseRetryAfterMs(response));
  return failure("INVALID_PROVIDER_RESPONSE", "Coinbase returned an unexpected HTTP response.", false);
}

export function normalizeCoinbaseTransportError(value: unknown): TokenPriceError | null {
  return normalizeProviderTransportError("coinbase", "Coinbase", value);
}

function failure(code: TokenPriceError["code"], message: string, retryable: boolean, retryAfterMs?: number): TokenPriceError {
  return new TokenPriceError({ code, message, retryable, provider: "coinbase", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}
