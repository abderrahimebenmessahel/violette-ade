/**
 * Explicit provider endpoint policy.
 *
 * There is no default endpoint and no automatic exception for private or
 * link-local addresses. HTTPS is required unless the user explicitly enables
 * an HTTP loopback development provider. Private/local-network endpoints also
 * require an explicit opt-in. Link-local and cloud-metadata endpoints are
 * always blocked, even when the private/local exception is enabled.
 */
export type ProviderEndpointFailureReason =
  | "network_not_enabled"
  | "invalid_url"
  | "unsupported_protocol"
  | "credentials_in_url"
  | "invalid_url_shape"
  | "metadata_endpoint_blocked"
  | "link_local_endpoint_blocked"
  | "blocked_address"
  | "https_required"
  | "loopback_http_explicit_required"
  | "local_network_explicit_required"
  | "private_network_explicit_required";

export type ProviderEndpointClassification =
  | "public"
  | "loopback"
  | "private"
  | "link-local"
  | "metadata"
  | "blocked";

export interface ProviderEndpointPolicyInput {
  baseUrl: string;
  networkEnabled?: boolean;
  allowLoopbackHttp?: boolean;
  allowPrivateNetwork?: boolean;
}

export type ProviderEndpointValidation =
  | { ok: true; url: URL; hostKinds: ProviderEndpointClassification[] }
  | { ok: false; reason: ProviderEndpointFailureReason; message: string };

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
  "instance-data",
  "instance-data.ec2.internal",
]);

function fail(reason: ProviderEndpointFailureReason, message: string): ProviderEndpointValidation {
  return { ok: false, reason, message };
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIpv6(host: string): number[] | null {
  let normalized = host.toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.includes("%")) return null;
  // Convert an embedded IPv4 suffix (for example ::ffff:169.254.169.254).
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const hi = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const lo = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColon = normalized.indexOf("::");
  if (normalized.indexOf("::", doubleColon + 1) !== -1) return null;
  let groups: string[];
  if (doubleColon >= 0) {
    const left = normalized.slice(0, doubleColon);
    const right = normalized.slice(doubleColon + 2);
    const leftParts = left.length === 0 ? [] : left.split(":");
    const rightParts = right.length === 0 ? [] : right.split(":");
    if (leftParts.length + rightParts.length >= 8) return null;
    groups = [
      ...leftParts,
      ...Array.from({ length: 8 - leftParts.length - rightParts.length }, () => "0"),
      ...rightParts,
    ];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }
  const values: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    values.push(parseInt(group, 16));
  }
  return values;
}

function classifyIpv4(octets: number[]): ProviderEndpointClassification {
  const [a, b] = octets as [number, number, number, number];
  if (a === 169 && b === 254) {
    return octets[0] === 169 && octets[1] === 254 && octets[2] === 169 && octets[3] === 254
      ? "metadata"
      : "link-local";
  }
  if (a === 100 && b === 100 && octets[2] === 100 && octets[3] === 200) return "metadata";
  if (a === 127) return "loopback";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  if (a === 0 || a >= 224) return "blocked";
  return "public";
}

function classifyIpv6(hextets: number[]): ProviderEndpointClassification {
  const h = hextets;
  const isZero = (start: number, end: number): boolean => {
    for (let index = start; index < end; index += 1) if (h[index] !== 0) return false;
    return true;
  };
  // IPv4-mapped ::ffff:a.b.c.d
  if (isZero(0, 5) && h[5] === 0xffff) {
    const octets = [
      (h[6]! >> 8) & 0xff,
      h[6]! & 0xff,
      (h[7]! >> 8) & 0xff,
      h[7]! & 0xff,
    ];
    return classifyIpv4(octets);
  }
  if (isZero(0, 7) && h[7] === 1) return "loopback";
  if (isZero(0, 8)) return "blocked";
  if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
    return "metadata";
  }
  if ((h[0]! & 0xffc0) === 0xfe80) return "link-local";
  if ((h[0]! & 0xfe00) === 0xfc00) return "private";
  if ((h[0]! & 0xff00) === 0xff00) return "blocked";
  return "public";
}

/** Classify a URL hostname without performing DNS or any network request. */
export function classifyProviderHost(hostname: string): ProviderEndpointClassification[] {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return ["blocked"];
  if (METADATA_HOSTNAMES.has(host)) return ["metadata"];
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "localhost.localdomain"
  ) {
    return ["loopback"];
  }
  const unwrapped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipv4 = parseIpv4(unwrapped);
  if (ipv4 !== null) return [classifyIpv4(ipv4)];
  if (unwrapped.includes(":")) {
    const ipv6 = parseIpv6(unwrapped);
    if (ipv6 !== null) return [classifyIpv6(ipv6)];
    return ["blocked"];
  }
  // `.local` mDNS names and single-label names are treated as local/private
  // network endpoints and require the explicit exception.
  if (host.endsWith(".local") || !host.includes(".")) return ["private"];
  return ["public"];
}

export function validateProviderEndpoint(
  input: ProviderEndpointPolicyInput,
): ProviderEndpointValidation {
  if (input.networkEnabled === false) {
    return fail("network_not_enabled", "the OpenAI-compatible provider requires explicit network enablement");
  }
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    return fail("invalid_url", "baseUrl must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return fail("unsupported_protocol", "baseUrl must use http or https");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return fail("credentials_in_url", "baseUrl must not contain credentials");
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return fail("invalid_url_shape", "baseUrl must not include a query string or fragment");
  }
  if (url.hostname.length === 0) {
    return fail("invalid_url_shape", "baseUrl must include a hostname");
  }

  const kinds = classifyProviderHost(url.hostname);
  if (kinds.includes("metadata")) {
    return fail(
      "metadata_endpoint_blocked",
      "link-local and cloud-metadata endpoints are blocked by default",
    );
  }
  if (kinds.includes("link-local")) {
    return fail(
      "link_local_endpoint_blocked",
      "link-local and cloud-metadata endpoints are blocked by default",
    );
  }
  if (kinds.includes("blocked")) {
    return fail("blocked_address", "baseUrl hostname is not a permitted network address");
  }
  const local = kinds.includes("loopback");
  const privateNetwork = kinds.includes("private");

  if (url.protocol === "http:") {
    if (!local) {
      return fail("https_required", "HTTPS is required; http is allowed only for an explicitly enabled loopback development provider");
    }
    if (input.allowLoopbackHttp !== true) {
      return fail(
        "loopback_http_explicit_required",
        "http is allowed only for an explicitly enabled loopback development provider",
      );
    }
    return { ok: true, url, hostKinds: kinds };
  }

  if (local) {
    if (input.allowLoopbackHttp !== true && input.allowPrivateNetwork !== true) {
      return fail(
        "local_network_explicit_required",
        "local/loopback provider endpoints require an explicit local-provider exception",
      );
    }
    return { ok: true, url, hostKinds: kinds };
  }
  if (privateNetwork) {
    if (input.allowPrivateNetwork !== true) {
      return fail(
        "private_network_explicit_required",
        "private-network provider endpoints require an explicit private-network exception",
      );
    }
    return { ok: true, url, hostKinds: kinds };
  }
  return { ok: true, url, hostKinds: kinds };
}

export function isProviderEndpointBlockedReason(
  reason: ProviderEndpointFailureReason,
): boolean {
  return (
    reason === "metadata_endpoint_blocked" ||
    reason === "link_local_endpoint_blocked" ||
    reason === "blocked_address"
  );
}
