import type { KlinePoint } from "../domain/klineModels";
import { formatDecimalPrice } from "../domain/priceOperations";

export const KLINE_RECORD_SIZE = 16; // 8 bytes timestamp_ms (UInt64LE) + 8 bytes price_usd (DoubleLE)

export class KlineBinaryCodec {
  /**
   * Serializes an array of KlinePoint items into a contiguous 16-byte fixed-length binary Uint8Array.
   */
  static encode(points: readonly KlinePoint[]): Uint8Array {
    // Filter valid finite non-negative points, sort ascending by timestamp, and deduplicate
    const valid: KlinePoint[] = [];
    for (const p of points) {
      if (!Number.isFinite(p.timestamp) || p.timestamp < 0) continue;
      const priceNum = Number(p.priceUsd);
      if (!Number.isFinite(priceNum) || priceNum < 0) continue;
      valid.push({ timestamp: Math.trunc(p.timestamp), priceUsd: p.priceUsd });
    }
    valid.sort((a, b) => a.timestamp - b.timestamp);

    const deduped: KlinePoint[] = [];
    let lastTs = -1;
    for (const p of valid) {
      if (p.timestamp !== lastTs) {
        deduped.push(p);
        lastTs = p.timestamp;
      }
    }

    const bytes = new Uint8Array(deduped.length * KLINE_RECORD_SIZE);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    for (let i = 0; i < deduped.length; i++) {
      const offset = i * KLINE_RECORD_SIZE;
      const point = deduped[i]!;
      view.setBigUint64(offset, BigInt(point.timestamp), true);
      view.setFloat64(offset + 8, Number(point.priceUsd), true);
    }
    return bytes;
  }

  /**
   * Decodes a binary buffer into KlinePoint[], optionally slicing by [startMs, endMs) using O(log N) binary search.
   */
  static decode(data: Uint8Array | ArrayBuffer, startMs?: number, endMs?: number): KlinePoint[] {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const totalRecords = Math.floor(bytes.byteLength / KLINE_RECORD_SIZE);
    if (totalRecords === 0) return [];

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    let startIndex = 0;
    let endIndex = totalRecords;

    if (startMs !== undefined) {
      if (!Number.isFinite(startMs)) return [];
      startIndex = startMs <= 0 ? 0 : this.binarySearchLower(view, totalRecords, BigInt(Math.trunc(startMs)));
    }
    if (endMs !== undefined) {
      if (!Number.isFinite(endMs)) return [];
      endIndex = endMs <= 0 ? 0 : this.binarySearchLower(view, totalRecords, BigInt(Math.trunc(endMs)));
    }

    const count = Math.max(0, endIndex - startIndex);
    const points: KlinePoint[] = new Array(count);

    for (let i = 0; i < count; i++) {
      const offset = (startIndex + i) * KLINE_RECORD_SIZE;
      const timestamp = Number(view.getBigUint64(offset, true));
      const priceNum = view.getFloat64(offset + 8, true);
      points[i] = {
        timestamp,
        priceUsd: formatDecimalPrice(priceNum),
      };
    }

    return points;
  }

  /**
   * Finds a single KlinePoint near targetMs based on direction ("before" | "after" | "nearest")
   * and optional maxDistanceMs limit using O(log N) binary search on the raw binary buffer.
   */
  static findPointAt(
    data: Uint8Array | ArrayBuffer,
    targetMs: number,
    direction: "before" | "after" | "nearest" = "before",
    maxDistanceMs?: number,
  ): KlinePoint | null {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const totalRecords = Math.floor(bytes.byteLength / KLINE_RECORD_SIZE);
    if (totalRecords === 0) return null;

    if (!Number.isFinite(targetMs)) return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const targetBig = targetMs <= 0 ? 0n : BigInt(Math.trunc(targetMs));
    const idx = this.binarySearchLower(view, totalRecords, targetBig);

    let selectedIdx = -1;

    if (direction === "before") {
      if (idx < totalRecords && view.getBigUint64(idx * KLINE_RECORD_SIZE, true) === targetBig) {
        selectedIdx = idx;
      } else if (idx - 1 >= 0) {
        selectedIdx = idx - 1;
      }
    } else if (direction === "after") {
      if (idx < totalRecords) {
        selectedIdx = idx;
      }
    } else {
      // "nearest"
      const beforeIdx =
        idx < totalRecords && view.getBigUint64(idx * KLINE_RECORD_SIZE, true) === targetBig
          ? idx
          : idx - 1 >= 0
          ? idx - 1
          : -1;
      const afterIdx = idx < totalRecords ? idx : -1;

      if (beforeIdx === -1) {
        selectedIdx = afterIdx;
      } else if (afterIdx === -1) {
        selectedIdx = beforeIdx;
      } else {
        const diffBefore = Math.abs(Number(view.getBigUint64(beforeIdx * KLINE_RECORD_SIZE, true)) - targetMs);
        const diffAfter = Math.abs(Number(view.getBigUint64(afterIdx * KLINE_RECORD_SIZE, true)) - targetMs);
        selectedIdx = diffBefore <= diffAfter ? beforeIdx : afterIdx;
      }
    }

    if (selectedIdx === -1 || selectedIdx >= totalRecords) return null;

    const offset = selectedIdx * KLINE_RECORD_SIZE;
    const timestamp = Number(view.getBigUint64(offset, true));
    const dist = Math.abs(timestamp - targetMs);

    if (maxDistanceMs !== undefined && maxDistanceMs !== null && dist > maxDistanceMs) {
      return null;
    }

    const priceNum = view.getFloat64(offset + 8, true);
    return {
      timestamp,
      priceUsd: formatDecimalPrice(priceNum),
    };
  }

  /**
   * Finds the first record whose timestamp >= targetTs (lower_bound).
   */
  private static binarySearchLower(view: DataView, totalRecords: number, targetTs: bigint): number {
    let low = 0;
    let high = totalRecords;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const midTs = view.getBigUint64(mid * KLINE_RECORD_SIZE, true);
      if (midTs < targetTs) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }
}
