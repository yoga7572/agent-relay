import { describe, expect, it } from "vitest";

import {
  assertSecureAppServerRemoteAddress,
  createPairingQrPayload,
  getConnectUrlGuidance,
  normalizeUrl,
  prioritizeConnectUrlCandidates,
  tailscaleServeHttpsUrlFromStatus,
} from "../src/pairing-url-candidates.js";

describe("pairing URL candidates", () => {
  it("keeps the primary serverUrl while adding compact candidate hosts for newer apps", () => {
    const payload = createPairingQrPayload({
      serverPublicKey: "server-public-key",
      serverUrls: ["http://100.64.0.10:8787", "http://192.168.1.10:8787"],
    });

    const parsed = new URL(payload);
    expect(parsed.protocol).toBe("codex-relay:");
    expect(parsed.hostname).toBe("pair");
    expect(parsed.searchParams.get("serverUrl")).toBe("http://100.64.0.10:8787");
    expect(parsed.searchParams.get("serverPublicKey")).toBe("server-public-key");
    expect(parsed.searchParams.get("h")).toBe("192.168.1.10");
    expect(parsed.searchParams.has("serverUrls")).toBe(false);
  });

  it("omits compact candidates when there is only one URL", () => {
    const payload = createPairingQrPayload({
      serverPublicKey: "server-public-key",
      serverUrls: ["http://192.168.1.10:8787"],
    });

    const parsed = new URL(payload);
    expect(parsed.searchParams.get("serverUrl")).toBe("http://192.168.1.10:8787");
    expect(parsed.searchParams.has("h")).toBe(false);
  });

  it("does not compact candidates with a different protocol or port", () => {
    const payload = createPairingQrPayload({
      serverPublicKey: "server-public-key",
      serverUrls: [
        "http://100.64.0.10:8787",
        "https://relay.example.com",
        "http://192.168.1.10:8788",
      ],
    });

    const parsed = new URL(payload);
    expect(parsed.searchParams.has("h")).toBe(false);
    expect(parsed.searchParams.has("serverUrls")).toBe(false);
  });

  it("normalizes only http and https URLs", () => {
    expect(normalizeUrl(" http://192.168.1.10:8787/ ")).toBe("http://192.168.1.10:8787");
    expect(normalizeUrl("https://relay.example.com/")).toBe("https://relay.example.com");
    expect(normalizeUrl("ftp://relay.example.com")).toBeUndefined();
    expect(normalizeUrl("")).toBeUndefined();
  });

  it("explains local network addresses as same-Wi-Fi pairing", () => {
    expect(getConnectUrlGuidance("http://192.168.1.10:8787")).toContain("same network");
    expect(getConnectUrlGuidance("http://10.0.0.10:8787")).toContain(
      "switch to a Tailscale Serve/DNS address",
    );
    expect(getConnectUrlGuidance("http://192.168.1.11:8787")).toContain("no longer reachable");
  });

  it("explains Tailscale addresses as requiring Tailscale on both devices", () => {
    expect(getConnectUrlGuidance("http://100.64.0.11:8787")).toContain("Tailscale");
    expect(getConnectUrlGuidance("http://relay.tailnet.ts.net:8787")).toContain(
      "both this computer and the phone",
    );
    expect(getConnectUrlGuidance("https://relay.tailnet.ts.net")).toContain(
      "Tailscale Serve over HTTPS",
    );
  });

  it("warns when the mobile URL is only reachable locally", () => {
    expect(getConnectUrlGuidance("http://127.0.0.1:8787")).toContain("only reachable");
    expect(getConnectUrlGuidance("http://0.0.0.0:8787")).toContain("only reachable");
  });

  it("prioritizes Tailscale Serve HTTPS and Tailscale routes before LAN", () => {
    expect(
      prioritizeConnectUrlCandidates([
        { label: "LAN", url: "http://192.168.1.11:8787" },
        { label: "Public", url: "https://relay.example.com" },
        { label: "Tailscale", url: "http://100.64.0.11:8787" },
        { label: "Tailscale DNS", url: "http://relay.tailnet.ts.net:8787" },
        { label: "Tailscale Serve", url: "https://relay.tailnet.ts.net" },
      ]).map((candidate) => candidate.label),
    ).toEqual(["Tailscale Serve", "Tailscale DNS", "Tailscale", "LAN", "Public"]);
  });

  it("does not classify ordinary hostnames beginning with fc or fd as local IPv6", () => {
    expect(
      prioritizeConnectUrlCandidates([
        { label: "LAN", url: "http://192.168.1.11:8787" },
        { label: "Public", url: "https://fcloud.example.com" },
      ]).map((candidate) => candidate.label),
    ).toEqual(["LAN", "Public"]);
  });

  it("finds the default HTTPS Serve endpoint that proxies the Relay port", () => {
    expect(
      tailscaleServeHttpsUrlFromStatus(
        {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "relay.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } },
            },
          },
        },
        "relay.tailnet.ts.net",
        8787,
      ),
    ).toBe("https://relay.tailnet.ts.net");
  });

  it("ignores a Serve endpoint that targets a different local port", () => {
    expect(
      tailscaleServeHttpsUrlFromStatus(
        {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "relay.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
            },
          },
        },
        "relay.tailnet.ts.net",
        8787,
      ),
    ).toBeUndefined();
  });

  it("allows only Unix or loopback app-server listeners", () => {
    expect(assertSecureAppServerRemoteAddress("unix://")).toBe("unix://");
    expect(assertSecureAppServerRemoteAddress("ws://127.0.0.1:8788")).toBe("ws://127.0.0.1:8788");
    expect(assertSecureAppServerRemoteAddress("ws://[::1]:8788")).toBe("ws://[::1]:8788");
  });

  it("rejects bare app-server exposure on wildcard, LAN, or Tailscale addresses", () => {
    for (const address of [
      "ws://0.0.0.0:8788",
      "ws://[::]:8788",
      "ws://192.168.1.11:8788",
      "ws://100.64.0.11:8788",
    ]) {
      expect(() => assertSecureAppServerRemoteAddress(address)).toThrow(
        "loopback WebSocket app-server",
      );
    }
    expect(() => assertSecureAppServerRemoteAddress("ws://relay.tailnet.ts.net:8788")).toThrow(
      "loopback ws://IP:PORT",
    );
    expect(() => assertSecureAppServerRemoteAddress("wss://relay.tailnet.ts.net:8788")).toThrow(
      "loopback ws://IP:PORT",
    );
  });
});
