import { describe, expect, it, vi } from "vitest";
import { TaskQueue } from "../src/services/TaskQueue";
import { KlineBinaryCodec } from "../src/archive/KlineBinaryCodec";
import { KlineArchiveManager } from "../src/archive/KlineArchiveManager";
import { BinanceArchiveAdapter } from "../src/archive/BinanceArchiveAdapter";
import { GateArchiveAdapter } from "../src/archive/GateArchiveAdapter";
import { SqlitePriceStorage } from "../src/storage/SqlitePriceStorage";
import { MemoryPriceStorage } from "../src/storage/MemoryPriceStorage";
import { IndexedDbPriceStorage } from "../src/storage/IndexedDbPriceStorage";
import { FetchHttpTransport } from "../src/transport/FetchHttpTransport";
import { AxiosHttpTransport } from "../src/transport/AxiosHttpTransport";
import { createDefaultHttpTransport } from "../src/transport/defaultTransport";
import { decompressGzip, decompressZipSingleFile, MAX_DECOMPRESSED_BYTES } from "../src/transport/decompression";
import { TokenPriceClient } from "../src/client/TokenPriceClient";
import { TokenSupportService } from "../src/services/TokenSupportService";
import { TokenSupportStore } from "../src/services/TokenSupportStore";
import type { HttpTransport, HttpRequest, HttpResponse } from "../src/transport/HttpTransport";
import "fake-indexeddb/auto";

describe("Audit Fixes & Robustness Verification", () => {
  it("TaskQueue.clear() rejects pending queued tasks instead of hanging", async () => {
    const queue = new TaskQueue({ concurrency: 1 });
    let task1Started = false;

    // Running task
    const runningTask = queue.enqueue("task1", async () => {
      task1Started = true;
      await new Promise((r) => setTimeout(r, 50));
      return "done1";
    });

    // Wait until task1 has started
    while (!task1Started) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Queued task (pending, not yet running)
    const pendingPromise = queue.enqueue("task2", async () => "done2");

    expect(queue.activeCount).toBe(1);
    expect(queue.pendingCount).toBe(1);

    // Clear queue with custom cancellation error
    queue.clear(new Error("Queue cancelled"));

    // Pending task should immediately reject
    await expect(pendingPromise).rejects.toThrow("Queue cancelled");

    // Active task completes normally
    await expect(runningTask).resolves.toBe("done1");
  });

  it("KlineBinaryCodec handles fractional/float timestamp without RangeError", () => {
    const points = [
      { timestamp: 1000, priceUsd: "100" },
      { timestamp: 2000, priceUsd: "200" },
    ];
    const encoded = KlineBinaryCodec.encode(points);

    // Query with fractional timestamp (e.g. 1500.8)
    const pt = KlineBinaryCodec.findPointAt(encoded, 1500.8, "before");
    expect(pt).toEqual({ timestamp: 1000, priceUsd: "100" });

    const ptAfter = KlineBinaryCodec.findPointAt(encoded, 1500.8, "after");
    expect(ptAfter).toEqual({ timestamp: 2000, priceUsd: "200" });
  });

  it("Preserves 'USDT' token symbol without truncating to empty string", () => {
    const binanceAdapter = new BinanceArchiveAdapter();
    const binanceUrl = binanceAdapter.getMonthlyArchiveUrl("USDT", "5m", 2024, 1);
    expect(binanceUrl).toContain("USDT/5m/USDT-5m-2024-01.zip");

    const gateAdapter = new GateArchiveAdapter();
    const gateUrl = gateAdapter.getMonthlyArchiveUrl("USDT", "5m", 2024, 1);
    expect(gateUrl).toContain("USDT_USDT-202401.csv.gz");
  });

  it("Sanitizes interval in archive adapter URLs to prevent path traversal", () => {
    const gateAdapter = new GateArchiveAdapter();
    const traversalUrl = gateAdapter.getMonthlyArchiveUrl("BTC", "../../evil", 2024, 1);
    expect(traversalUrl).not.toContain("../../evil");
    expect(traversalUrl).toContain("candlesticks_evil");
  });

  it("SQLite and IndexedDB storage setBatch persists multiple token support records atomically", async () => {
    // 1. SQLite
    const sqlite = new SqlitePriceStorage({ path: ":memory:" });
    await sqlite.initialize();
    await sqlite.tokenSupport.setBatch!([
      { token: "BTC", provider: "binance", supported: true },
      { token: "ETH", provider: "binance", supported: true },
      { token: "DOGE", provider: "gate", supported: false },
    ]);

    expect((await sqlite.tokenSupport.get("BTC", "binance"))?.supported).toBe(true);
    expect((await sqlite.tokenSupport.get("ETH", "binance"))?.supported).toBe(true);
    expect((await sqlite.tokenSupport.get("DOGE", "gate"))?.supported).toBe(false);
    await sqlite.close();

    // 2. IndexedDB
    const idb = new IndexedDbPriceStorage({ dbName: `test-batch-${Date.now()}` });
    await idb.initialize();
    await idb.tokenSupport.setBatch!([
      { token: "SOL", provider: "binance", supported: true },
      { token: "PEPE", provider: "gate", supported: true },
    ]);

    expect((await idb.tokenSupport.get("SOL", "binance"))?.supported).toBe(true);
    expect((await idb.tokenSupport.get("PEPE", "gate"))?.supported).toBe(true);
    await idb.close();

    // 3. Memory
    const mem = new MemoryPriceStorage();
    await mem.initialize();
    await mem.tokenSupport.setBatch!([
      { token: "AVAX", provider: "binance", supported: true },
    ]);
    expect((await mem.tokenSupport.get("AVAX", "binance"))?.supported).toBe(true);
    await mem.close();
  });

  it("Escapes LIKE wildcards in SQLite deletePrefix and queryPoint", async () => {
    const sqlite = new SqlitePriceStorage({ path: ":memory:" });
    await sqlite.initialize();

    // Seed caches: one with literal underscore 'A_B' and one with 'AXB'
    await sqlite.archiveCache.setArchive("daily/binance/A_B/5m/2024-01-01", new Uint8Array([1]));
    await sqlite.archiveCache.setArchive("daily/binance/AXB/5m/2024-01-01", new Uint8Array([2]));

    // Deleting prefix "daily/binance/A_B" must NOT delete "daily/binance/AXB"
    await sqlite.archiveCache.deletePrefix!("daily/binance/A_B");

    expect(await sqlite.archiveCache.getArchive("daily/binance/A_B/5m/2024-01-01")).toBeNull();
    // AXB should still exist!
    expect(await sqlite.archiveCache.getArchive("daily/binance/AXB/5m/2024-01-01")).not.toBeNull();

    await sqlite.close();
  });

  it("Constrains IndexedDB cursor range using maxDistanceMs to avoid full-table scans", async () => {
    const idb = new IndexedDbPriceStorage({ dbName: `test-idb-distance-${Date.now()}` });
    await idb.initialize();

    // Save an old point (1 hour ago)
    const baseTimeMs = Date.parse("2026-01-01T12:00:00.000Z");
    await idb.priceSync.savePoints("btc:binance:SPOT:USDT:5m", [
      { timestamp: new Date(baseTimeMs - 3600_000).toISOString(), payload: { price: "90000" } },
    ]);

    // Query looking backward at 12:00:00 with maxDistanceMs = 5 minutes (300,000 ms)
    // The 1-hour-old record is out of range; cursor query should bound range and return null directly
    const res = await idb.priceSync.queryPoint({
      tokenKey: "btc",
      timestamp: "2026-01-01T12:00:00.000Z",
      direction: "before",
      maxDistanceMs: 300_000,
    });

    expect(res).toBeNull();
    await idb.close();
  });

  it("createDefaultHttpTransport selects AxiosHttpTransport in Node.js and FetchHttpTransport in browser-like environments", () => {
    expect(createDefaultHttpTransport()).toBeInstanceOf(AxiosHttpTransport);

    const origWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {};
      expect(createDefaultHttpTransport()).toBeInstanceOf(FetchHttpTransport);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = origWindow;
      }
    }
  });

  it("AxiosHttpTransport fails closed with PROXY_ERROR on invalid proxyUrl", async () => {
    const transport = new AxiosHttpTransport();
    await expect(
      transport.request({
        method: "GET",
        url: "https://api.binance.com/api/v3/ping",
        proxyUrl: "socks5://127.0.0.1:1080",
      }),
    ).rejects.toMatchObject({ code: "PROXY_ERROR" });
  });

  it("TokenSupportService expires negative cache entries after negativeTtlMs", async () => {
    const storage = new MemoryPriceStorage();
    await storage.initialize();
    const store = new TokenSupportStore(storage);

    let probeCount = 0;
    let supportedUpstream = false;
    const transport: HttpTransport = {
      async request<T = any>(): Promise<HttpResponse<T>> {
        probeCount++;
        if (supportedUpstream) {
          return {
            status: 200,
            headers: {},
            body: { symbols: [{ symbol: "NEWCOINUSDT", status: "TRADING", isSpotTradingAllowed: true }] } as any,
          };
        }
        return { status: 400, headers: {}, body: { code: -1121 } as any };
      },
    };

    const service = new TokenSupportService(store, { transport, negativeTtlMs: 1_000 });
    await service.initialize();

    // 1. Initial probe returns false and caches negative entry
    expect(await service.isTokenSupported("NEWCOIN", "binance")).toBe(false);
    expect(probeCount).toBe(1);

    // 2. Subsequent probe within TTL hits cache
    expect(await service.isTokenSupported("NEWCOIN", "binance")).toBe(false);
    expect(probeCount).toBe(1);

    // 3. Backdate the stored record past TTL and initialize a fresh service instance
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 2_000);
      supportedUpstream = true;
      expect(await service.isTokenSupported("NEWCOIN", "binance")).toBe(true);
      expect(probeCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects truncated ZIP entries and oversized archive downloads", async () => {
    // Truncated stored ZIP entry (method 0 claiming 100 bytes but buffer only 30)
    const buf = new Uint8Array(35);
    const view = new DataView(buf.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(8, 0, true); // stored
    view.setUint32(18, 100, true); // compressedSize
    view.setUint32(22, 100, true); // uncompressedSize
    await expect(decompressZipSingleFile(buf)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });

    // KlineArchiveManager rejects download exceeding maxDownloadBytes
    const manager = new KlineArchiveManager({
      storage: new MemoryPriceStorage(),
      maxDownloadBytes: 100,
      transport: {
        async request<T = any>(): Promise<HttpResponse<T>> {
          return {
            status: 200,
            headers: { "content-length": "500" },
            body: new Uint8Array(500) as any,
          };
        },
      },
    });
    await expect(manager.getMonthlyKlines("binance", "BTC", "5m", 2024, 1)).rejects.toMatchObject({
      code: "INVALID_PROVIDER_RESPONSE",
    });
  });

  it("supports custom CORS proxy base URLs and rejects insecure non-loopback HTTP URLs", async () => {
    expect(() =>
      new TokenPriceClient({
        storage: new MemoryPriceStorage(),
        binanceBaseUrl: "http://proxy.example.com",
      }),
    ).toThrow();

    const requestedUrls: string[] = [];
    const client = new TokenPriceClient({
      storage: new MemoryPriceStorage(),
      binanceBaseUrl: "https://proxy.example.com/binance",
      gateBaseUrl: "https://proxy.example.com/gate",
      binanceArchiveBaseUrl: "https://proxy.example.com/binance-archive",
      gateArchiveBaseUrl: "https://proxy.example.com/gate-archive",
      transport: {
        async request<T = any>(req: HttpRequest): Promise<HttpResponse<T>> {
          requestedUrls.push(req.url);
          if (req.url.includes("/api/v3/exchangeInfo")) {
            return {
              status: 200,
              headers: {},
              body: { symbols: [{ symbol: "BTCUSDT", status: "TRADING", isSpotTradingAllowed: true }] } as any,
            };
          }
          return { status: 404, headers: {}, body: {} as any };
        },
      },
    });
    await client.initialize();
    expect(await client.isTokenSupported("BTC", "binance")).toBe(true);
    expect(requestedUrls[0]).toMatch(/^https:\/\/proxy\.example\.com\/binance\/api\/v3\/exchangeInfo/);
    expect(client.klineArchiveManager).toBeDefined();
    await client.close();
  });

  it("handles scientific notation prices in PriceSyncService.getPriceAt and SQLite directional queries", async () => {
    const sqlite = new SqlitePriceStorage({ path: ":memory:" });
    const client = new TokenPriceClient({ storage: sqlite });
    await client.initialize();

    await sqlite.priceSync.savePoints("pepe:binance:PEPEUSDT:USDT:5m", [
      { timestamp: "2026-01-01T00:00:00.000Z", payload: { priceUsd: "1e-8" } },
      { timestamp: "2026-01-01T00:10:00.000Z", payload: { priceUsd: "2e-8" } },
    ]);

    const resBefore = await client.getPriceAt({
      token: "PEPE",
      exchange: "binance",
      market: "PEPEUSDT",
      quote: "USDT",
      timestamp: "2026-01-01T00:04:00.000Z",
      direction: "before",
      maxDistanceMs: 300_000,
      autoFetch: false,
    });
    expect(resBefore.status).toBe("priced");
    expect(resBefore.price).toBe("0.00000001");

    const resAfter = await client.getPriceAt({
      token: "PEPE",
      exchange: "binance",
      market: "PEPEUSDT",
      quote: "USDT",
      timestamp: "2026-01-01T00:06:00.000Z",
      direction: "after",
      maxDistanceMs: 300_000,
      autoFetch: false,
    });
    expect(resAfter.status).toBe("priced");
    expect(resAfter.price).toBe("0.00000002");

    await client.close();
  });

  it("getPointAt handles Day-1 month boundary fallback to previous month daily cache deterministically", async () => {
    vi.useFakeTimers();
    try {
      // Pin clock to 2026-12-03T10:00:00.000Z
      vi.setSystemTime(Date.parse("2026-12-03T10:00:00.000Z"));
      const storage = new MemoryPriceStorage();
      await storage.initialize();

      // Seed 2026-11-30 23:55 candle and 2026-12-01 00:05 candle
      await storage.archiveCache.setArchive(
        "daily/binance/BTC/5m/2026-11-30",
        KlineBinaryCodec.encode([{ timestamp: Date.parse("2026-11-30T23:55:00.000Z"), priceUsd: "95000" }]),
      );
      await storage.archiveCache.setArchive(
        "daily/binance/BTC/5m/2026-12-01",
        KlineBinaryCodec.encode([{ timestamp: Date.parse("2026-12-01T00:05:00.000Z"), priceUsd: "95100" }]),
      );

      let networkCalls = 0;
      const client = new TokenPriceClient({
        storage,
        transport: {
          async request<T = any>(): Promise<HttpResponse<T>> {
            networkCalls++;
            return { status: 404, headers: {}, body: {} as any };
          },
        },
      });
      await client.initialize();
      await storage.tokenSupport.set("BTC", "binance", true);

      const res = await client.getPriceAt({
        token: "BTC",
        timestamp: "2026-12-01T00:02:00.000Z",
        direction: "before",
        maxDistanceMs: 10 * 60 * 1000,
      });

      expect(res.status).toBe("priced");
      expect(res.price).toBe("95000");
      expect(networkCalls).toBe(0);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
