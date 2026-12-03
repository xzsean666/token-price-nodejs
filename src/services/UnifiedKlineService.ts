import type { KlinePoint, KlineResult, NormalizedKlineRequest } from "../domain/klineModels";
import type { TokenSupportService } from "./TokenSupportService";
import type { KlineArchiveManager } from "../archive/KlineArchiveManager";
import { KlineBinaryCodec } from "../archive/KlineBinaryCodec";
import type { BinanceAdapter } from "../providers/binance/BinanceAdapter";
import type { GateAdapter } from "../providers/gate/GateAdapter";
import { classifyGateResponse } from "../providers/gate/gateErrors";
import { TokenPriceError } from "../domain/errors";
import { normalizeBaseTokenSymbol } from "../domain/priceOperations";
import { fetchBinanceFiveMinuteKlines } from "../providers/binance/binanceFiveMinute";
import { normalizeApprovedBaseUrl, type HttpTransport } from "../transport/HttpTransport";
import { createDefaultHttpTransport } from "../transport/defaultTransport";
import type { PriceStorage } from "../storage/PriceStorage";
import { TaskQueue, globalTaskQueue } from "./TaskQueue";

const ONE_DAY_MS = 24 * 3600 * 1000;
const THIRTY_DAYS_MS = 30 * ONE_DAY_MS;

export interface UnifiedKlineServiceOptions {
  readonly transport?: HttpTransport | undefined;
  readonly gateBaseUrl?: string | undefined;
  readonly binanceBaseUrl?: string | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
  readonly taskQueue?: TaskQueue | undefined;
  readonly storage?: PriceStorage | undefined;
  readonly tokenAliases?: Readonly<Record<string, string>> | undefined;
}

export class UnifiedKlineService {
  private readonly transport: HttpTransport;
  private readonly gateBaseUrl: string;
  private readonly binanceBaseUrl: string;
  private readonly hasCustomBinanceBaseUrl: boolean;
  private readonly taskQueue: TaskQueue;
  private readonly storage: PriceStorage | null;
  private readonly tokenAliases: Readonly<Record<string, string>>;
  private readonly recentBinaryCache = new Map<string, { binary: Uint8Array; expiresAt: number }>();

  constructor(
    private readonly tokenSupport: TokenSupportService,
    private readonly archiveManager: KlineArchiveManager,
    private readonly binanceAdapter: BinanceAdapter | null = null,
    _gateAdapter: GateAdapter | null = null,
    options: UnifiedKlineServiceOptions = {},
  ) {
    this.transport = options.transport ?? createDefaultHttpTransport();
    const allowInsecure = options.allowInsecureHttp ?? false;
    this.hasCustomBinanceBaseUrl = options.binanceBaseUrl !== undefined;
    this.gateBaseUrl = normalizeApprovedBaseUrl(
      options.gateBaseUrl ?? "https://api.gateio.ws",
      allowInsecure,
      "Gate",
    );
    this.binanceBaseUrl = normalizeApprovedBaseUrl(
      options.binanceBaseUrl ?? "https://api.binance.com",
      allowInsecure,
      "Binance",
    );
    this.taskQueue = options.taskQueue ?? globalTaskQueue;
    this.storage = options.storage ?? null;
    this.tokenAliases = options.tokenAliases ?? {};
  }

  /**
   * Fetches kline data prioritizing Binance first, then Gate.
   * Data older than 1 natural month is fetched via archive packages (.bin cached).
   * Data within the current natural month is fetched via REST API (reusing cached past days).
   */
  async getKlines(request: NormalizedKlineRequest): Promise<KlineResult> {
    const provider = await this.resolveProvider(request.baseSymbol, request.signal);
    const symbol = provider === "binance" ? `${request.baseSymbol.replace(/_/g, "")}USDT` : `${request.baseSymbol}_USDT`;

    const points = await this.fetchKlinesForProvider(provider, request.baseSymbol, symbol, request);

    return Object.freeze({
      provider,
      symbol,
      quoteAsset: "USDT",
      interval: request.interval,
      start: new Date(request.startMs).toISOString(),
      end: new Date(request.endMs).toISOString(),
      points: Object.freeze(points),
    });
  }

  async getKlinesPrices(request: NormalizedKlineRequest): Promise<readonly KlinePoint[]> {
    const result = await this.getKlines(request);
    return result.points;
  }

  /**
   * Directly extracts a single price point near targetMs looking back from formatted Kline data.
   * If targetMs is in a historical natural month, checks cached daily fragments (within 30 days) or queries KlineArchiveManager.
   * If in the current month (or recent archive fallback), fetches recent Klines, encodes to binary, and performs binary search.
   */
  async getPointAt(
    baseSymbol: string,
    interval: string = "5m",
    targetMs: number,
    direction: "before" | "after" | "nearest" = "before",
    maxDistanceMs?: number | undefined,
    preferredExchange?: string | null | undefined,
    signal?: AbortSignal,
  ): Promise<{ point: KlinePoint | null; provider: "binance" | "gate" }> {
    let provider: "binance" | "gate";
    const lower = preferredExchange?.toLowerCase();
    if (lower === "binance" || lower === "gate") {
      provider = lower;
    } else {
      try {
        provider = await this.resolveProvider(baseSymbol, signal);
      } catch {
        provider = "binance";
      }
    }

    const now = new Date();
    const currentMonthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
    const cleanSymbol = normalizeBaseTokenSymbol(baseSymbol, this.tokenAliases);
    if (!cleanSymbol) {
      return { point: null, provider };
    }
    const marketSymbol = provider === "binance" ? `${cleanSymbol}USDT` : `${cleanSymbol}_USDT`;
    const dayStartMs = Math.floor(targetMs / ONE_DAY_MS) * ONE_DAY_MS;
    const effectiveMaxDist = maxDistanceMs ?? 5 * 60 * 1000;

    if (targetMs < currentMonthStartMs) {
      // For recent dates within 30 days, check locally cached daily binary first to avoid unnecessary network calls
      // when the previous month's monthly archive has not yet been published.
      const isRecentFallbackWindow = targetMs >= Date.now() - THIRTY_DAYS_MS;
      if (isRecentFallbackWindow) {
        const cachedDaily = await this.readCachedDayBinary(provider, cleanSymbol, interval, dayStartMs);
        if (cachedDaily) {
          let pt = KlineBinaryCodec.findPointAt(cachedDaily, targetMs, direction, maxDistanceMs);
          pt = await this.refineWithAdjacentDay(
            pt,
            provider,
            cleanSymbol,
            marketSymbol,
            interval,
            dayStartMs,
            targetMs,
            direction,
            maxDistanceMs,
            effectiveMaxDist,
            currentMonthStartMs,
            signal,
          );
          if (pt) return { point: pt, provider };
        }
      }

      try {
        const point = await this.archiveManager.getPointAt(
          provider,
          cleanSymbol,
          interval,
          targetMs,
          direction,
          maxDistanceMs,
          signal,
        );
        if (point) {
          return { point, provider };
        }
      } catch (err) {
        if (!isRecentFallbackWindow) {
          throw err;
        }
      }

      if (!isRecentFallbackWindow) {
        return { point: null, provider };
      }
    }

    // Recent range in current natural month (or recent 30-day fallback if archive is not yet published)
    const binary = await this.getOrFetchDayBinary(provider, cleanSymbol, marketSymbol, interval, dayStartMs, signal);
    let point = KlineBinaryCodec.findPointAt(binary, targetMs, direction, maxDistanceMs);
    point = await this.refineWithAdjacentDay(
      point,
      provider,
      cleanSymbol,
      marketSymbol,
      interval,
      dayStartMs,
      targetMs,
      direction,
      maxDistanceMs,
      effectiveMaxDist,
      currentMonthStartMs,
      signal,
    );

    return { point, provider };
  }

  private async refineWithAdjacentDay(
    current: KlinePoint | null,
    provider: "binance" | "gate",
    cleanSymbol: string,
    marketSymbol: string,
    interval: string,
    dayStartMs: number,
    targetMs: number,
    direction: "before" | "after" | "nearest",
    maxDistanceMs: number | undefined,
    effectiveMaxDist: number,
    currentMonthStartMs: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint | null> {
    let best = current;
    const sides: Array<"before" | "after"> =
      direction === "nearest" ? ["before", "after"] : [direction];

    for (const side of sides) {
      const distToBoundary = side === "before" ? targetMs - dayStartMs : dayStartMs + ONE_DAY_MS - targetMs;
      const currentDist = best ? Math.abs(best.timestamp - targetMs) : Infinity;
      if (distToBoundary < 0 || distToBoundary > effectiveMaxDist || distToBoundary >= currentDist) {
        continue;
      }
      const candidate = await this.findInAdjacentDayOrArchive(
        side,
        provider,
        cleanSymbol,
        marketSymbol,
        interval,
        dayStartMs,
        targetMs,
        maxDistanceMs,
        currentMonthStartMs,
        signal,
      );
      if (candidate && (!best || Math.abs(candidate.timestamp - targetMs) < Math.abs(best.timestamp - targetMs))) {
        best = candidate;
      }
    }

    return best;
  }

  private async findInAdjacentDayOrArchive(
    side: "before" | "after",
    provider: "binance" | "gate",
    cleanSymbol: string,
    marketSymbol: string,
    interval: string,
    dayStartMs: number,
    targetMs: number,
    maxDistanceMs: number | undefined,
    currentMonthStartMs: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint | null> {
    const adjacentDayStartMs = side === "before" ? dayStartMs - ONE_DAY_MS : dayStartMs + ONE_DAY_MS;
    if (adjacentDayStartMs < 0 || adjacentDayStartMs > Date.now()) return null;

    // 1. Check local daily cache first (handles Day-1 crossing into unsealed previous month)
    const cachedDaily = await this.readCachedDayBinary(provider, cleanSymbol, interval, adjacentDayStartMs);
    if (cachedDaily) {
      const pt = KlineBinaryCodec.findPointAt(cachedDaily, targetMs, side, maxDistanceMs);
      if (pt) return pt;
    }

    // 2. If the adjacent day falls in an earlier calendar month, consult monthly archive manager
    if (adjacentDayStartMs < currentMonthStartMs) {
      try {
        const archivePt = await this.archiveManager.getPointAt(
          provider,
          cleanSymbol,
          interval,
          targetMs,
          side,
          maxDistanceMs,
          signal,
        );
        if (archivePt) return archivePt;
      } catch {
        // Monthly archive might not be published yet; fall through to REST daily fetch if recent
      }
    }

    // 3. Fall back to REST daily fetch (for current month or recent <30d unsealed previous month)
    if (adjacentDayStartMs >= Date.now() - THIRTY_DAYS_MS) {
      try {
        const binary = await this.getOrFetchDayBinary(
          provider,
          cleanSymbol,
          marketSymbol,
          interval,
          adjacentDayStartMs,
          signal,
        );
        return KlineBinaryCodec.findPointAt(binary, targetMs, side, maxDistanceMs);
      } catch {
        return null;
      }
    }

    return null;
  }

  private getDayKeys(
    provider: "binance" | "gate",
    cleanSymbol: string,
    interval: string,
    dayStartMs: number,
  ): { dailyKey: string; queueKey: string; isPastDay: boolean } {
    const isPastDay = dayStartMs + ONE_DAY_MS <= Date.now();
    const dayDate = new Date(dayStartMs).toISOString().slice(0, 10);
    return {
      dailyKey: `daily/${provider}/${cleanSymbol}/${interval}/${dayDate}`,
      queueKey: `recent:${provider}:${cleanSymbol}:${interval}:${dayStartMs}`,
      isPastDay,
    };
  }

  private setRecentMemoryCache(queueKey: string, binary: Uint8Array, isPastDay: boolean): void {
    const ttlMs = isPastDay ? 3600_000 : 60_000;
    this.recentBinaryCache.set(queueKey, {
      binary,
      expiresAt: Date.now() + ttlMs,
    });
    // Keep at most 200 day-buffers in memory (~1 MB total)
    if (this.recentBinaryCache.size > 200) {
      const firstKey = this.recentBinaryCache.keys().next().value;
      if (firstKey) this.recentBinaryCache.delete(firstKey);
    }
  }

  private async readCachedDayBinary(
    provider: "binance" | "gate",
    cleanSymbol: string,
    interval: string,
    dayStartMs: number,
  ): Promise<Uint8Array | null> {
    const { dailyKey, queueKey, isPastDay } = this.getDayKeys(provider, cleanSymbol, interval, dayStartMs);
    const cached = this.recentBinaryCache.get(queueKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.binary;
    }
    if (this.storage) {
      try {
        const stored = await this.storage.archiveCache.getArchive(dailyKey);
        if (stored) {
          this.setRecentMemoryCache(queueKey, stored, isPastDay);
          return stored;
        }
      } catch {
        // Ignore storage read errors
      }
    }
    return null;
  }

  private async getOrFetchDayBinary(
    provider: "binance" | "gate",
    cleanSymbol: string,
    marketSymbol: string,
    interval: string,
    dayStartMs: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const existing = await this.readCachedDayBinary(provider, cleanSymbol, interval, dayStartMs);
    if (existing) return existing;

    const { dailyKey, queueKey, isPastDay } = this.getDayKeys(provider, cleanSymbol, interval, dayStartMs);

    return this.taskQueue.enqueue(
      queueKey,
      async () => {
        const recheck = await this.readCachedDayBinary(provider, cleanSymbol, interval, dayStartMs);
        if (recheck) return recheck;

        const startMs = dayStartMs;
        const endMs = Math.min(Date.now(), dayStartMs + ONE_DAY_MS);

        const recentPoints =
          provider === "binance"
            ? await this.fetchRecentBinance(marketSymbol, interval as any, startMs, endMs)
            : await this.fetchRecentGate(marketSymbol, interval, startMs, endMs);

        const encoded = KlineBinaryCodec.encode(recentPoints);

        if (isPastDay && this.storage) {
          try {
            await this.storage.archiveCache.setArchive(dailyKey, encoded);
          } catch {
            // Ignore storage errors
          }
        }

        this.setRecentMemoryCache(queueKey, encoded, isPastDay);
        return encoded;
      },
      signal,
    );
  }

  /**
   * Resolves provider according to priority: Binance first, then Gate.
   */
  private async resolveProvider(baseSymbol: string, signal?: AbortSignal): Promise<"binance" | "gate"> {
    const binanceStatus = await this.tokenSupport.probeTokenSupport(baseSymbol, "binance", signal);
    if (binanceStatus === "supported") return "binance";

    const gateStatus = await this.tokenSupport.probeTokenSupport(baseSymbol, "gate", signal);
    if (gateStatus === "supported") return "gate";

    if (binanceStatus === "unknown" || gateStatus === "unknown") {
      throw new TokenPriceError({
        code: "PROVIDER_UNAVAILABLE",
        message: `Failed to verify token support for "${baseSymbol}" due to upstream provider errors.`,
        retryable: true,
      });
    }

    throw new TokenPriceError({
      code: "TOKEN_NOT_FOUND",
      message: `Token "${baseSymbol}" is not supported by Binance or Gate.`,
      retryable: false,
    });
  }

  private async fetchKlinesForProvider(
    provider: "binance" | "gate",
    baseSymbol: string,
    marketSymbol: string,
    request: NormalizedKlineRequest,
  ): Promise<KlinePoint[]> {
    if (request.signal?.aborted) {
      throw new TokenPriceError({
        code: "REQUEST_ABORTED",
        message: "Kline request was aborted.",
        retryable: false,
        provider,
      });
    }

    const now = new Date();
    const currentMonthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);

    const pointsMap = new Map<number, KlinePoint>();

    // 1. Archive portion: any range before the current natural month (fetched concurrently via TaskQueue)
    if (request.startMs < currentMonthStartMs) {
      const archiveEndMs = Math.min(request.endMs, currentMonthStartMs);
      const months = getOverlappingCalendarMonths(request.startMs, archiveEndMs);

      const monthResults = await Promise.all(
        months.map(async ([year, month]) => {
          if (request.signal?.aborted) {
            throw new TokenPriceError({
              code: "REQUEST_ABORTED",
              message: "Kline request was aborted.",
              retryable: false,
              provider,
            });
          }
          try {
            return await this.archiveManager.getMonthlyKlines(
              provider,
              baseSymbol,
              request.interval,
              year,
              month,
              request.startMs,
              archiveEndMs,
              request.signal,
            );
          } catch (err) {
            if (err instanceof TokenPriceError && err.code === "REQUEST_ABORTED") throw err;
            const thirtyDaysAgo = Date.now() - THIRTY_DAYS_MS;
            if (archiveEndMs >= thirtyDaysAgo) {
              const monthStartMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
              const nextMonthStartMs = Date.UTC(year, month, 1, 0, 0, 0, 0);
              const fallbackStart = Math.max(request.startMs, monthStartMs, thirtyDaysAgo);
              const fallbackEnd = Math.min(archiveEndMs, nextMonthStartMs);
              if (fallbackStart >= fallbackEnd) return [];
              return provider === "binance"
                ? await this.fetchRecentBinance(marketSymbol, request.interval, fallbackStart, fallbackEnd, request.signal)
                : await this.fetchRecentGate(marketSymbol, request.interval, fallbackStart, fallbackEnd, request.signal);
            }
            throw err;
          }
        }),
      );

      for (const monthPoints of monthResults) {
        for (const p of monthPoints) {
          pointsMap.set(p.timestamp, p);
        }
      }
    }

    // 2. Recent REST API portion: any range in the current natural month
    if (request.endMs > currentMonthStartMs) {
      const recentStartMs = Math.max(request.startMs, currentMonthStartMs);
      const cleanSymbol = normalizeBaseTokenSymbol(baseSymbol, this.tokenAliases);
      const nowMs = Date.now();
      let fetchFromMs = recentStartMs;

      // Reuse already-cached closed past days at the prefix of the recent range
      if (this.storage) {
        let dayCursor = Math.floor(recentStartMs / ONE_DAY_MS) * ONE_DAY_MS;
        while (dayCursor + ONE_DAY_MS <= Math.min(request.endMs, nowMs)) {
          const dayDate = new Date(dayCursor).toISOString().slice(0, 10);
          const dailyKey = `daily/${provider}/${cleanSymbol}/${request.interval}/${dayDate}`;
          try {
            const cached = await this.storage.archiveCache.getArchive(dailyKey);
            if (!cached) break;
            const decoded = KlineBinaryCodec.decode(cached, recentStartMs, request.endMs);
            for (const p of decoded) {
              pointsMap.set(p.timestamp, p);
            }
            dayCursor += ONE_DAY_MS;
            fetchFromMs = Math.max(fetchFromMs, dayCursor);
          } catch {
            break;
          }
        }
      }

      if (fetchFromMs < request.endMs) {
        const queueKey = `klines:${provider}:${marketSymbol}:${request.interval}:${fetchFromMs}:${request.endMs}`;
        const recentPoints = await this.taskQueue.enqueue(
          queueKey,
          async () => {
            return provider === "binance"
              ? await this.fetchRecentBinance(marketSymbol, request.interval, fetchFromMs, request.endMs)
              : await this.fetchRecentGate(marketSymbol, request.interval, fetchFromMs, request.endMs);
          },
          request.signal,
        );

        for (const p of recentPoints) {
          pointsMap.set(p.timestamp, p);
        }

        // Persist ONLY fully-covered completed past days into storage daily archive
        if (this.storage && recentPoints.length > 0) {
          const dayBuckets = new Map<string, KlinePoint[]>();

          for (const p of recentPoints) {
            const dStart = Math.floor(p.timestamp / ONE_DAY_MS) * ONE_DAY_MS;
            const isFullDayCovered =
              fetchFromMs <= dStart &&
              request.endMs >= dStart + ONE_DAY_MS &&
              dStart + ONE_DAY_MS <= nowMs;
            if (isFullDayCovered) {
              const dayDate = new Date(dStart).toISOString().slice(0, 10);
              const list = dayBuckets.get(dayDate);
              if (list) {
                list.push(p);
              } else {
                dayBuckets.set(dayDate, [p]);
              }
            }
          }

          await Promise.all(
            [...dayBuckets.entries()].map(([dayDate, pts]) => {
              const dailyKey = `daily/${provider}/${cleanSymbol}/${request.interval}/${dayDate}`;
              const encoded = KlineBinaryCodec.encode(pts);
              return this.storage!.archiveCache.setArchive(dailyKey, encoded).catch(() => undefined);
            }),
          );
        }
      }
    }

    // Sort ascending and filter strictly within [startMs, endMs)
    return [...pointsMap.values()]
      .filter((p) => p.timestamp >= request.startMs && p.timestamp < request.endMs)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  private async fetchRecentBinance(
    symbol: string,
    interval: import("../domain/binanceKlineModels").BinanceKlineInterval,
    startMs: number,
    endMs: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint[]> {
    const attemptContext = {
      proxy: null,
      timeoutMs: 30_000,
      nowMs: Date.now(),
      correlationId: "unified-kline-binance",
      ...(signal === undefined ? {} : { signal }),
    };

    if (this.binanceAdapter && !this.hasCustomBinanceBaseUrl && typeof this.binanceAdapter.getFiveMinuteKlines === "function") {
      const points = await this.binanceAdapter.getFiveMinuteKlines(symbol, startMs, endMs, attemptContext, interval);
      return [...points];
    }

    const points = await fetchBinanceFiveMinuteKlines(
      this.transport,
      this.binanceBaseUrl,
      symbol,
      interval,
      startMs,
      endMs,
      attemptContext,
    );
    return [...points];
  }

  private async fetchRecentGate(
    pair: string,
    interval: string,
    startMs: number,
    endMs: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint[]> {
    const GATE_SUPPORTED_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "8h", "1d"]);
    if (!GATE_SUPPORTED_INTERVALS.has(interval)) {
      throw new TokenPriceError({
        code: "UNSUPPORTED_OPERATION",
        message: `Gate does not support kline interval "${interval}".`,
        retryable: false,
        provider: "gate",
      });
    }

    const intervalMs = parseIntervalMs(interval);
    const chunkMs = 900 * intervalMs;
    const chunks: Array<{ from: number; to: number }> = [];
    for (let from = startMs; from < endMs; from += chunkMs) {
      chunks.push({ from, to: Math.min(endMs, from + chunkMs) });
    }

    const points: KlinePoint[] = [];
    const priceIndex = interval === "1h" ? 5 : 2;

    for (const chunk of chunks) {
      if (signal?.aborted) {
        throw new TokenPriceError({
          code: "REQUEST_ABORTED",
          message: "Gate kline request was aborted.",
          retryable: false,
          provider: "gate",
        });
      }
      const fromSec = Math.floor(chunk.from / 1000);
      const toSec = Math.floor(Math.max(chunk.from, chunk.to - 1) / 1000);
      const res = await this.transport.request({
        method: "GET",
        url: `${this.gateBaseUrl}/api/v4/spot/candlesticks`,
        params: {
          currency_pair: pair,
          interval,
          from: fromSec,
          to: toSec,
          limit: 1000,
        },
        timeoutMs: 30_000,
        ...(signal === undefined ? {} : { signal }),
      });

      if (res.status >= 200 && res.status < 300) {
        if (!Array.isArray(res.body)) {
          throw new TokenPriceError({
            code: "INVALID_PROVIDER_RESPONSE",
            message: "Gate returned malformed candlestick payload.",
            retryable: false,
            provider: "gate",
          });
        }
        for (const row of res.body) {
          if (Array.isArray(row) && row.length >= 6) {
            const ts = Number(row[0]) * 1000;
            const price = String(row[priceIndex]);
            if (Number.isFinite(ts) && Number(price) > 0) {
              points.push({ timestamp: ts, priceUsd: price });
            }
          }
        }
      } else {
        const failure = classifyGateResponse(res);
        if (failure !== null) throw failure;
      }
    }

    return points;
  }
}

function parseIntervalMs(interval: string): number {
  const m = /^(\d+)([smhd])$/.exec(interval);
  if (!m) {
    throw new TokenPriceError({
      code: "PRICE_RANGE_INVALID",
      message: `Unsupported kline interval: ${interval}`,
      retryable: false,
    });
  }
  const amount = Number(m[1]);
  const unit = m[2];
  return amount * (unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
}

/**
 * Returns a list of [year, month] pairs (1-indexed month) covering the interval [startMs, endMs).
 */
export function getOverlappingCalendarMonths(startMs: number, endMs: number): Array<[number, number]> {
  const result: Array<[number, number]> = [];
  const start = new Date(startMs);
  const end = new Date(endMs - 1);

  let curYear = start.getUTCFullYear();
  let curMonth = start.getUTCMonth() + 1; // 1-indexed

  const endYear = end.getUTCFullYear();
  const endMonth = end.getUTCMonth() + 1;

  while (curYear < endYear || (curYear === endYear && curMonth <= endMonth)) {
    result.push([curYear, curMonth]);
    curMonth++;
    if (curMonth > 12) {
      curMonth = 1;
      curYear++;
    }
  }

  return result;
}
