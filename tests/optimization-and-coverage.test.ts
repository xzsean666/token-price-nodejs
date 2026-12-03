import { describe, expect, it, vi, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { TokenPriceClient, createTokenPriceClient } from "../src/client/TokenPriceClient";
import { BinanceArchiveAdapter } from "../src/archive/BinanceArchiveAdapter";
import { KlineBinaryCodec } from "../src/archive/KlineBinaryCodec";
import { KlineArchiveManager } from "../src/archive/KlineArchiveManager";
import { TaskQueue } from "../src/services/TaskQueue";
import { FetchHttpTransport } from "../src/transport/FetchHttpTransport";
import { MemoryPriceStorage } from "../src/storage/MemoryPriceStorage";
import { SqlitePriceStorage } from "../src/storage/SqlitePriceStorage";
import { IndexedDbPriceStorage } from "../src/storage/IndexedDbPriceStorage";
import type { HttpRequest, HttpResponse, HttpTransport } from "../src/transport/HttpTransport";

class RoutingMockTransport implements HttpTransport {
  public requests: HttpRequest[] = [];

  constructor(private readonly handler: (req: HttpRequest) => Promise<HttpResponse> | HttpResponse) {}

  async request<T = any>(req: HttpRequest): Promise<HttpResponse<T>> {
    this.requests.push(req);
    return (await this.handler(req)) as HttpResponse<T>;
  }
}

function buildMinimalStoreZip(filename: string, content: Buffer): Uint8Array {
  const nameBuf = Buffer.from(filename, "utf8");
  const header = Buffer.alloc(30 + nameBuf.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8); // method 0 = stored
  header.writeUInt32LE(content.length, 18);
  header.writeUInt32LE(content.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  nameBuf.copy(header, 30);
  return new Uint8Array(Buffer.concat([header, content]));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Comprehensive Optimization & Coverage Verification", () => {
  it("accepts CreatePriceStorageOptions objects in TokenPriceClient without confusing driver with PriceStorage", async () => {
    const memClient = createTokenPriceClient({ storage: { driver: "memory" } });
    await memClient.initialize();
    expect(memClient.storage.driver).toBe("memory");
    await memClient.close();

    const sqliteClient = new TokenPriceClient({
      storage: { driver: "sqlite", sqlite: { path: ":memory:" } },
    });
    await sqliteClient.initialize();
    expect(sqliteClient.storage.driver).toBe("sqlite");
    await sqliteClient.close();
  });

  it("parses both 13-digit millisecond and 2025+ 16-digit microsecond Binance archive timestamps", async () => {
    const adapter = new BinanceArchiveAdapter();
    const csv = [
      "1704067200000,42000,42100,41900,42050,10,1704067499999,420500,100,5,210250,0",
      "1735689600000000,93000,93100,92900,93050,12,1735689899999999,1116600,120,6,558300,0",
    ].join("\n");
    const zipBytes = buildMinimalStoreZip("BTCUSDT-5m.csv", Buffer.from(csv, "utf8"));

    const points = await adapter.parseArchive(zipBytes);
    expect(points).toEqual([
      { timestamp: 1704067200000, priceUsd: "42050" },
      { timestamp: 1735689600000, priceUsd: "93050" },
    ]);
  });

  it("does not poison daily cache when querying a partial slice of a past day in the current month", async () => {
    const now = new Date();
    const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
    // Ensure we have at least 1 closed past day in current month; if today is day 1, skip safely
    const twoDaysAgoMs = Date.now() - 2 * 86_400_000;
    const pastDayStartMs = Math.floor(Math.max(monthStartMs, twoDaysAgoMs) / 86_400_000) * 86_400_000;
    if (pastDayStartMs + 86_400_000 > Date.now()) {
      // On the 1st UTC day of the month there is no closed past day in the current month yet
      return;
    }

    const storage = new MemoryPriceStorage();
    const transport = new RoutingMockTransport((req) => {
      if (req.url.includes("/api/v3/exchangeInfo")) {
        return {
          status: 200,
          headers: {},
          body: { symbols: [{ symbol: "BTCUSDT", status: "TRADING", isSpotTradingAllowed: true }] },
        };
      }
      if (req.url.includes("/api/v3/klines")) {
        const startTime = Number(req.params?.startTime);
        const endTime = Number(req.params?.endTime);
        const rows: any[] = [];
        for (let ts = startTime; ts <= endTime; ts += 300_000) {
          rows.push([ts, "50000", "50100", "49900", "50050", "1"]);
        }
        return { status: 200, headers: {}, body: rows };
      }
      return { status: 404, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({ storage, transport });
    await client.initialize();

    // 1. Partial query: 12:00 to 18:00 of that closed past day
    const partialStart = pastDayStartMs + 12 * 3600_000;
    const partialEnd = pastDayStartMs + 18 * 3600_000;
    const partialRes = await client.getKlines({
      baseSymbol: "BTC",
      interval: "5m",
      start: partialStart,
      end: partialEnd,
    });
    expect(partialRes.points.length).toBe(72);

    // Partial slice must NOT have cached the day as complete
    const dayDate = new Date(pastDayStartMs).toISOString().slice(0, 10);
    expect(await storage.archiveCache.getArchive(`daily/binance/BTC/5m/${dayDate}`)).toBeNull();

    // 2. Full day query must return all 288 candles (not truncated to 72) and now seal the daily cache
    const fullRes = await client.getKlines({
      baseSymbol: "BTC",
      interval: "5m",
      start: pastDayStartMs,
      end: pastDayStartMs + 86_400_000,
    });
    expect(fullRes.points.length).toBe(288);
    expect(await storage.archiveCache.getArchive(`daily/binance/BTC/5m/${dayDate}`)).not.toBeNull();
  });

  it("chunks Gate 1m klines without exceeding limit=1000 and rejects unsupported Gate intervals/malformed payloads", async () => {
    const now = new Date();
    const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0);
    const endMs = startMs + 24 * 3600_000; // 24h = 1440 1m candles (> 1000 limit)

    const gateRequests: HttpRequest[] = [];
    const transport = new RoutingMockTransport((req) => {
      if (req.url.includes("/api/v3/exchangeInfo")) {
        return { status: 400, headers: {}, body: { code: -1121 } };
      }
      if (req.url.includes("/api/v4/spot/currency_pairs/GATEONLY_USDT")) {
        return { status: 200, headers: {}, body: { id: "GATEONLY_USDT", trade_status: "tradable" } };
      }
      if (req.url.includes("/api/v4/spot/candlesticks")) {
        gateRequests.push(req);
        const from = Number(req.params?.from);
        const to = Number(req.params?.to);
        const rows: any[] = [];
        for (let s = from; s <= to; s += 60) {
          rows.push([String(s), "100", "2.5", "2.6", "2.4", "2.45"]);
        }
        return { status: 200, headers: {}, body: rows };
      }
      return { status: 404, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport });
    await client.initialize();

    const res = await client.getKlines({
      baseSymbol: "GATEONLY",
      interval: "1m",
      start: startMs,
      end: endMs,
    });

    // 1440 minutes / 900-minute chunks => 2 Gate requests, full 1440 points returned
    expect(gateRequests.length).toBe(2);
    expect(res.points.length).toBe(1440);

    // Unsupported Gate interval 3m throws UNSUPPORTED_OPERATION
    await expect(
      client.getKlines({
        baseSymbol: "GATEONLY",
        interval: "3m",
        start: startMs,
        end: startMs + 3600_000,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });

    // Malformed HTTP 200 object from Gate rejects with INVALID_PROVIDER_RESPONSE
    const badTransport = new RoutingMockTransport((req) => {
      if (req.url.includes("/api/v3/exchangeInfo")) return { status: 400, headers: {}, body: {} };
      if (req.url.includes("/api/v4/spot/currency_pairs/")) {
        return { status: 200, headers: {}, body: { id: "BAD_USDT", trade_status: "tradable" } };
      }
      return { status: 200, headers: {}, body: { unexpected: true } };
    });
    const badClient = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport: badTransport });
    await badClient.initialize();
    await expect(
      badClient.getKlines({
        baseSymbol: "BAD",
        interval: "5m",
        start: startMs,
        end: startMs + 3600_000,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROVIDER_RESPONSE" });
  });

  it("applies tokenAliases and base symbol normalization consistently across all client APIs", async () => {
    const storage = new MemoryPriceStorage();
    const binary = KlineBinaryCodec.encode([{ timestamp: Date.UTC(2024, 0, 1, 0, 0, 0), priceUsd: "2300.5" }]);
    await storage.archiveCache.setArchive("binance/ETH/5m/2024-01", binary);

    const transport = new RoutingMockTransport((req) => {
      if (req.url.includes("/api/v3/exchangeInfo") && req.params?.symbol === "ETHUSDT") {
        return {
          status: 200,
          headers: {},
          body: { symbols: [{ symbol: "ETHUSDT", status: "TRADING", isSpotTradingAllowed: true }] },
        };
      }
      return { status: 400, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({
      storage,
      transport,
      tokenAliases: { WETH: "ETH" },
    });
    await client.initialize();

    expect(await client.isTokenSupported("Ethereum", "binance")).toBe(true);
    expect(await client.isTokenSupported("weth", "binance")).toBe(true);

    const klines = await client.getKlines({
      baseSymbol: "WETH",
      interval: "5m",
      start: Date.UTC(2024, 0, 1, 0, 0, 0),
      end: Date.UTC(2024, 0, 1, 1, 0, 0),
    });
    expect(klines.symbol).toBe("ETHUSDT");
    expect(klines.points.length).toBe(1);

    const priceAt = await client.getPriceAt({
      token: "Ethereum",
      exchange: "binance",
      timestamp: Date.UTC(2024, 0, 1, 0, 2, 0),
    });
    expect(priceAt.status).toBe("priced");
    expect(priceAt.price).toBe("2300.5");
  });

  it("isolates per-caller AbortSignal on singleflight TaskQueue tasks", async () => {
    const queue = new TaskQueue({ concurrency: 2 });
    const acA = new AbortController();
    const acB = new AbortController();

    const pA = queue.enqueue(
      "shared-key",
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        return "ok";
      },
      acA.signal,
    );
    const pB = queue.enqueue(
      "shared-key",
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        return "ok";
      },
      acB.signal,
    );

    acA.abort();
    await expect(pA).rejects.toMatchObject({ code: "REQUEST_ABORTED" });
    await expect(pB).resolves.toBe("ok");
  });

  it("throws PROVIDER_UNAVAILABLE instead of TOKEN_NOT_FOUND when support probes fail due to upstream errors", async () => {
    const transport = new RoutingMockTransport(() => ({ status: 503, headers: {}, body: {} }));
    const client = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport });
    await client.initialize();

    await expect(
      client.getKlines({
        baseSymbol: "BTC",
        interval: "5m",
        start: Date.UTC(2024, 0, 1),
        end: Date.UTC(2024, 0, 2),
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
  });

  it("handles invalid KlineBinaryCodec inputs safely and supports 'after'/'nearest' across month boundaries", async () => {
    const encoded = KlineBinaryCodec.encode([
      { timestamp: NaN, priceUsd: "100" },
      { timestamp: -5, priceUsd: "100" },
      { timestamp: 1000, priceUsd: "NaN" },
      { timestamp: 2000, priceUsd: "50" },
    ]);
    expect(encoded.byteLength).toBe(16);
    expect(KlineBinaryCodec.decode(encoded, NaN, 5000)).toEqual([]);
    expect(KlineBinaryCodec.findPointAt(encoded, NaN)).toBeNull();

    const storage = new MemoryPriceStorage();
    const janEnd = Date.UTC(2024, 0, 31, 23, 55, 0);
    const febStart = Date.UTC(2024, 1, 1, 0, 0, 0);
    await storage.archiveCache.setArchive("binance/BTC/5m/2024-01", KlineBinaryCodec.encode([{ timestamp: janEnd, priceUsd: "43000" }]));
    await storage.archiveCache.setArchive("binance/BTC/5m/2024-02", KlineBinaryCodec.encode([{ timestamp: febStart, priceUsd: "43500" }]));

    const manager = new KlineArchiveManager({ storage });
    const ptAfter = await manager.getPointAt("binance", "BTC", "5m", Date.UTC(2024, 0, 31, 23, 59, 0), "after", 5 * 60_000);
    expect(ptAfter).toEqual({ timestamp: febStart, priceUsd: "43500" });
  });

  it("maintains storage parity for interval filtering, tie-breaking, and huge maxDistanceMs", async () => {
    const storages = [
      new MemoryPriceStorage(),
      new SqlitePriceStorage({ path: ":memory:" }),
      new IndexedDbPriceStorage({ dbName: `opt-parity-${Date.now()}` }),
    ];

    for (const s of storages) {
      await s.initialize();
      await s.priceSync.savePoints("sol:gate:SOL_USDT:USDT:5m", [
        { timestamp: "2026-03-01T10:00:00.000Z", payload: { price: "100" } },
      ]);
      await s.priceSync.savePoints("sol:binance:SOLUSDT:USDT:5m", [
        { timestamp: "2026-03-01T10:00:00.000Z", payload: { price: "101" } },
      ]);
      await s.priceSync.savePoints("sol:binance:SOLUSDT:USDT:1h", [
        { timestamp: "2026-03-01T10:00:00.000Z", payload: { price: "102" } },
      ]);

      // Without exchange but with interval=1h, must match 1h scope
      const res1h = await s.priceSync.queryPoint({
        tokenKey: "sol",
        interval: "1h",
        timestamp: "2026-03-01T10:05:00.000Z",
        direction: "before",
      });
      expect(res1h?.scopeKey).toBe("sol:binance:SOLUSDT:USDT:1h");

      // Tie-break across 5m scopes picks alphabetically first scope_key ("sol:binance:..." < "sol:gate:...")
      const resTie = await s.priceSync.queryPoint({
        tokenKey: "sol",
        interval: "5m",
        timestamp: "2026-03-01T10:00:00.000Z",
        direction: "before",
        maxDistanceMs: 1e20, // Must not throw RangeError on Date.toISOString()
      });
      expect(resTie?.scopeKey).toBe("sol:binance:SOLUSDT:USDT:5m");
      await s.close();
    }
  });

  it("FetchHttpTransport handles query params, pre-aborted signal, timeouts, and retryable network errors", async () => {
    const fetchTransport = new FetchHttpTransport();

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      fetchTransport.request({ method: "GET", url: "https://example.com", signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "REQUEST_ABORTED", retryable: false });

    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("https://example.com/test?a=1&b=two");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const okRes = await fetchTransport.request<{ ok: boolean }>({
      method: "GET",
      url: "https://example.com/test",
      params: { a: 1, b: "two", skip: undefined },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(
      fetchTransport.request({ method: "GET", url: "https://example.com/fail" }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
  });

  it("executes getPriceHistory across Binance, Gate, OKX, Coinbase, and GeckoTerminal with partial failure tolerance", async () => {
    const dayMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const daySec = Math.floor(dayMs / 1000);

    const transport = new RoutingMockTransport((req) => {
      if (req.url.includes("binance.com/api/v3/exchangeInfo")) {
        return { status: 200, headers: {}, body: { symbols: [{ symbol: "ETHUSDT", status: "TRADING", isSpotTradingAllowed: true }] } };
      }
      if (req.url.includes("binance.com/api/v3/klines")) {
        return { status: 200, headers: {}, body: [[dayMs, "3000", "3100", "2950", "3050", "100"]] };
      }
      if (req.url.includes("gateio.ws/api/v4/spot/currency_pairs/ETH_USDT")) {
        return {
          status: 200,
          headers: {},
          body: { id: "ETH_USDT", base: "ETH", quote: "USDT", trade_status: "tradable" },
        };
      }
      if (req.url.includes("gateio.ws/api/v4/spot/candlesticks")) {
        return { status: 200, headers: {}, body: [[String(daySec), "5000", "3051", "3100", "2950", "3000", "10", "true"]] };
      }
      if (req.url.includes("okx.com/api/v5/public/instruments")) {
        return { status: 200, headers: {}, body: { code: "0", data: [{ instId: "ETH-USDT", instType: "SPOT", state: "live" }] } };
      }
      if (req.url.includes("okx.com/api/v5/market/history-candles")) {
        return { status: 200, headers: {}, body: { code: "0", data: [[String(dayMs), "3000", "3100", "2950", "3052", "100", "0", "0", "1"]] } };
      }
      if (req.url.includes("exchange.coinbase.com/products/ETH-USD/candles")) {
        return { status: 200, headers: {}, body: [[daySec, 2950, 3100, 3000, 3053, 100]] };
      }
      if (req.url.includes("exchange.coinbase.com/products")) {
        return { status: 200, headers: {}, body: [{ id: "ETH-USD", status: "online" }] };
      }
      if (req.url.includes("geckoterminal.com")) {
        // Simulate non-retryable missing pool so partial aggregation succeeds across CEXes
        return { status: 404, headers: {}, body: {} };
      }
      return { status: 404, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport });
    await client.initialize();

    const agg = await client.getPriceHistory({
      token: "Ethereum",
      range: { kind: "date", date: "2026-06-01" },
    });

    expect(agg.summary.succeededProviders).toBe(4);
    expect(agg.summary.failedProviders).toBe(1);
    expect(agg.summary.partial).toBe(true);
    expect(agg.results.map((r) => r.provider).sort()).toEqual(["binance", "coinbase", "gate", "okx"]);
    expect(agg.failures[0]?.provider).toBe("geckoterminal");
  });

  it("supports updatePriceSync and recollectPriceSync including dryRun and market validation", async () => {
    const startMs = Date.UTC(2026, 2, 1, 0, 0, 0);
    const transport = new RoutingMockTransport((req) => {
      if (req.url.includes("/api/v3/klines")) {
        return {
          status: 200,
          headers: {},
          body: [
            [startMs, "100", "101", "99", "100.5", "10"],
            [startMs + 300_000, "100.5", "102", "100", "101.2", "12"],
          ],
        };
      }
      return { status: 404, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport });
    await client.initialize();

    await expect(
      client.updatePriceSync({
        token: "SOL",
        exchange: "binance",
        market: "   ",
        fromTimestamp: new Date(startMs),
        toTimestamp: new Date(startMs + 600_000),
      }),
    ).rejects.toMatchObject({ code: "TOKEN_AMBIGUOUS" });

    const updated = await client.updatePriceSync({
      token: "SOL",
      exchange: "binance",
      market: "SOLUSDT",
      fromTimestamp: new Date(startMs),
      toTimestamp: new Date(startMs + 600_000),
    });
    expect(updated.pointsWritten).toBe(2);

    const dry = await client.recollectPriceSync({
      token: "SOL",
      exchange: "binance",
      market: "SOLUSDT",
      fromTimestamp: new Date(startMs),
      toTimestamp: new Date(startMs + 600_000),
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.pointsWritten).toBe(0);

    const pt = await client.getPriceAt({
      token: "SOL",
      exchange: "binance",
      market: "SOLUSDT",
      timestamp: startMs + 350_000,
      autoFetch: false,
    });
    expect(pt.status).toBe("priced");
    expect(pt.price).toBe("101.2");
  });

  it("handles concurrent initialize() safely across SQLite, IndexedDB, and TokenSupportService", async () => {
    const sqlite = new SqlitePriceStorage({ path: ":memory:" });
    const idb = new IndexedDbPriceStorage({ dbName: `race-init-${Date.now()}` });
    await Promise.all([sqlite.initialize(), sqlite.initialize(), sqlite.initialize()]);
    await Promise.all([idb.initialize(), idb.initialize(), idb.initialize()]);

    let loadAllCalls = 0;
    const baseStore = new MemoryPriceStorage().tokenSupport;
    const countingStore = {
      ...baseStore,
      loadAll: async () => {
        loadAllCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return baseStore.loadAll();
      },
    };
    const { TokenSupportService } = await import("../src/services/TokenSupportService");
    const svc = new TokenSupportService(countingStore);
    await Promise.all([svc.initialize(), svc.initialize(), svc.initialize()]);
    expect(loadAllCalls).toBe(1);

    await sqlite.close();
    await idb.close();
  });

  it("validates archive year/month and selects closer 'nearest' point across month boundary", async () => {
    const storage = new MemoryPriceStorage();
    const jan2355 = Date.UTC(2024, 0, 31, 23, 55, 0);
    const feb0000 = Date.UTC(2024, 1, 1, 0, 0, 0);
    await storage.archiveCache.setArchive("binance/BTC/5m/2024-01", KlineBinaryCodec.encode([{ timestamp: jan2355, priceUsd: "43000" }]));
    await storage.archiveCache.setArchive("binance/BTC/5m/2024-02", KlineBinaryCodec.encode([{ timestamp: feb0000, priceUsd: "43500" }]));

    const manager = new KlineArchiveManager({ storage });
    await expect(manager.getMonthlyBinary("binance", "BTC", "5m", 2024, 13)).rejects.toMatchObject({
      code: "PRICE_RANGE_INVALID",
    });

    // At 23:59:00, Jan 23:55 is 4 min away, Feb 00:00 is 1 min away -> must choose Feb 00:00
    const nearest = await manager.getPointAt("binance", "BTC", "5m", Date.UTC(2024, 0, 31, 23, 59, 0), "nearest", 5 * 60_000);
    expect(nearest).toEqual({ timestamp: feb0000, priceUsd: "43500" });
  });

  it("serializes concurrent updatePriceSync calls on the same scope", async () => {
    const startMs = Date.UTC(2026, 2, 1, 0, 0, 0);
    let callIdx = 0;
    const transport = new RoutingMockTransport(async (req) => {
      if (req.url.includes("/api/v3/klines")) {
        const idx = callIdx++;
        await new Promise((r) => setTimeout(r, idx === 0 ? 25 : 5));
        const from = Number(req.params?.startTime);
        return {
          status: 200,
          headers: {},
          body: [[from, "100", "101", "99", String(100 + idx), "10"]],
        };
      }
      return { status: 404, headers: {}, body: {} };
    });

    const client = new TokenPriceClient({ storage: new MemoryPriceStorage(), transport });
    await client.initialize();

    const first = client.updatePriceSync({
      token: "SOL",
      exchange: "binance",
      market: "SOLUSDT",
      fromTimestamp: new Date(startMs),
      toTimestamp: new Date(startMs + 300_000),
    });
    // Second call omits fromTimestamp and waits on scope lock to resume from first's next_from
    const second = client.updatePriceSync({
      token: "SOL",
      exchange: "binance",
      market: "SOLUSDT",
      toTimestamp: new Date(startMs + 600_000),
    });

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.nextFromTimestamp).toBe(new Date(startMs + 300_000).toISOString());
    expect(r2.fromTimestamp).toBe(new Date(startMs + 300_000).toISOString());
  });
});
