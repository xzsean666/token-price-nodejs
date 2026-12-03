import { TokenPriceError } from "../../domain/errors";
import type { HttpResponse } from "../../transport/HttpTransport";
import { normalizeProviderTransportError, parseRetryAfterMs } from "../providerUtils";

export function classifyBinanceResponse(response: HttpResponse): TokenPriceError | null {
  if (response.status >= 200 && response.status < 300) return null;
  if (response.status === 429 || response.status === 418) return error("RATE_LIMITED", "Binance rate limit was reached.", true, parseRetryAfterMs(response));
  if (response.status === 408) return error("REQUEST_TIMEOUT", "Binance request timed out.", true);
  if (response.status === 400 || response.status === 404) return error("MARKET_NOT_FOUND", "Binance Spot market was not found.", false);
  if (response.status >= 500 && response.status <= 599) return error("PROVIDER_UNAVAILABLE", "Binance is temporarily unavailable.", true, parseRetryAfterMs(response));
  return error("INVALID_PROVIDER_RESPONSE", "Binance returned an unexpected HTTP response.", false);
}

export function normalizeBinanceTransportError(value: unknown): TokenPriceError | null {
  return normalizeProviderTransportError("binance", "Binance", value);
}

function error(code: TokenPriceError["code"], message: string, retryable: boolean, retryAfterMs?: number): TokenPriceError {
  return new TokenPriceError({ code, message, retryable, provider: "binance", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}
