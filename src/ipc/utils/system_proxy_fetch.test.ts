import { describe, expect, it, vi } from "vitest";
import {
  createSystemProxyFetch,
  isDirectProxyRule,
  type ElectronNetDeps,
} from "./system_proxy_fetch";

vi.mock("electron-log", () => ({
  default: { scope: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

function setup(rule: string | Error) {
  const resolveProxy = vi.fn(async () => {
    if (rule instanceof Error) throw rule;
    return rule;
  });
  const netFetch = vi.fn(async () => new Response("via-net"));
  const baseFetch = vi.fn(async () => new Response("via-base"));
  const electron: ElectronNetDeps = {
    net: { fetch: netFetch },
    session: { defaultSession: { resolveProxy } },
  };
  const proxyFetch = createSystemProxyFetch(
    () => electron,
    () => baseFetch as unknown as typeof fetch,
  );
  return { proxyFetch, resolveProxy, netFetch, baseFetch };
}

const URL_ = "https://api.example.com/v1/chat/completions";
const INIT: RequestInit = {
  method: "POST",
  headers: { authorization: "Bearer test", "content-type": "application/json" },
  body: JSON.stringify({ model: "m", stream: true }),
};

describe("isDirectProxyRule", () => {
  it.each([
    ["DIRECT", true],
    [" direct ", true],
    ["", true],
    ["PROXY 127.0.0.1:8080", false],
    ["PROXY a:1; DIRECT", false],
    ["DIRECT; PROXY a:1", true],
    ["SOCKS5 127.0.0.1:1080", false],
    ["HTTPS proxy.corp:443", false],
  ])("%j -> %s", (rule, expected) => {
    expect(isDirectProxyRule(rule)).toBe(expected);
  });
});

describe("createSystemProxyFetch", () => {
  it("keeps the global fetch path when Chromium says DIRECT", async () => {
    const { proxyFetch, resolveProxy, netFetch, baseFetch } = setup("DIRECT");
    const res = await proxyFetch(URL_, INIT);
    expect(await res.text()).toBe("via-base");
    expect(resolveProxy).toHaveBeenCalledWith(URL_);
    expect(baseFetch).toHaveBeenCalledWith(URL_, INIT);
    expect(netFetch).not.toHaveBeenCalled();
  });

  it("goes through net.fetch, without cookies, when a system proxy applies", async () => {
    const { proxyFetch, netFetch, baseFetch } = setup("PROXY 127.0.0.1:8899");
    const res = await proxyFetch(URL_, INIT);
    expect(await res.text()).toBe("via-net");
    expect(baseFetch).not.toHaveBeenCalled();
    expect(netFetch).toHaveBeenCalledWith(URL_, {
      ...INIT,
      credentials: "omit",
    });
  });

  it("uses the proxy for PAC results that list a proxy before DIRECT", async () => {
    const { proxyFetch, netFetch } = setup("PROXY corp:3128; DIRECT");
    await proxyFetch(URL_, INIT);
    expect(netFetch).toHaveBeenCalledTimes(1);
  });

  it("accepts URL objects and passes Request objects through unchanged", async () => {
    const { proxyFetch, netFetch, resolveProxy } = setup("PROXY p:1");
    await proxyFetch(new URL(URL_), INIT);
    expect(netFetch).toHaveBeenLastCalledWith(URL_, expect.anything());
    const req = new Request(URL_, { method: "POST", body: "x" });
    await proxyFetch(req, undefined);
    expect(resolveProxy).toHaveBeenLastCalledWith(URL_);
    expect(netFetch).toHaveBeenLastCalledWith(req, { credentials: "omit" });
  });

  it("falls back to the direct path if resolving the proxy fails", async () => {
    const { proxyFetch, netFetch, baseFetch } = setup(new Error("boom"));
    await proxyFetch(URL_, INIT);
    expect(baseFetch).toHaveBeenCalledWith(URL_, INIT);
    expect(netFetch).not.toHaveBeenCalled();
  });

  it("outside Electron (no net/session) behaves exactly like the global fetch", async () => {
    const baseFetch = vi.fn(async () => new Response("via-base"));
    const proxyFetch = createSystemProxyFetch(
      () => ({}),
      () => baseFetch as unknown as typeof fetch,
    );
    await proxyFetch(URL_, INIT);
    expect(baseFetch).toHaveBeenCalledWith(URL_, INIT);
  });

  it("reads the global fetch at call time, not when the client is built", async () => {
    const first = vi.fn(async () => new Response("first"));
    const second = vi.fn(async () => new Response("second"));
    let current = first;
    const proxyFetch = createSystemProxyFetch(
      () => ({}),
      () => current as unknown as typeof fetch,
    );
    current = second;
    expect(await (await proxyFetch(URL_, INIT)).text()).toBe("second");
    expect(first).not.toHaveBeenCalled();
  });
});
