import { tokenPriceError } from "./errors";
import { normalizeBaseTokenSymbol, parseTimestampMs } from "./priceOperations";

export const KLINE_INTERVALS = [
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1d",
] as const;

export type KlineInterval = (typeof KLINE_INTERVALS)[number];

export interface KlinePoint {
  readonly timestamp: number; // Unix milliseconds
  readonly priceUsd: string;
}

export interface KlineRequest {
  readonly baseSymbol: string;
  readonly interval: KlineInterval;
  readonly start: number | string | Date;
  readonly end: number | string | Date;
  readonly signal?: AbortSignal | undefined;
}

export interface NormalizedKlineRequest {
  readonly baseSymbol: string;
  readonly interval: KlineInterval;
  readonly startMs: number;
  readonly endMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface KlineResult {
  readonly provider: "binance" | "gate";
  readonly symbol: string;
  readonly quoteAsset: "USDT";
  readonly interval: KlineInterval;
  readonly start: string;
  readonly end: string;
  readonly points: readonly KlinePoint[];
}

export function normalizeKlineRequest(
  request: KlineRequest,
  aliases: Readonly<Record<string, string>> = {},
): NormalizedKlineRequest {
  const baseSymbol = normalizeBaseTokenSymbol(request.baseSymbol, aliases);
  if (!baseSymbol) {
    throw tokenPriceError("TOKEN_NOT_FOUND", "baseSymbol is required.");
  }

  const startMs = parseTimestampMs(request.start, "start");
  const endMs = parseTimestampMs(request.end, "end");

  if (startMs >= endMs) {
    throw tokenPriceError("PRICE_RANGE_INVALID", "start must be strictly earlier than end.");
  }

  return {
    baseSymbol,
    interval: request.interval,
    startMs,
    endMs,
    ...(request.signal ? { signal: request.signal } : {}),
  };
}
