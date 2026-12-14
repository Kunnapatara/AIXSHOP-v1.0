import dns from 'node:dns';
import net from 'node:net';
import { StorefrontFetchStatus } from '../../domain/storefront/schemaTypes';

export interface DnsAddressRecord {
  address: string;
  family: number;
}

export type CustomDnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>;

export interface StorefrontFetchOptions {
  allowedHosts: Set<string>;
  customFetch?: typeof fetch;
  customDnsLookup?: CustomDnsLookupFn;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  acceptTextPlain?: boolean;
}

export interface StorefrontFetchResult {
  ok: boolean;
  fetchStatus: StorefrontFetchStatus;
  httpStatus?: number;
  finalUrl: string;
  html?: string;
  errorMessage?: string;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB

const BLOCKED_LOCAL_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

export function normalizeAllowedStorefrontHost(rawHostOrUrl: string | null | undefined): string | null {
  if (!rawHostOrUrl || typeof rawHostOrUrl !== 'string') return null;
  const trimmed = rawHostOrUrl.trim();
  if (!trimmed) return null;

  try {
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && !trimmed.includes('://')) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.port) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || !host.includes('.') || net.isIP(host) !== 0) {
      return null;
    }
    if (
      BLOCKED_LOCAL_HOSTNAMES.has(host) ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.arpa')
    ) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

export function isBlockedIpv4Address(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map(p => Number(p));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;

  const [a, b, c] = nums;

  // 0.0.0.0/8 ("this" network)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918 private)
  if (a === 10) return true;
  // 100.64.0.0/10 (Carrier-Grade NAT RFC6598)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (Loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (Link-local & cloud instance metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918 private)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.168.0.0/16 (RFC1918 private)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved / Limited broadcast)
  if (a >= 224) return true;

  return false;
}

function expandIpv6ToWords(rawIp: string): number[] | null {
  const withoutZone = rawIp.split('%')[0].toLowerCase();
  if (!withoutZone) return null;

  // Handle trailing dotted-quad IPv4 literal inside IPv6 (e.g. ::ffff:127.0.0.1)
  const lastColon = withoutZone.lastIndexOf(':');
  let working = withoutZone;
  if (lastColon !== -1 && withoutZone.slice(lastColon + 1).includes('.')) {
    const ipv4Part = withoutZone.slice(lastColon + 1);
    const octets = ipv4Part.split('.').map(o => Number(o));
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${withoutZone.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const words = parseSide(halves[0]);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;

  const zeroFillCount = 8 - left.length - right.length;
  return [...left, ...new Array(zeroFillCount).fill(0), ...right];
}

export function isBlockedIpAddress(rawIp: string): boolean {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, '');
  const ipWithoutZone = trimmed.split('%')[0];
  const family = net.isIP(ipWithoutZone);

  if (family === 4) {
    return isBlockedIpv4Address(ipWithoutZone);
  }
  if (family === 6) {
    const words = expandIpv6ToWords(ipWithoutZone);
    if (!words) return true;

    const allZeroExceptLast = words.slice(0, 7).every(w => w === 0);
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (allZeroExceptLast && (words[7] === 0 || words[7] === 1)) {
      return true;
    }

    // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (IPv4-compatible)
    const isIpv4Mapped =
      words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0 && (words[5] === 0xffff || words[5] === 0);
    if (isIpv4Mapped) {
      const embeddedIpv4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
      return isBlockedIpv4Address(embeddedIpv4);
    }

    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      const embeddedIpv4 = `${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`;
      return isBlockedIpv4Address(embeddedIpv4);
    }

    // fc00::/7 (Unique Local Address)
    if ((words[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local)
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (Multicast)
    if ((words[0] & 0xff00) === 0xff00) return true;
    // 100::/64 (Discard-only)
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;
    // 2001:db8::/32 (Documentation)
    if (words[0] === 0x2001 && words[1] === 0x0db8) return true;

    return false;
  }

  return true;
}

async function defaultDnsLookup(hostname: string): Promise<DnsAddressRecord[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map(r => ({ address: r.address, family: r.family }));
}

async function validateTargetUrlAndDns(
  rawUrl: string,
  allowedHosts: Set<string>,
  dnsLookupFn: CustomDnsLookupFn
): Promise<{ valid: true; parsed: URL } | { valid: false; fetchStatus: StorefrontFetchStatus; reason: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, fetchStatus: 'ssrf_blocked', reason: 'Malformed target URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, fetchStatus: 'ssrf_blocked', reason: 'Storefront verification requires HTTPS URLs.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, fetchStatus: 'ssrf_blocked', reason: 'URL credentials are not permitted.' };
  }

  if (parsed.port !== '') {
    return { valid: false, fetchStatus: 'ssrf_blocked', reason: 'Non-standard ports are not permitted.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    !hostname ||
    BLOCKED_LOCAL_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa') ||
    net.isIP(hostname) !== 0
  ) {
    return { valid: false, fetchStatus: 'ssrf_blocked', reason: `Disallowed hostname "${hostname}".` };
  }

  if (!allowedHosts.has(hostname)) {
    return {
      valid: false,
      fetchStatus: 'ssrf_blocked',
      reason: `Hostname "${hostname}" is not in this workspace's verified Shopify storefront domain allowlist.`,
    };
  }

  let resolvedAddresses: DnsAddressRecord[];
  try {
    resolvedAddresses = await dnsLookupFn(hostname);
  } catch (err: any) {
    return {
      valid: false,
      fetchStatus: 'network_error',
      reason: `DNS lookup failed for "${hostname}": ${err?.message || 'unknown error'}`,
    };
  }

  if (!Array.isArray(resolvedAddresses) || resolvedAddresses.length === 0) {
    return {
      valid: false,
      fetchStatus: 'network_error',
      reason: `DNS lookup returned no IP addresses for "${hostname}".`,
    };
  }

  for (const record of resolvedAddresses) {
    if (isBlockedIpAddress(record.address)) {
      return {
        valid: false,
        fetchStatus: 'ssrf_blocked',
        reason: `Blocked private, loopback, link-local, or reserved IP address resolved for "${hostname}".`,
      };
    }
  }

  return { valid: true, parsed };
}

function isPasswordProtectionPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return lower === '/password' || lower.startsWith('/password/');
}

function detectPasswordGateHtml(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    (lower.includes('action="/password"') || lower.includes("action='/password'")) &&
    (lower.includes('name="password"') || lower.includes("name='password'") || lower.includes('id="login_form"'))
  ) || lower.includes('shopify-section-main-password');
}

function detectBotOrCaptchaHtml(html: string): boolean {
  const lower = html.toLowerCase();
  const hasProductSchema = lower.includes('application/ld+json') && lower.includes('schema.org');
  if (hasProductSchema) return false;

  return (
    lower.includes('/cdn-cgi/challenge-platform') ||
    lower.includes('cf-challenge') ||
    lower.includes('just a moment...') ||
    lower.includes('g-recaptcha') ||
    lower.includes('hcaptcha.com/1/api.js') ||
    lower.includes('please verify you are a human')
  );
}

async function readResponseBodyWithLimit(
  response: Response,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; errorMessage: string }> {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // ignore reader cancel error
            }
            return {
              ok: false,
              errorMessage: `Storefront HTML response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
            };
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    const buffer = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return { ok: true, text: buffer.toString('utf8') };
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return {
      ok: false,
      errorMessage: `Storefront HTML response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB size limit.`,
    };
  }
  return { ok: true, text };
}

export async function fetchPublicStorefrontHtml(
  initialUrl: string,
  options: StorefrontFetchOptions
): Promise<StorefrontFetchResult> {
  const fetchFn = options.customFetch || fetch;
  const dnsLookupFn = options.customDnsLookup || defaultDnsLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  let currentUrl = initialUrl.trim();
  let redirectsFollowed = 0;

  while (true) {
    const urlCheck = await validateTargetUrlAndDns(currentUrl, options.allowedHosts, dnsLookupFn);
    if (!urlCheck.valid) {
      return {
        ok: false,
        fetchStatus: urlCheck.fetchStatus,
        finalUrl: currentUrl,
        errorMessage: urlCheck.reason,
      };
    }

    if (isPasswordProtectionPath(urlCheck.parsed.pathname)) {
      return {
        ok: false,
        fetchStatus: 'password_protected',
        finalUrl: currentUrl,
        errorMessage: 'Storefront is protected by a Shopify storefront password page (/password).',
      };
    }

    let controller: AbortController | null = null;
    let timer: NodeJS.Timeout | null = null;

    try {
      if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        timer = setTimeout(() => controller?.abort(), timeoutMs);
      }

      const response = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': 'AIXSHOP-Storefront-Verifier/1.0 (+https://aixshop.app)',
        },
        signal: controller ? controller.signal : undefined,
      });

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      // Handle manual HTTP redirects cleanly and validate destination against SSRF rules
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) {
          return {
            ok: false,
            fetchStatus: 'http_error',
            httpStatus: response.status,
            finalUrl: currentUrl,
            errorMessage: `Redirect response HTTP ${response.status} omitted a Location header.`,
          };
        }

        redirectsFollowed += 1;
        if (redirectsFollowed > maxRedirects) {
          return {
            ok: false,
            fetchStatus: 'http_error',
            httpStatus: response.status,
            finalUrl: currentUrl,
            errorMessage: `Exceeded maximum redirect limit (${maxRedirects}).`,
          };
        }

        let resolvedTarget: string;
        try {
          const nextUrl = new URL(location, currentUrl);
          resolvedTarget = nextUrl.toString();
          if (isPasswordProtectionPath(nextUrl.pathname)) {
            return {
              ok: false,
              fetchStatus: 'password_protected',
              httpStatus: response.status,
              finalUrl: resolvedTarget,
              errorMessage: 'Storefront redirected to a Shopify password gate (/password).',
            };
          }
        } catch {
          return {
            ok: false,
            fetchStatus: 'ssrf_blocked',
            httpStatus: response.status,
            finalUrl: currentUrl,
            errorMessage: 'Invalid redirect Location URL.',
          };
        }

        currentUrl = resolvedTarget;
        continue;
      }

      // Inspect Content-Type on HTML or challenge responses
      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
      const allowsTextPlain = Boolean(options.acceptTextPlain && contentType.includes('text/plain'));
      if (
        response.ok &&
        contentType &&
        !allowsTextPlain &&
        !contentType.includes('text/html') &&
        !contentType.includes('application/xhtml+xml')
      ) {
        return {
          ok: false,
          fetchStatus: 'non_html',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: `Expected HTML storefront response, received Content-Type "${contentType}".`,
        };
      }

      const bodyResult = await readResponseBodyWithLimit(response, maxBytes);
      if (!bodyResult.ok) {
        return {
          ok: false,
          fetchStatus: 'size_limit',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: bodyResult.errorMessage,
        };
      }

      const html = bodyResult.text;

      if (response.status === 401 || response.status === 403 || response.status === 429) {
        if (detectPasswordGateHtml(html)) {
          return {
            ok: false,
            fetchStatus: 'password_protected',
            httpStatus: response.status,
            finalUrl: currentUrl,
            errorMessage: 'Storefront is protected by a Shopify storefront password page.',
          };
        }
        return {
          ok: false,
          fetchStatus: detectBotOrCaptchaHtml(html) || response.status === 403 || response.status === 429
            ? 'bot_blocked'
            : 'http_error',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: `Storefront returned HTTP ${response.status} (access restricted or rate limited).`,
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          fetchStatus: 'http_error',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: `Storefront returned HTTP ${response.status}.`,
        };
      }

      if (detectPasswordGateHtml(html)) {
        return {
          ok: false,
          fetchStatus: 'password_protected',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: 'Storefront rendered a password-protected storefront gate.',
        };
      }

      if (detectBotOrCaptchaHtml(html)) {
        return {
          ok: false,
          fetchStatus: 'bot_blocked',
          httpStatus: response.status,
          finalUrl: currentUrl,
          errorMessage: 'Storefront verification was blocked by a bot or CAPTCHA challenge page.',
        };
      }

      return {
        ok: true,
        fetchStatus: 'ok',
        httpStatus: response.status,
        finalUrl: currentUrl,
        html,
      };
    } catch (err: any) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('abort')) {
        return {
          ok: false,
          fetchStatus: 'timeout',
          finalUrl: currentUrl,
          errorMessage: `Storefront HTML fetch timed out after ${timeoutMs}ms.`,
        };
      }
      return {
        ok: false,
        fetchStatus: 'network_error',
        finalUrl: currentUrl,
        errorMessage: `Storefront HTML fetch failed: ${err?.message || 'network error'}`,
      };
    }
  }
}
