import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";

export interface SafeFetchOptions {
  allowHttp?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  allowedOriginForAuth?: string;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface SafeFetchResponse {
  url: string;
  status: number;
  headers: Headers;
  bodyText: string;
  bodyBytes: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB post-decompression
const DEFAULT_MAX_REDIRECTS = 3;

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * Strict unicast IP allowlist using ipaddr.js.
 * Unwraps IPv4-mapped IPv6, NAT64 (64:ff9b::/96), 6to4 (2002::/16), and Teredo (2001::/32).
 * Rejects loopback, 0.0.0.0, RFC1918, CGNAT, link-local/metadata, 198.18/15, multicast, reserved, ULA, ::.
 */
export function isPublicUnicastIp(rawIp: string): boolean {
  const ip = stripBrackets(rawIp.trim());
  if (!ipaddr.isValid(ip)) {
    return false;
  }

  let parsed = ipaddr.parse(ip);

  if (parsed.kind() === "ipv6") {
    const v6 = parsed as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) {
      parsed = v6.toIPv4Address();
    } else {
      const parts = v6.parts;
      // Deprecated IPv4-compatible IPv6 (::a.b.c.d — first 96 bits all zero)
      if (
        parts[0] === 0 &&
        parts[1] === 0 &&
        parts[2] === 0 &&
        parts[3] === 0 &&
        parts[4] === 0 &&
        parts[5] === 0
      ) {
        return false;
      }
      // NAT64 well-known prefix 64:ff9b::/96
      if (parts[0] === 0x0064 && parts[1] === 0xff9b && parts[2] === 0 && parts[3] === 0 && parts[4] === 0 && parts[5] === 0) {
        const embeddedV4 = new ipaddr.IPv4([
          (parts[6]! >> 8) & 0xff,
          parts[6]! & 0xff,
          (parts[7]! >> 8) & 0xff,
          parts[7]! & 0xff,
        ]);
        return embeddedV4.range() === "unicast";
      }
      // 6to4 prefix 2002::/16 embeds IPv4 in parts[1], parts[2]
      if (parts[0] === 0x2002) {
        const embeddedV4 = new ipaddr.IPv4([
          (parts[1]! >> 8) & 0xff,
          parts[1]! & 0xff,
          (parts[2]! >> 8) & 0xff,
          parts[2]! & 0xff,
        ]);
        if (embeddedV4.range() !== "unicast") {
          return false;
        }
        return false; // Disallow 6to4 tunnels outright for SSRF safety
      }
      // Teredo prefix 2001:0000::/32
      if (parts[0] === 0x2001 && parts[1] === 0x0000) {
        return false;
      }
    }
  }

  return parsed.range() === "unicast";
}

function validateUrlSchemeAndLiteral(url: URL, allowHttp: boolean): void {
  if (url.protocol === "https:") {
    // allowed
  } else if (url.protocol === "http:" && allowHttp) {
    // allowed only when explicitly opted in; IP checks still strictly enforced
  } else {
    throw new Error(`Blocked URL scheme "${url.protocol}" for ${url.toString()}`);
  }

  if (url.username || url.password) {
    throw new Error(`Blocked URL with embedded credentials: ${url.origin}`);
  }

  const host = stripBrackets(url.hostname);
  if (!host) {
    throw new Error("URL hostname is empty");
  }

  // Node's DNS lookup hook does not run for IP-literal URLs (including 2130706433 / 0x7f.1 normalized by URL parser).
  if (net.isIP(host) !== 0 || ipaddr.isValid(host)) {
    if (!isPublicUnicastIp(host)) {
      throw new Error(`Blocked non-public IP literal "${host}"`);
    }
  }
}

async function resolveAndValidateHost(
  hostname: string,
  lookupFn?: SafeFetchOptions["lookupFn"]
): Promise<Array<{ address: string; family: number }>> {
  const host = stripBrackets(hostname);
  if (net.isIP(host) !== 0 || ipaddr.isValid(host)) {
    if (!isPublicUnicastIp(host)) {
      throw new Error(`Blocked non-public IP literal "${host}"`);
    }
    return [{ address: host, family: net.isIP(host) === 6 ? 6 : 4 }];
  }

  const records = lookupFn
    ? await lookupFn(host)
    : await dns.lookup(host, { all: true, verbatim: true });

  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${host}"`);
  }

  for (const rec of records) {
    if (!isPublicUnicastIp(rec.address)) {
      throw new Error(`Blocked non-public resolved IP "${rec.address}" for host "${host}"`);
    }
  }

  return records;
}

function createPinnedDispatcher(
  pinnedAddresses: Array<{ address: string; family: number }>
): Agent {
  const primary = pinnedAddresses[0]!;
  return new Agent({
    connect: {
      // Pin the exact validated IP(s) while keeping original hostname in URL for TLS SNI/cert validation.
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === "object" && "all" in options && options.all) {
          callback(null, pinnedAddresses);
          return;
        }
        callback(null, primary.address, primary.family);
      },
    },
  });
}

async function readBodyWithCap(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  maxBytes: number
): Promise<{ text: string; bytes: number }> {
  if (!response.body) {
    return { text: "", bytes: 0 };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response body exceeded post-decompression cap of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    bytes: total,
  };
}

/**
 * SSRF-hardened HTTP fetcher used by every untrusted source (URL, RSS, GitHub).
 * - Enforces HTTPS allowlist (opt-in HTTP never relaxes IP checks).
 * - Blocks IP-literal and DNS-resolved private/loopback/metadata/non-unicast addresses.
 * - Ignores HTTP_PROXY / HTTPS_PROXY env vars (direct undici.Agent).
 * - Manually follows up to 3 redirects, refusing https->http downgrades and stripping Auth/Cookie cross-origin.
 * - Enforces a total request deadline and post-decompression byte cap.
 */
export async function safeFetch(
  initialUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResponse> {
  const allowHttp = options.allowHttp ?? false;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);

  let currentUrl = new URL(initialUrl);
  const initialOrigin = currentUrl.origin;
  const baseHeaders: Record<string, string> = {
    "user-agent": "digital-gardener/1.0 (+https://github.com/bozp-pzob/digital-gardener)",
    ...(options.headers ?? {}),
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      validateUrlSchemeAndLiteral(currentUrl, allowHttp);
      const pinnedAddresses = await resolveAndValidateHost(currentUrl.hostname, options.lookupFn);

      const reqHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(baseHeaders)) {
        const lower = k.toLowerCase();
        if (lower === "authorization" || lower === "cookie") {
          const allowedOrigin = options.allowedOriginForAuth ?? initialOrigin;
          if (currentUrl.origin !== allowedOrigin) {
            continue;
          }
        }
        reqHeaders[k] = v;
      }

      const dispatcher: Dispatcher = createPinnedDispatcher(pinnedAddresses);
      try {
        const response = await undiciFetch(currentUrl.toString(), {
          method: "GET",
          headers: reqHeaders,
          redirect: "manual",
          signal: controller.signal,
          dispatcher,
        });

        const isRedirect =
          response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          response.status === 307 ||
          response.status === 308;

        if (isRedirect) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location) {
            throw new Error(`Redirect (${response.status}) missing Location header`);
          }
          if (hop === maxRedirects) {
            throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
          }
          const nextUrl = new URL(location, currentUrl);
          if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
            throw new Error(`Blocked HTTPS to HTTP redirect downgrade to ${nextUrl.toString()}`);
          }
          currentUrl = nextUrl;
          continue;
        }

        const { text, bytes } = await readBodyWithCap(response, maxBytes);
        return {
          url: currentUrl.toString(),
          status: response.status,
          headers: response.headers,
          bodyText: text,
          bodyBytes: bytes,
        };
      } finally {
        await (dispatcher as Agent).close();
      }
    }

    throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
  } finally {
    clearTimeout(timer);
  }
}

export type SafeFetch = typeof safeFetch;
