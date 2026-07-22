import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export type ConnectUrlCandidate = {
  label: string;
  url: string;
};

export function getConnectUrlGuidance(url: string) {
  const parsedUrl = parseUrl(url);
  const host = parsedUrl?.hostname.toLowerCase();
  if (!parsedUrl || !host) {
    return undefined;
  }

  if (isLocalhost(host) || isUnspecifiedHost(host)) {
    return "This address is only reachable from this computer. Use a same-Wi-Fi address or Tailscale for mobile pairing.";
  }

  if (isTailscaleHost(host)) {
    if (parsedUrl.protocol === "https:" && isTailscaleDnsHost(host)) {
      return "Using Tailscale Serve over HTTPS. Keep Tailscale connected on both this computer and the phone.";
    }
    return "Using Tailscale. Keep Tailscale connected on both this computer and the phone.";
  }

  if (isPrivateIPv4Host(host) || isLocalIPv6Host(host)) {
    return "Using a local Wi-Fi/LAN address. It only works on the same network. If this saved LAN address is no longer reachable, switch to a Tailscale Serve/DNS address and retry.";
  }

  return "Using a configured or public address. Make sure the phone can reach it before pairing.";
}

export function createPairingQrPayload(details: { serverPublicKey: string; serverUrls: string[] }) {
  const primaryServerUrl = details.serverUrls[0];
  if (!primaryServerUrl) {
    throw new Error("Pairing QR requires at least one server URL.");
  }

  const url = new URL("codex-relay://pair");
  url.searchParams.set("serverUrl", primaryServerUrl);
  url.searchParams.set("serverPublicKey", details.serverPublicKey);
  const hosts = compactCandidateHosts(primaryServerUrl, details.serverUrls);
  if (hosts.length > 0) {
    url.searchParams.set("h", hosts.join(","));
  }
  return url.toString();
}

export function getConnectUrlCandidates(details: { listenUrl: string; port: number }) {
  return prioritizeConnectUrlCandidates(
    dedupeCandidates([
      ...tailscaleConnectUrlCandidates(details.port),
      ...localNetworkConnectUrlCandidates(details.port),
      { label: "Server", url: details.listenUrl },
    ]),
  );
}

export function prioritizeConnectUrlCandidates(candidates: ConnectUrlCandidate[]) {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort(
      (left, right) =>
        connectUrlPriority(left.candidate.url) - connectUrlPriority(right.candidate.url) ||
        left.index - right.index,
    )
    .map(({ candidate }) => candidate);
}

export function assertSecureAppServerRemoteAddress(
  address: string,
  label = "App-server remote address",
) {
  if (address === "unix://") {
    return address;
  }

  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error(`${label} must be unix:// or a loopback ws://IP:PORT.`);
  }

  if (
    url.protocol !== "ws:" ||
    !url.hostname ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 ||
    !url.port ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${label} must be unix:// or a loopback ws://IP:PORT.`);
  }

  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") {
    throw new Error(
      `${label} only accepts a loopback WebSocket app-server. Keep app-server on 127.0.0.1/[::1], then expose Agent Relay through Tailscale Serve or connect through an SSH tunnel.`,
    );
  }
  return address;
}

export function normalizeUrl(value: string | undefined) {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim().replace(/\/$/, "");
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString().replace(/\/$/, "")
      : undefined;
  } catch {
    return undefined;
  }
}

function tailscaleConnectUrlCandidates(port: number) {
  const status = getTailscaleStatus();
  const candidates: ConnectUrlCandidate[] = [];
  for (const ip of status?.Self?.TailscaleIPs ?? []) {
    if (ip.startsWith("100.") && ip.includes(".")) {
      candidates.push({ label: "Tailscale", url: `http://${ip}:${port}` });
    }
  }

  const dnsName = status?.Self?.DNSName?.replace(/\.$/, "");
  if (dnsName) {
    const servedUrl = getTailscaleServeHttpsUrl(dnsName, port);
    candidates.push({
      label: servedUrl ? "Tailscale Serve" : "Tailscale DNS",
      url: servedUrl ?? `http://${dnsName}:${port}`,
    });
  }

  for (const ip of status?.Self?.TailscaleIPs ?? []) {
    if (ip.includes(".")) {
      candidates.push({ label: "Tailscale", url: `http://${ip}:${port}` });
    }
  }

  return candidates;
}

function localNetworkConnectUrlCandidates(port: number) {
  const candidates: ConnectUrlCandidate[] = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        candidates.push({ label: name, url: `http://${address.address}:${port}` });
      }
    }
  }
  return candidates;
}

function dedupeCandidates(candidates: ConnectUrlCandidate[]) {
  const deduped = new Map<string, ConnectUrlCandidate>();
  for (const candidate of candidates) {
    const url = normalizeUrl(candidate.url);
    if (url && !deduped.has(url)) {
      deduped.set(url, { ...candidate, url });
    }
  }
  return [...deduped.values()];
}

function connectUrlPriority(url: string) {
  const parsed = parseUrl(url);
  if (!parsed) {
    return 5;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:" && isTailscaleDnsHost(host)) {
    return 0;
  }
  if (isTailscaleDnsHost(host)) {
    return 1;
  }
  if (isTailscaleIPv4Host(host)) {
    return 2;
  }
  if (isPrivateIPv4Host(host) || isLocalIPv6Host(host)) {
    return 3;
  }
  if (isLocalhost(host) || isUnspecifiedHost(host)) {
    return 5;
  }
  return 4;
}

function compactCandidateHosts(primaryServerUrl: string, serverUrls: string[]) {
  const primary = parseUrl(primaryServerUrl);
  if (!primary) {
    return [];
  }

  const hosts: string[] = [];
  for (const serverUrl of serverUrls.slice(1)) {
    const candidate = parseUrl(serverUrl);
    if (
      candidate &&
      candidate.protocol === primary.protocol &&
      candidate.port === primary.port &&
      !hosts.includes(candidate.hostname)
    ) {
      hosts.push(candidate.hostname);
    }
  }
  return hosts;
}

function parseUrl(url: string) {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function isLocalhost(host: string) {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isUnspecifiedHost(host: string) {
  return host === "0.0.0.0" || host === "::";
}

function isTailscaleHost(host: string) {
  return isTailscaleDnsHost(host) || isTailscaleIPv4Host(host);
}

function isTailscaleDnsHost(host: string) {
  return host.endsWith(".ts.net") || host.endsWith(".beta.tailscale.net");
}

function isPrivateIPv4Host(host: string) {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
    return false;
  }
  return (
    octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 169 && octets[1] === 254)
  );
}

function isTailscaleIPv4Host(host: string) {
  const octets = host.split(".").map(Number);
  return octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isLocalIPv6Host(host: string) {
  const normalized = host.replace(/^\[/, "").replace(/\]$/, "");
  if (isIP(normalized) !== 6) {
    return false;
  }
  return (
    normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")
  );
}

function getTailscaleStatus() {
  try {
    const output = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    return JSON.parse(output) as {
      Self?: {
        DNSName?: string;
        TailscaleIPs?: string[];
      };
    };
  } catch {
    return undefined;
  }
}

function getTailscaleServeHttpsUrl(dnsName: string, port: number) {
  try {
    const output = execFileSync("tailscale", ["serve", "status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    });
    return tailscaleServeHttpsUrlFromStatus(JSON.parse(output), dnsName, port);
  } catch {
    return undefined;
  }
}

export function tailscaleServeHttpsUrlFromStatus(
  status: unknown,
  dnsName: string,
  targetPort: number,
) {
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return undefined;
  }
  const record = status as Record<string, unknown>;
  const tcp = objectRecord(record.TCP);
  const web = objectRecord(record.Web);
  if (!tcp || !web) {
    return undefined;
  }

  const normalizedDnsName = dnsName.replace(/\.$/, "").toLowerCase();
  for (const [hostPort, webConfig] of Object.entries(web)) {
    const parsedHostPort = parseHostPort(hostPort);
    if (!parsedHostPort || parsedHostPort.hostname !== normalizedDnsName) {
      continue;
    }
    const tcpConfig = objectRecord(tcp[String(parsedHostPort.port)]);
    if (tcpConfig?.HTTPS !== true || !webConfigTargetsPort(webConfig, targetPort)) {
      continue;
    }
    return parsedHostPort.port === 443
      ? `https://${normalizedDnsName}`
      : `https://${normalizedDnsName}:${parsedHostPort.port}`;
  }
  return undefined;
}

function webConfigTargetsPort(value: unknown, targetPort: number) {
  const handlers = objectRecord(objectRecord(value)?.Handlers);
  if (!handlers) {
    return false;
  }
  return Object.values(handlers).some((handler) => {
    const proxy = objectRecord(handler)?.Proxy;
    if (typeof proxy !== "string") {
      return false;
    }
    try {
      return Number(new URL(proxy).port) === targetPort;
    } catch {
      return false;
    }
  });
}

function parseHostPort(value: string) {
  try {
    const parsed = new URL(`https://${value}`);
    const port = Number(parsed.port || "443");
    return Number.isInteger(port) && port > 0 && port <= 65_535
      ? { hostname: parsed.hostname.toLowerCase(), port }
      : undefined;
  } catch {
    return undefined;
  }
}

function objectRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
