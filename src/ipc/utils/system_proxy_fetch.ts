/**
 * Proxy-aware fetch for model requests made from the main process.
 *
 * Model clients run in the Electron main process, where the global `fetch` is
 * Node's (undici). It never reads the OS proxy configuration, so on networks
 * that require a proxy (corporate proxies, VPN clients in "system proxy" mode)
 * every AI request goes out directly and times out or gets geo-blocked, while
 * the same URL works in the browser. Chromium's stack does honour the system
 * proxy, PAC and WPAD, and Dyad already relies on it for the managed Node.js
 * download (`net.request` in managed_node.ts).
 *
 * For each request we ask Chromium which proxy applies to the URL:
 * - DIRECT (no proxy configured, the common case): unchanged behaviour, the
 *   request goes through the global fetch, so errors keep their undici shape
 *   (`UND_ERR_*` codes the retry logic and request logging rely on).
 * - anything else: the request goes through electron's `net.fetch`, which uses
 *   that proxy. These users could not reach the provider at all before.
 */
import type { FetchFunction } from "@ai-sdk/provider-utils";
import log from "electron-log";
import { getElectron } from "@/paths/paths";
import { getTestFetchOption } from "./test_fetch_override";

const logger = log.scope("system_proxy_fetch");

/** The slice of the electron module this wrapper needs (injectable for tests). */
export interface ElectronNetDeps {
  net?: {
    fetch: (input: string | Request, init?: RequestInit) => Promise<Response>;
  };
  session?: {
    defaultSession?: { resolveProxy: (url: string) => Promise<string> };
  };
}

/**
 * `session.resolveProxy` returns a PAC-style rule list such as "DIRECT",
 * "PROXY 127.0.0.1:8080", "PROXY a:1; DIRECT" or "SOCKS5 h:1080". Chromium
 * tries the entries in order, so only the first one decides the route.
 */
export function isDirectProxyRule(rule: string | undefined): boolean {
  const first = (rule ?? "").split(";")[0].trim().toUpperCase();
  return first === "" || first === "DIRECT";
}

function urlOf(input: Parameters<FetchFunction>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function createSystemProxyFetch(
  getElectron: () => ElectronNetDeps,
  // Resolved at call time so tests (and anything else) that stub the global
  // fetch after the client is built are still respected.
  getBaseFetch: () => typeof fetch = () => globalThis.fetch,
): FetchFunction {
  let lastLoggedRule: string | undefined;

  return async (input, init) => {
    const electron = getElectron();
    const resolveProxy = electron.session?.defaultSession?.resolveProxy;
    const netFetch = electron.net?.fetch;

    let rule = "DIRECT";
    if (resolveProxy && netFetch) {
      try {
        rule = await resolveProxy.call(
          electron.session!.defaultSession,
          urlOf(input),
        );
      } catch (error) {
        logger.warn(
          "Could not resolve the system proxy; sending the model request directly.",
          error,
        );
      }
    }

    if (isDirectProxyRule(rule)) {
      return getBaseFetch()(input, init);
    }

    if (rule !== lastLoggedRule) {
      // The rule only holds proxy host:port, never URLs or credentials.
      logger.info(`Model requests are using the system proxy: ${rule}`);
      lastLoggedRule = rule;
    }
    const request =
      typeof input === "string" || input instanceof URL ? String(input) : input;
    // credentials: "omit" keeps the default session's cookies off model
    // requests (same as gitlab_client.ts does for its net.fetch calls).
    return netFetch!(request, { ...init, credentials: "omit" });
  };
}

let defaultSystemProxyFetch: FetchFunction | undefined;

/** Shared instance backed by the real electron module. */
export function getSystemProxyFetch(): FetchFunction {
  defaultSystemProxyFetch ??= createSystemProxyFetch(
    // Outside Electron (unit tests, scripts) this is {} and every request
    // takes the unchanged global-fetch path.
    () => (getElectron() as ElectronNetDeps | undefined) ?? {},
  );
  return defaultSystemProxyFetch;
}

/**
 * Spread into main-process AI-SDK factories instead of `getTestFetchOption()`:
 * the test override still wins; otherwise requests honour the OS proxy.
 */
export function getMainProcessFetchOption(): { fetch: FetchFunction } {
  const testOption = getTestFetchOption();
  return testOption.fetch
    ? { fetch: testOption.fetch }
    : { fetch: getSystemProxyFetch() };
}
