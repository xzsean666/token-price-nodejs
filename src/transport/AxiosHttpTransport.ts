import axios, { type AxiosInstance, type AxiosProxyConfig, type AxiosRequestConfig } from "axios";
import { parseHttpProxyUrl, type HttpProxy, type HttpRequest, type HttpResponse, type HttpTransport } from "./HttpTransport";
import { proxyError, requestTimeout, tokenPriceError } from "../domain/errors";

function toAxiosProxy(proxy: HttpProxy): AxiosProxyConfig {
  return {
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    ...(proxy.auth ? { auth: { username: proxy.auth.username, password: proxy.auth.password } } : {}),
  };
}

export class AxiosHttpTransport implements HttpTransport {
  private readonly client: AxiosInstance;

  constructor(client?: AxiosInstance) {
    this.client = client ?? axios.create();
  }

  async request<T = unknown>(req: HttpRequest): Promise<HttpResponse<T>> {
    const config: AxiosRequestConfig = {
      method: req.method,
      url: req.url,
      timeout: req.timeoutMs ?? 30_000,
      responseType: req.responseType ?? "json",
      validateStatus: () => true, // Don't throw on 4xx/5xx so callers can handle status
    };
    if (req.params !== undefined) config.params = req.params;
    if (req.headers !== undefined) config.headers = req.headers as Record<string, string>;
    if (req.body !== undefined) config.data = req.body;
    if (req.signal !== undefined) config.signal = req.signal;

    if (req.proxy) {
      config.proxy = toAxiosProxy(req.proxy);
    } else if (req.proxyUrl) {
      try {
        config.proxy = toAxiosProxy(parseHttpProxyUrl(req.proxyUrl));
      } catch (err) {
        throw proxyError("Invalid HTTP proxy URL.", undefined, err);
      }
    } else if (req.proxy === null) {
      config.proxy = false;
    }

    try {
      const response = await this.client.request<T>(config);
      const headers: Record<string, string | undefined> = {};
      if (response.headers && typeof response.headers === "object") {
        for (const [k, v] of Object.entries(response.headers)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : typeof v === "string" ? v : String(v ?? "");
        }
      }
      return {
        status: response.status,
        headers,
        body: response.data,
      };
    } catch (error: any) {
      if (axios.isCancel(error) || req.signal?.aborted) {
        throw tokenPriceError("REQUEST_ABORTED", "HTTP request was aborted.", { cause: error });
      }
      if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT" || error.message?.includes("timeout")) {
        throw requestTimeout(`HTTP request timed out after ${req.timeoutMs ?? 30_000}ms.`);
      }
      throw tokenPriceError("PROVIDER_UNAVAILABLE", error.message || "Network request failed.", {
        retryable: true,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
