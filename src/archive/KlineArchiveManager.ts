import type { KlinePoint } from "../domain/klineModels";
import { normalizeBaseTokenSymbol } from "../domain/priceOperations";
import { KlineBinaryCodec } from "./KlineBinaryCodec";
import type { ArchiveProviderAdapter } from "./ArchiveProviderAdapter";
import { BinanceArchiveAdapter } from "./BinanceArchiveAdapter";
import { GateArchiveAdapter } from "./GateArchiveAdapter";
import { TokenPriceError } from "../domain/errors";
import type { PriceStorage } from "../storage/PriceStorage";
import type { HttpTransport } from "../transport/HttpTransport";
import { createDefaultHttpTransport } from "../transport/defaultTransport";
import { MAX_DECOMPRESSED_BYTES } from "../transport/decompression";
import { TaskQueue, globalTaskQueue } from "../services/TaskQueue";

export interface KlineArchiveManagerOptions {
  /**
   * @deprecated Disk cacheDir is removed in favor of unified SQLite/Storage archiving.
   */
  readonly cacheDir?: string | undefined;
  readonly ttlMs?: number | undefined; // Default: 0 (permanent cache, never expires automatically)
  readonly storage?: PriceStorage | null | undefined;
  readonly axiosInstance?: any | undefined;
  readonly transport?: HttpTransport | undefined;
  readonly taskQueue?: TaskQueue | undefined;
  readonly binanceArchiveBaseUrl?: string | undefined;
  readonly gateArchiveBaseUrl?: string | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
  readonly maxDownloadBytes?: number | undefined;
}

export class KlineArchiveManager {
  private readonly ttlMs: number;
  private readonly storage: PriceStorage | null;
  private readonly fallbackMemoryCache = new Map<string, Uint8Array>();
  private readonly axiosClient: any;
  private readonly transport: HttpTransport | null;
  private readonly taskQueue: TaskQueue;
  private readonly maxDownloadBytes: number;
  private readonly adapters: Map<"binance" | "gate", ArchiveProviderAdapter>;

  constructor(options: KlineArchiveManagerOptions = {}) {
    this.ttlMs = options.ttlMs ?? 0; // 0 = permanent cache, never expires automatically
    this.storage = options.storage ?? null;
    this.axiosClient = options.axiosInstance ?? null;
    this.transport = options.transport ?? (this.axiosClient ? null : createDefaultHttpTransport());
    this.taskQueue = options.taskQueue ?? globalTaskQueue;
    this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_DECOMPRESSED_BYTES;
    this.adapters = new Map<"binance" | "gate", ArchiveProviderAdapter>([
      [
        "binance",
        new BinanceArchiveAdapter({
          baseUrl: options.binanceArchiveBaseUrl,
          allowInsecureHttp: options.allowInsecureHttp,
        }),
      ],
      [
        "gate",
        new GateArchiveAdapter({
          baseUrl: options.gateArchiveBaseUrl,
          allowInsecureHttp: options.allowInsecureHttp,
        }),
      ],
    ]);
  }

  /**
   * Retrieves the raw 16-byte fixed-width binary data for a completed calendar month.
   * If cached in storage (SQLite / IndexedDB), reads directly from cache.
   * Otherwise, queues the download/encode through the concurrency queue with deduplication.
   */
  async getMonthlyBinary(
    provider: "binance" | "gate",
    symbol: string,
    interval: string,
    year: number,
    month: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new TokenPriceError({
        code: "UNSUPPORTED_OPERATION",
        message: `Archive provider "${provider}" is not supported.`,
        retryable: false,
        provider,
      });
    }

    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new TokenPriceError({
        code: "PRICE_RANGE_INVALID",
        message: `Invalid archive year/month: ${year}-${month}.`,
        retryable: false,
        provider,
      });
    }

    const baseSymbol = normalizeBaseTokenSymbol(symbol);
    if (!baseSymbol) {
      throw new TokenPriceError({
        code: "TOKEN_NOT_FOUND",
        message: "Symbol is required for archive lookup.",
        retryable: false,
        provider,
      });
    }
    const mm = String(month).padStart(2, "0");
    const cacheKey = `${provider}/${baseSymbol}/${interval}/${year}-${mm}`;

    // 1. Fast path: check storage archive cache
    const cachedData = await this.readCache(cacheKey);
    if (cachedData) {
      return cachedData;
    }

    // 2. Slow path: Enqueue download and encode with in-flight deduplication and concurrency control
    return this.taskQueue.enqueue(
      `archive:${cacheKey}`,
      async () => {
        // Re-check cache after acquiring execution slot
        const recheck = await this.readCache(cacheKey);
        if (recheck) {
          return recheck;
        }

        const url = adapter.getMonthlyArchiveUrl(baseSymbol, interval, year, month);
        let rawBuffer: Uint8Array;
        try {
          if (this.transport) {
            const res = await this.transport.request<ArrayBuffer | Uint8Array>({
              method: "GET",
              url,
              responseType: "arraybuffer",
              timeoutMs: 60_000,
            });
            if (res.status !== 200 || !res.body) {
              throw new Error(`HTTP ${res.status}`);
            }
            const contentLen = Number(res.headers["content-length"]);
            if (Number.isFinite(contentLen) && contentLen > this.maxDownloadBytes) {
              throw new TokenPriceError({
                code: "INVALID_PROVIDER_RESPONSE",
                message: "Kline archive download exceeds maximum allowed size.",
                retryable: false,
                provider,
              });
            }
            rawBuffer = res.body instanceof Uint8Array ? res.body : new Uint8Array(res.body);
          } else {
            const res = await this.axiosClient.get(url, {
              responseType: "arraybuffer",
              timeout: 60_000,
              maxContentLength: this.maxDownloadBytes,
              maxBodyLength: this.maxDownloadBytes,
            });
            rawBuffer = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
          }
          if (rawBuffer.byteLength > this.maxDownloadBytes) {
            throw new TokenPriceError({
              code: "INVALID_PROVIDER_RESPONSE",
              message: "Kline archive payload exceeds maximum allowed size.",
              retryable: false,
              provider,
            });
          }
        } catch (error: any) {
          if (error instanceof TokenPriceError) throw error;
          throw new TokenPriceError({
            code: "PROVIDER_UNAVAILABLE",
            message: `Failed to download kline archive from ${provider} for ${baseSymbol} ${year}-${mm}.`,
            retryable: true,
            provider,
            cause: error,
          });
        }

        // Parse and normalize into points
        const points = await adapter.parseArchive(rawBuffer, interval);

        // Encode to compact 16-byte fixed-length binary
        const binaryData = KlineBinaryCodec.encode(points);

        // Write to storage cache (permanent by default, stored in SQLite sdk_kline_archive_cache / IndexedDB)
        await this.writeCache(cacheKey, binaryData);

        // Clean up any daily fragments for this month now that full month is sealed!
        if (this.storage?.archiveCache.deletePrefix) {
          try {
            await this.storage.archiveCache.deletePrefix(`daily/${provider}/${baseSymbol}/${interval}/${year}-${mm}`);
          } catch {
            // Ignore
          }
        }

        return binaryData;
      },
      signal,
    );
  }

  /**
   * Retrieves kline points for a completed calendar month.
   * If cached in storage, reads directly from cache without re-downloading.
   */
  async getMonthlyKlines(
    provider: "binance" | "gate",
    symbol: string,
    interval: string,
    year: number,
    month: number,
    startMs?: number,
    endMs?: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint[]> {
    const binaryData = await this.getMonthlyBinary(provider, symbol, interval, year, month, signal);
    return KlineBinaryCodec.decode(binaryData, startMs, endMs);
  }

  /**
   * Directly finds a single KlinePoint near targetMs from the monthly binary archive
   * using O(log N) binary search on the raw binary buffer.
   */
  async getPointAt(
    provider: "binance" | "gate",
    symbol: string,
    interval: string,
    targetMs: number,
    direction: "before" | "after" | "nearest" = "before",
    maxDistanceMs?: number,
    signal?: AbortSignal,
  ): Promise<KlinePoint | null> {
    const d = new Date(targetMs);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const binaryData = await this.getMonthlyBinary(provider, symbol, interval, year, month, signal);
    let point = KlineBinaryCodec.findPointAt(binaryData, targetMs, direction, maxDistanceMs);

    const effectiveMaxDist = maxDistanceMs ?? 5 * 60 * 1000;
    const sides: Array<"before" | "after"> = direction === "nearest" ? ["before", "after"] : [direction];

    for (const side of sides) {
      const boundaryMs = side === "before" ? Date.UTC(year, month - 1, 1, 0, 0, 0, 0) : Date.UTC(year, month, 1, 0, 0, 0, 0);
      const distToBoundary = side === "before" ? targetMs - boundaryMs : boundaryMs - targetMs;
      const currentDist = point ? Math.abs(point.timestamp - targetMs) : Infinity;

      if (distToBoundary < 0 || distToBoundary > effectiveMaxDist || distToBoundary >= currentDist) {
        continue;
      }
      if (side === "after" && boundaryMs > Date.now()) {
        continue;
      }

      const [adjYear, adjMonth] = offsetCalendarMonth(year, month, side === "before" ? -1 : 1);
      try {
        const adjBinary = await this.getMonthlyBinary(provider, symbol, interval, adjYear, adjMonth, signal);
        const adjPoint = KlineBinaryCodec.findPointAt(adjBinary, targetMs, side, maxDistanceMs);
        if (adjPoint && (!point || Math.abs(adjPoint.timestamp - targetMs) < Math.abs(point.timestamp - targetMs))) {
          point = adjPoint;
        }
      } catch {
        // Adjacent month archive may not be available
      }
    }

    return point;
  }

  private async readCache(cacheKey: string): Promise<Uint8Array | null> {
    if (this.storage) {
      return this.storage.archiveCache.getArchive(cacheKey, this.ttlMs);
    }
    return this.fallbackMemoryCache.get(cacheKey) ?? null;
  }

  private async writeCache(cacheKey: string, data: Uint8Array): Promise<void> {
    if (this.storage) {
      await this.storage.archiveCache.setArchive(cacheKey, data).catch(() => undefined);
    } else {
      this.fallbackMemoryCache.set(cacheKey, data);
      if (this.fallbackMemoryCache.size > 64) {
        const oldestKey = this.fallbackMemoryCache.keys().next().value;
        if (oldestKey !== undefined) this.fallbackMemoryCache.delete(oldestKey);
      }
    }
  }

  /**
   * Explicitly cleans up cache records older than TTL from storage.
   * By default does nothing unless a positive TTL is specified.
   */
  async cleanExpiredCache(explicitTtlMs?: number): Promise<void> {
    const ttl = explicitTtlMs ?? this.ttlMs;
    if (ttl <= 0) return; // Do not delete anything if TTL is not positive

    if (this.storage) {
      await this.storage.archiveCache.cleanExpired(ttl).catch(() => undefined);
    }
  }

  /**
   * Explicitly clears all cached archives in storage.
   */
  async clearCache(): Promise<void> {
    if (this.storage) {
      await this.storage.archiveCache.cleanExpired(0).catch(() => undefined);
    }
    this.fallbackMemoryCache.clear();
  }
}

function offsetCalendarMonth(year: number, month: number, delta: -1 | 1): [number, number] {
  const nextMonth = month + delta;
  if (nextMonth < 1) return [year - 1, 12];
  if (nextMonth > 12) return [year + 1, 1];
  return [year, nextMonth];
}
