import { TokenPriceError } from "../../domain/errors";
import type { HttpResponse } from "../../transport/HttpTransport";
import { normalizeProviderTransportError, parseRetryAfterMs } from "../providerUtils";

export function classifyGeckoResponse(response: HttpResponse): TokenPriceError | null {
  if (response.status >= 200 && response.status < 300) return null;
  if (response.status === 404) return error("TOKEN_NOT_FOUND", "GeckoTerminal token or pool was not found.", false);
  if (response.status === 429) return error("RATE_LIMITED", "GeckoTerminal rate limit was reached.", true, parseRetryAfterMs(response));
  if (response.status === 408) return error("REQUEST_TIMEOUT", "GeckoTerminal request timed out.", true);
  if (response.status >= 500 && response.status <= 599) return error("PROVIDER_UNAVAILABLE", "GeckoTerminal is temporarily unavailable.", true, parseRetryAfterMs(response));
  return error("INVALID_PROVIDER_RESPONSE", "GeckoTerminal returned an unexpected HTTP response.", false);
}

export function normalizeGeckoTransportError(value: unknown): TokenPriceError | null {
  return normalizeProviderTransportError("geckoterminal", "GeckoTerminal", value);
}

function error(code: TokenPriceError["code"], message: string, retryable: boolean, retryAfterMs?: number): TokenPriceError {
  return new TokenPriceError({ code, message, retryable, provider: "geckoterminal", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}
