import type { HttpTransport } from "./HttpTransport";
import { AxiosHttpTransport } from "./AxiosHttpTransport";
import { FetchHttpTransport } from "./FetchHttpTransport";

/**
 * Returns true when running in a Node.js runtime without a browser window.
 */
export function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node) && typeof window === "undefined";
}

/**
 * Selects the default isomorphic HttpTransport for the current runtime:
 * AxiosHttpTransport in Node.js (supports HTTP proxies), FetchHttpTransport in browsers/Edge.
 */
export function createDefaultHttpTransport(): HttpTransport {
  if (!isNodeRuntime() && typeof fetch === "function") {
    return new FetchHttpTransport();
  }
  return new AxiosHttpTransport();
}
