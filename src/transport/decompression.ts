import { tokenPriceError } from "../domain/errors";

export const MAX_DECOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB maximum uncompressed size

function canFallbackToNodeZlib(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

/**
 * Decompresses Gzip data (used by Gate.io monthly archive csv.gz files).
 * Works isomorphically in Node.js 18+ and modern browsers using native DecompressionStream.
 */
export async function decompressGzip(data: Uint8Array | ArrayBuffer): Promise<Uint8Array> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (typeof DecompressionStream !== "undefined") {
    try {
      return await runDecompressionStream("gzip", bytes);
    } catch (error: any) {
      if (error?.code === "INVALID_PROVIDER_RESPONSE") throw error;
      if (!canFallbackToNodeZlib()) {
        throw tokenPriceError("PROVIDER_UNAVAILABLE", "Failed to gunzip archive.", { cause: error });
      }
      // Continue to node:zlib fallback in Node.js
    }
  }
  return decompressWithNodeZlib("gunzip", bytes);
}

/**
 * Extracts and decompresses the first file from a PKZip archive (used by Binance monthly archive .zip files).
 * Binance monthly klines zip files contain a single CSV file compressed via Deflate or stored uncompressed.
 */
export async function decompressZipSingleFile(data: Uint8Array | ArrayBuffer): Promise<Uint8Array> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Check PKZip signature: 0x04034b50 (little-endian: 0x50, 0x4b, 0x03, 0x04)
  if (bytes.length < 30 || view.getUint32(0, true) !== 0x04034b50) {
    throw tokenPriceError("PROVIDER_UNAVAILABLE", "Invalid ZIP archive header signature.");
  }

  const compressionMethod = view.getUint16(8, true);
  const compressedSize = view.getUint32(18, true);
  const uncompressedSize = view.getUint32(22, true);
  const fileNameLen = view.getUint16(26, true);
  const extraFieldLen = view.getUint16(28, true);

  if (uncompressedSize > MAX_DECOMPRESSED_BYTES) {
    throw tokenPriceError("INVALID_PROVIDER_RESPONSE", "ZIP entry uncompressed size exceeds maximum allowed limit.");
  }

  const dataOffset = 30 + fileNameLen + extraFieldLen;
  if (dataOffset > bytes.length) {
    throw tokenPriceError("PROVIDER_UNAVAILABLE", "ZIP archive corrupt: data offset beyond buffer length.");
  }

  // If compression method is 0 (stored uncompressed)
  if (compressionMethod === 0) {
    const entryLength = compressedSize > 0 ? compressedSize : uncompressedSize;
    if (entryLength > MAX_DECOMPRESSED_BYTES) {
      throw tokenPriceError("INVALID_PROVIDER_RESPONSE", "Uncompressed ZIP entry exceeds maximum allowed size.");
    }
    const end = dataOffset + entryLength;
    if (end > bytes.length) {
      throw tokenPriceError("PROVIDER_UNAVAILABLE", "ZIP archive corrupt: stored entry exceeds buffer length.");
    }
    return bytes.subarray(dataOffset, end);
  }

  // If compression method is 8 (Deflate)
  if (compressionMethod === 8) {
    let compressedData: Uint8Array;
    if (compressedSize > 0) {
      if (dataOffset + compressedSize > bytes.length) {
        throw tokenPriceError("PROVIDER_UNAVAILABLE", "ZIP archive corrupt: compressed entry exceeds buffer length.");
      }
      compressedData = bytes.subarray(dataOffset, dataOffset + compressedSize);
    } else {
      // Search backward for End of Central Directory signature: 0x06054b50
      let cdOffset = -1;
      for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
          cdOffset = view.getUint32(i + 16, true);
          break;
        }
      }

      if (cdOffset >= dataOffset && cdOffset <= bytes.length) {
        compressedData = bytes.subarray(dataOffset, cdOffset);
      } else {
        // Fallback: search backwards for central directory header 0x02014b50
        let centralIdx = -1;
        for (let i = bytes.length - 4; i >= dataOffset; i--) {
          if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) {
            centralIdx = i;
            break;
          }
        }
        compressedData = centralIdx !== -1 ? bytes.subarray(dataOffset, centralIdx) : bytes.subarray(dataOffset);
      }
    }

    if (typeof DecompressionStream !== "undefined") {
      try {
        return await runDecompressionStream("deflate-raw", compressedData);
      } catch (error: any) {
        if (error?.code === "INVALID_PROVIDER_RESPONSE") throw error;
        if (!canFallbackToNodeZlib()) {
          throw tokenPriceError("PROVIDER_UNAVAILABLE", "Failed to inflateRaw archive.", { cause: error });
        }
        // Continue to node:zlib fallback in Node.js
      }
    }

    return decompressWithNodeZlib("inflateRaw", compressedData);
  }

  throw tokenPriceError("UNSUPPORTED_OPERATION", `Unsupported ZIP compression method: ${compressionMethod}`);
}

async function runDecompressionStream(format: "gzip" | "deflate-raw", bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let writeError: unknown = null;
  const writePromise = (async () => {
    try {
      await writer.write(bytes as any);
      await writer.close();
    } catch (err) {
      writeError = err;
    }
  })();

  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalLength += value.byteLength;
      if (totalLength > MAX_DECOMPRESSED_BYTES) {
        await reader.cancel("Decompressed size limit exceeded").catch(() => undefined);
        await writer.abort("Decompressed size limit exceeded").catch(() => undefined);
        throw tokenPriceError("INVALID_PROVIDER_RESPONSE", "Decompressed archive exceeds maximum allowed size.");
      }
      chunks.push(value);
    }
  } finally {
    await writePromise;
  }

  if (writeError !== null) {
    throw writeError;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function decompressWithNodeZlib(kind: "gunzip" | "inflateRaw", bytes: Uint8Array): Promise<Uint8Array> {
  try {
    const zlibModule = "node:zlib";
    const zlib = await import(/* @vite-ignore */ zlibModule);
    const fn = kind === "gunzip" ? zlib.gunzip : zlib.inflateRaw;
    return await new Promise<Uint8Array>((resolve, reject) => {
      fn(bytes, { maxOutputLength: MAX_DECOMPRESSED_BYTES }, (err: any, result: Uint8Array) => {
        if (err) {
          if (err?.code === "ERR_BUFFER_TOO_LARGE" || err?.message?.includes("maxOutputLength")) {
            reject(tokenPriceError("INVALID_PROVIDER_RESPONSE", "Decompressed archive exceeds maximum allowed size.", { cause: err }));
          } else {
            reject(tokenPriceError("PROVIDER_UNAVAILABLE", `Failed to ${kind} archive.`, { cause: err }));
          }
        } else {
          resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        }
      });
    });
  } catch (error: any) {
    if (error?.code === "INVALID_PROVIDER_RESPONSE" || error?.code === "PROVIDER_UNAVAILABLE") throw error;
    throw tokenPriceError("UNSUPPORTED_OPERATION", "Archive decompression is not supported in this environment.", { cause: error });
  }
}
