import { normalizeApprovedBaseUrl, type HttpTransport } from "../transport/HttpTransport";
import { createDefaultHttpTransport } from "../transport/defaultTransport";
import { normalizeBaseTokenSymbol } from "../domain/priceOperations";
import type { TokenSupportProvider, TokenSupportStatusMap } from "../domain/tokenSupportModels";
import type { TokenSupportStoreInterface } from "../storage/PriceStorage";
import { raceWithAbort } from "./TaskQueue";

export const DEFAULT_NEGATIVE_SUPPORT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export type TokenSupportProbeStatus = "supported" | "unsupported" | "unknown";

export interface TokenSupportServiceOptions {
  readonly transport?: HttpTransport | undefined;
  readonly binanceBaseUrl?: string | undefined;
  readonly gateBaseUrl?: string | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
  readonly negativeTtlMs?: number | undefined;
  readonly probeTimeoutMs?: number | undefined;
  readonly tokenAliases?: Readonly<Record<string, string>> | undefined;
}

export class TokenSupportService {
  private readonly transport: HttpTransport;
  private readonly binanceBaseUrl: string;
  private readonly gateBaseUrl: string;
  private readonly negativeTtlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly tokenAliases: Readonly<Record<string, string>>;
  private readonly cache = new Map<string, Map<TokenSupportProvider, { supported: boolean; updatedAtMs: number }>>();
  private readonly inFlightProbes = new Map<string, Promise<TokenSupportProbeStatus>>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(
    private readonly store: TokenSupportStoreInterface,
    options: TokenSupportServiceOptions = {},
  ) {
    this.transport = options.transport ?? createDefaultHttpTransport();
    const allowInsecure = options.allowInsecureHttp ?? false;
    this.binanceBaseUrl = normalizeApprovedBaseUrl(
      options.binanceBaseUrl ?? "https://api.binance.com",
      allowInsecure,
      "Binance",
    );
    this.gateBaseUrl = normalizeApprovedBaseUrl(
      options.gateBaseUrl ?? "https://api.gateio.ws",
      allowInsecure,
      "Gate",
    );
    this.negativeTtlMs = options.negativeTtlMs ?? DEFAULT_NEGATIVE_SUPPORT_TTL_MS;
    this.probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? 1000);
    this.tokenAliases = options.tokenAliases ?? {};
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const records = await this.store.loadAll();
      const nowMs = Date.now();
      for (const record of records) {
        const updatedAtMs = Date.parse(record.updatedAt);
        if (record.supported || !this.isNegativeExpired(updatedAtMs, nowMs)) {
          this.setMemoryCache(record.token, record.provider, record.supported, Number.isFinite(updatedAtMs) ? updatedAtMs : nowMs);
        }
      }
      this.initialized = true;
    })();

    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  /**
   * Preloads all spot symbols from Binance and Gate into memory and storage.
   * This allows O(1) in-memory checks for thousands of tokens.
   */
  async preloadSupportedTokens(providers: readonly TokenSupportProvider[] = ["binance", "gate"]): Promise<void> {
    await this.initialize();
    const tasks: Promise<void>[] = [];

    if (providers.includes("binance")) {
      tasks.push(
        (async () => {
          try {
            const res = await this.transport.request({
              method: "GET",
              url: `${this.binanceBaseUrl}/api/v3/exchangeInfo?permissions=SPOT`,
              timeoutMs: 5000,
            });
            if (res.status === 200 && res.body && typeof res.body === "object") {
              const symbols = (
                res.body as {
                  symbols?: Array<{ symbol?: string; status?: string; isSpotTradingAllowed?: boolean }>;
                }
              ).symbols;
              if (Array.isArray(symbols)) {
                const records: Array<{ token: string; provider: TokenSupportProvider; supported: boolean }> = [];
                for (const s of symbols) {
                  if (
                    typeof s.symbol === "string" &&
                    s.symbol.endsWith("USDT") &&
                    s.status === "TRADING" &&
                    s.isSpotTradingAllowed !== false
                  ) {
                    const token = s.symbol.slice(0, -4);
                    this.setMemoryCache(token, "binance", true);
                    records.push({ token, provider: "binance", supported: true });
                  }
                }
                await this.persistBatch(records);
              }
            }
          } catch {
            // Preload is best-effort
          }
        })(),
      );
    }

    if (providers.includes("gate")) {
      tasks.push(
        (async () => {
          try {
            const res = await this.transport.request({
              method: "GET",
              url: `${this.gateBaseUrl}/api/v4/spot/currency_pairs`,
              timeoutMs: 5000,
            });
            if (res.status === 200 && Array.isArray(res.body)) {
              const records: Array<{ token: string; provider: TokenSupportProvider; supported: boolean }> = [];
              for (const p of res.body as Array<{ id?: string; trade_status?: string }>) {
                if (typeof p.id === "string" && p.id.endsWith("_USDT") && p.trade_status === "tradable") {
                  const token = p.id.slice(0, -5);
                  this.setMemoryCache(token, "gate", true);
                  records.push({ token, provider: "gate", supported: true });
                }
              }
              if (records.length > 0) {
                if (this.store.setBatch) {
                  await this.store.setBatch(records);
                } else {
                  for (const r of records) {
                    this.store.set(r.token, r.provider, r.supported);
                  }
                }
              }
            }
          } catch {
            // Preload is best-effort
          }
        })(),
      );
    }

    await Promise.all(tasks);
  }

  /**
   * Checks whether a specific provider supports the token.
   * Checks: Memory -> Storage -> Upstream (with singleflight coalescing).
   * Timeouts and uncertain responses are NOT cached to storage.
   */
  async isTokenSupported(token: string, provider: TokenSupportProvider, signal?: AbortSignal): Promise<boolean> {
    return (await this.probeTokenSupport(token, provider, signal)) === "supported";
  }

  /**
   * Probes token support and distinguishes definitive "unsupported" from transient "unknown" (timeout/5xx).
   */
  async probeTokenSupport(
    token: string,
    provider: TokenSupportProvider,
    signal?: AbortSignal,
  ): Promise<TokenSupportProbeStatus> {
    await this.initialize();
    const cleanToken = normalizeBaseTokenSymbol(token, this.tokenAliases);
    if (!cleanToken) return "unsupported";

    // 1. Check in-memory cache
    const nowMs = Date.now();
    const providerMap = this.cache.get(cleanToken);
    const cachedEntry = providerMap?.get(provider);
    if (cachedEntry !== undefined) {
      if (cachedEntry.supported || !this.isNegativeExpired(cachedEntry.updatedAtMs, nowMs)) {
        return cachedEntry.supported ? "supported" : "unsupported";
      }
      providerMap!.delete(provider);
    }

    // 2. Check storage
    const persisted = await this.store.get(cleanToken, provider);
    if (persisted !== null) {
      const updatedAtMs = Date.parse(persisted.updatedAt);
      if (persisted.supported || !this.isNegativeExpired(updatedAtMs, nowMs)) {
        this.setMemoryCache(cleanToken, provider, persisted.supported, Number.isFinite(updatedAtMs) ? updatedAtMs : nowMs);
        return persisted.supported ? "supported" : "unsupported";
      }
    }

    // 3. Probe upstream with singleflight coalescing (isolated from per-caller AbortSignal)
    const probeKey = `${cleanToken}:${provider}`;
    let probePromise = this.inFlightProbes.get(probeKey);
    if (!probePromise) {
      probePromise = (provider === "binance"
        ? this.probeBinance(cleanToken)
        : this.probeGate(cleanToken)
      ).finally(() => {
        if (this.inFlightProbes.get(probeKey) === probePromise) {
          this.inFlightProbes.delete(probeKey);
        }
      });
      this.inFlightProbes.set(probeKey, probePromise);
    }

    return raceWithAbort(probePromise, signal);
  }

  /**
   * Returns a map of provider -> support status for the given token.
   */
  async getTokenSupport(token: string, signal?: AbortSignal): Promise<TokenSupportStatusMap> {
    const [binance, gate] = await Promise.all([
      this.isTokenSupported(token, "binance", signal).catch(() => false),
      this.isTokenSupported(token, "gate", signal).catch(() => false),
    ]);
    return { binance, gate };
  }

  /**
   * Returns a list of providers that definitively support the given token.
   */
  async getSupportedProviders(token: string, signal?: AbortSignal): Promise<readonly TokenSupportProvider[]> {
    const support = await this.getTokenSupport(token, signal);
    const result: TokenSupportProvider[] = [];
    if (support.binance) result.push("binance");
    if (support.gate) result.push("gate");
    return Object.freeze(result);
  }

  private async probeBinance(token: string): Promise<TokenSupportProbeStatus> {
    try {
      const response = await this.transport.request({
        method: "GET",
        url: `${this.binanceBaseUrl}/api/v3/exchangeInfo`,
        params: { symbol: `${token}USDT` },
        timeoutMs: this.probeTimeoutMs,
      });

      if (response.status === 200 && response.body && typeof response.body === "object") {
        const symbols = (
          response.body as {
            symbols?: Array<{ symbol?: string; status?: string; isSpotTradingAllowed?: boolean }>;
          }
        ).symbols;
        const market = symbols?.find(
          (s) => s.symbol === `${token}USDT` && s.status === "TRADING" && s.isSpotTradingAllowed !== false,
        );
        const supported = market !== undefined;
        this.setMemoryCache(token, "binance", supported);
        await Promise.resolve(this.store.set(token, "binance", supported));
        return supported ? "supported" : "unsupported";
      }

      if (response.status === 400) {
        // Invalid symbol is a definitive negative answer
        this.setMemoryCache(token, "binance", false);
        await Promise.resolve(this.store.set(token, "binance", false));
        return "unsupported";
      }

      // Any other status: uncertain, DO NOT save to storage
      return "unknown";
    } catch (error: any) {
      if (error?.response?.status === 400 || error?.status === 400) {
        this.setMemoryCache(token, "binance", false);
        await Promise.resolve(this.store.set(token, "binance", false));
        return "unsupported";
      }
      return "unknown";
    }
  }

  private async probeGate(token: string): Promise<TokenSupportProbeStatus> {
    try {
      const response = await this.transport.request({
        method: "GET",
        url: `${this.gateBaseUrl}/api/v4/spot/currency_pairs/${token}_USDT`,
        timeoutMs: this.probeTimeoutMs,
      });

      if (response.status === 200 && response.body && typeof response.body === "object") {
        const pair = response.body as { id?: string; trade_status?: string };
        const supported = pair.trade_status === "tradable";
        this.setMemoryCache(token, "gate", supported);
        await Promise.resolve(this.store.set(token, "gate", supported));
        return supported ? "supported" : "unsupported";
      }

      if (response.status === 404) {
        this.setMemoryCache(token, "gate", false);
        await Promise.resolve(this.store.set(token, "gate", false));
        return "unsupported";
      }

      return "unknown";
    } catch (error: any) {
      if (error?.response?.status === 404 || error?.status === 404) {
        this.setMemoryCache(token, "gate", false);
        await Promise.resolve(this.store.set(token, "gate", false));
        return "unsupported";
      }
      return "unknown";
    }
  }

  private isNegativeExpired(updatedAtMs: number, nowMs: number): boolean {
    if (this.negativeTtlMs <= 0) return false;
    if (!Number.isFinite(updatedAtMs)) return true;
    return nowMs - updatedAtMs > this.negativeTtlMs;
  }

  private setMemoryCache(
    token: string,
    provider: TokenSupportProvider,
    supported: boolean,
    updatedAtMs: number = Date.now(),
  ): void {
    let providerMap = this.cache.get(token);
    if (providerMap === undefined) {
      providerMap = new Map();
      this.cache.set(token, providerMap);
    }
    providerMap.set(provider, { supported, updatedAtMs });
  }

  private async persistBatch(
    records: readonly { token: string; provider: TokenSupportProvider; supported: boolean }[],
  ): Promise<void> {
    if (records.length === 0) return;
    if (this.store.setBatch) {
      await this.store.setBatch(records);
    } else {
      for (const r of records) {
        await Promise.resolve(this.store.set(r.token, r.provider, r.supported));
      }
    }
  }
}
