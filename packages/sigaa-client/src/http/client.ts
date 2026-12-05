/**
 * Minimal per-session HTTP client with isolated cookie jar and origin-checked
 * manual redirects. Built exclusively on Node's standard `fetch`.
 */
import { NetworkError } from "../../../core/src/domain/errors.js";

export interface HttpResponse {
  readonly status: number;
  readonly url: string;
  readonly text: string;
  readonly headers: Headers;
}

export interface HttpClient {
  get(url: string, options?: { followRedirects?: boolean }): Promise<HttpResponse>;
  postForm(
    url: string,
    fields: Record<string, string>,
    options?: { followRedirects?: boolean },
  ): Promise<HttpResponse>;
}

const MAX_REDIRECTS = 10;

export class SigaaHttpClient implements HttpClient {
  private readonly cookies = new Map<string, string>();
  private readonly validateUrl: (url: string) => void;
  private readonly userAgent: string;

  constructor(options: {
    validateUrl: (url: string) => void;
    userAgent?: string;
  }) {
    this.validateUrl = options.validateUrl;
    this.userAgent = options.userAgent ?? "sigaa-tools-ts/0.0.0";
  }

  private cookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  private ingestSetCookies(headers: Headers): void {
    const raw =
      typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const line of raw) {
      const pair = line.split(";")[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) {
        this.cookies.set(name, value);
      }
    }
  }

  private async send(
    method: "GET" | "POST",
    initialUrl: string,
    body?: string,
    followRedirects = true,
  ): Promise<HttpResponse> {
    let currentUrl = initialUrl;
    let currentMethod: "GET" | "POST" = method;
    let currentBody = body;

    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      this.validateUrl(currentUrl);
      const headers = new Headers({ "User-Agent": this.userAgent });
      const cookie = this.cookieHeader();
      if (cookie) headers.set("Cookie", cookie);
      if (currentMethod === "POST") {
        headers.set("Content-Type", "application/x-www-form-urlencoded");
      }

      const res = await fetch(currentUrl, {
        method: currentMethod,
        headers,
        body: currentMethod === "POST" ? currentBody : undefined,
        redirect: "manual",
      });
      this.ingestSetCookies(res.headers);

      if (
        followRedirects &&
        res.status >= 300 &&
        res.status < 400 &&
        res.headers.has("location")
      ) {
        const location = res.headers.get("location")!;
        currentUrl = new URL(location, currentUrl).toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        continue;
      }

      const text = await res.text();
      return {
        status: res.status,
        url: currentUrl,
        text,
        headers: res.headers,
      };
    }

    throw new NetworkError(`too many redirects while requesting ${initialUrl}`);
  }

  async get(
    url: string,
    options?: { followRedirects?: boolean },
  ): Promise<HttpResponse> {
    return this.send("GET", url, undefined, options?.followRedirects ?? true);
  }

  async postForm(
    url: string,
    fields: Record<string, string>,
    options?: { followRedirects?: boolean },
  ): Promise<HttpResponse> {
    const encoded = new URLSearchParams(fields).toString();
    return this.send("POST", url, encoded, options?.followRedirects ?? true);
  }
}

export function assertOkStatus(res: HttpResponse): void {
  if (res.status < 200 || res.status >= 300) {
    throw new NetworkError(`HTTP ${res.status} from ${res.url}`, res.status);
  }
}
