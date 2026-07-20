import type { WebPreviewTarget } from "./api-schema.js";

const defaultWebPreviewPorts = [3000, 3001, 5173, 4173, 8080, 19006];

export function startWebPreviewTargetMonitor({
  bridgeUrl,
  send,
}: {
  bridgeUrl: string;
  send: (target: WebPreviewTarget) => void;
}) {
  const urls = webPreviewCandidateUrls(bridgeUrl);
  const seenUrls = new Set<string>();
  let stopped = false;

  async function scan() {
    if (stopped) {
      return;
    }

    const targets = await detectWebPreviewTargets(urls);
    for (const target of targets) {
      if (stopped || seenUrls.has(target.url)) {
        continue;
      }

      seenUrls.add(target.url);
      try {
        send(target);
      } catch {
        stopped = true;
        return;
      }
    }
  }

  void scan();
  const interval = setInterval(() => void scan(), 1500);

  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

export function webPreviewCandidateUrls(bridgeUrl: string) {
  const bridge = new URL(bridgeUrl);
  const bridgePort = Number(bridge.port);
  return webPreviewCandidatePorts()
    .filter((port) => port !== bridgePort)
    .map((port) => {
      const url = new URL(bridge.toString());
      url.port = String(port);
      url.pathname = "/";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/$/, "");
    });
}

export function webPreviewCandidatePorts() {
  const configured = process.env.CODEX_RELAY_WEB_PREVIEW_PORTS;
  if (!configured) {
    return defaultWebPreviewPorts;
  }

  const ports = configured
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  return ports.length > 0 ? ports : defaultWebPreviewPorts;
}

export async function detectWebPreviewTargets(urls: string[]) {
  const targets = await Promise.all(urls.map((url) => probeWebPreviewTarget(url)));
  return targets.filter((target): target is WebPreviewTarget => Boolean(target));
}

export async function probeWebPreviewTarget(url: string): Promise<WebPreviewTarget | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 700);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return undefined;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    if (!contentType.includes("text/html") && !looksLikeHtml(text)) {
      return undefined;
    }

    return {
      kind: "web",
      url,
      port: Number(new URL(url).port),
      label: webPreviewLabel(text),
      source: "detected-port",
      confidence: "high",
      detectedAt: new Date().toISOString(),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export function looksLikeHtml(value: string) {
  return /^\s*(<!doctype html|<html[\s>])/i.test(value);
}

export function webPreviewLabel(html: string) {
  if (html.includes("/@vite/client")) {
    return "Vite";
  }
  if (html.includes("__next")) {
    return "Next.js";
  }
  if (html.includes("expo-router") || html.includes("Expo")) {
    return "Expo";
  }
  return "Web preview";
}
