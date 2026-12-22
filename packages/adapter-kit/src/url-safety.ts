import {
  parseIsoDateTime,
  PolybillError,
  type IsoDateTime,
  type ProviderName,
} from "@polybill/core";

const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_URL_LENGTH = 4_096;
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertSafeRequestUrl(
  rawUrl: string | URL,
  provider: ProviderName,
  allowInsecureLoopback = false,
): URL {
  if (
    typeof rawUrl === "string" &&
    (rawUrl.length === 0 ||
      rawUrl.length > MAX_URL_LENGTH ||
      rawUrl !== rawUrl.trim() ||
      hasControlChar(rawUrl))
  )
    throw invalidUrl(provider, "http.validate_url");
  let url: URL;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw invalidUrl(provider, "http.validate_url");
  }
  if (url.username || url.password) throw invalidUrl(provider, "http.validate_url");
  const isLoopback = isLoopbackHost(url.hostname);
  if (url.protocol === "http:") {
    if (!allowInsecureLoopback || !isLoopback) throw invalidUrl(provider, "http.validate_url");
    return url;
  }
  if (url.protocol !== "https:") throw invalidUrl(provider, "http.validate_url");
  if (isLoopback && !allowInsecureLoopback) throw invalidUrl(provider, "http.validate_url");
  if (!isLoopback && isPrivateIpLiteral(url.hostname))
    throw invalidUrl(provider, "http.validate_url");
  if (!isLoopback && !isValidPublicHost(url.hostname))
    throw invalidUrl(provider, "http.validate_url");
  return url;
}

export function assertHostedHttpsUrl(
  value: unknown,
  provider: ProviderName,
  operation: string,
  hostCheck?: (url: URL) => boolean,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_URL_LENGTH ||
    value !== value.trim() ||
    hasControlChar(value)
  )
    throw invalidUrl(provider, operation);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl(provider, operation);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isLoopbackHost(url.hostname) ||
    isPrivateIpLiteral(url.hostname) ||
    !isValidPublicHost(url.hostname)
  )
    throw invalidUrl(provider, operation);
  if (hostCheck !== undefined && !hostCheck(url)) throw invalidUrl(provider, operation);
  return url.href;
}

export function epochSecondsToIso(
  seconds: unknown,
  provider: ProviderName,
  operation: string,
): IsoDateTime {
  if (typeof seconds !== "number" || !Number.isFinite(seconds))
    throw invalidTimestamp(provider, operation);
  return epochMillisToIso(seconds * 1000, provider, operation);
}

export function epochMillisToIso(
  millis: unknown,
  provider: ProviderName,
  operation: string,
): IsoDateTime {
  if (typeof millis !== "number" || !Number.isFinite(millis) || Math.abs(millis) > MAX_DATE_MS)
    throw invalidTimestamp(provider, operation);
  try {
    return parseIsoDateTime(new Date(millis).toISOString());
  } catch {
    throw invalidTimestamp(provider, operation);
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function isPrivateIpLiteral(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.startsWith("[") || host.includes(":")) {
    const bare = host.replace(/^\[|\]$/g, "");
    return (
      bare === "::" ||
      bare === "::1" ||
      bare.startsWith("fc") ||
      bare.startsWith("fd") ||
      bare.startsWith("fe8") ||
      bare.startsWith("fe9") ||
      bare.startsWith("fea") ||
      bare.startsWith("feb") ||
      bare.startsWith("::ffff:")
    );
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  const c = Number(ipv4[3]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isValidPublicHost(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  if (hostname.startsWith(".") || hostname.endsWith(".")) return false;
  if (hostname.startsWith("[")) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (/^\d+$/.test(tld)) return false;
  return labels.every((label) => HOSTNAME_LABEL.test(label));
}

function invalidUrl(provider: ProviderName, operation: string): PolybillError {
  return new PolybillError("URL failed safety validation", {
    code: "provider_response_invalid",
    operation,
    provider,
    retryable: false,
  });
}

function invalidTimestamp(provider: ProviderName, operation: string): PolybillError {
  return new PolybillError("Provider timestamp is outside the valid range", {
    code: "provider_response_invalid",
    operation,
    provider,
    retryable: false,
  });
}
