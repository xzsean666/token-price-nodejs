import type { ArchiveProviderAdapter } from "./ArchiveProviderAdapter";
import type { KlinePoint } from "../domain/klineModels";
import { decompressGzip } from "../transport/decompression";
import { normalizeApprovedBaseUrl } from "../transport/HttpTransport";

export const GATE_ARCHIVE_BASE_URL = "https://download.gatedata.org";

export interface GateArchiveAdapterOptions {
  readonly baseUrl?: string | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
}

export class GateArchiveAdapter implements ArchiveProviderAdapter {
  readonly provider = "gate" as const;
  private readonly baseUrl: string;

  constructor(options: GateArchiveAdapterOptions = {}) {
    this.baseUrl = normalizeApprovedBaseUrl(
      options.baseUrl ?? GATE_ARCHIVE_BASE_URL,
      options.allowInsecureHttp ?? false,
      "Gate archive base",
    );
  }

  getMonthlyArchiveUrl(symbol: string, interval: string, year: number, month: number): string {
    const clean = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const base = clean.endsWith("USDT") && clean.length > 4 ? clean.slice(0, -4) : clean;
    const pair = `${base}_USDT`;
    const cleanInterval = interval.toLowerCase().replace(/[^a-z0-9]/g, "");
    const mm = String(month).padStart(2, "0");
    const yyyymm = `${year}${mm}`;
    return `${this.baseUrl}/spot/candlesticks_${cleanInterval}/${yyyymm}/${pair}-${yyyymm}.csv.gz`;
  }

  async parseArchive(rawData: Buffer | Uint8Array, interval: string): Promise<KlinePoint[]> {
    const decompressedBytes = await decompressGzip(rawData);
    const decompressed = new TextDecoder("utf-8").decode(decompressedBytes);

    const lines = decompressed.split("\n");
    const points: KlinePoint[] = [];

    // Gate column order: [timestampSec, volume, close, high, low, open]
    // 1h uses open (index 5), other intervals use close (index 2)
    const priceIndex = interval === "1h" ? 5 : 2;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const cols = trimmed.split(",");
      if (cols.length < 6) continue;

      const sec = Number(cols[0]);
      const priceStr = cols[priceIndex];

      if (Number.isSafeInteger(sec) && sec > 0 && typeof priceStr === "string") {
        const priceNum = Number(priceStr);
        if (Number.isFinite(priceNum) && priceNum > 0) {
          points.push({
            timestamp: sec * 1000,
            priceUsd: priceStr,
          });
        }
      }
    }

    return points;
  }
}
