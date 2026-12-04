import { afterEach, describe, expect, test } from "bun:test";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { clean as cleanMetrics } from "../src/browse/metrics.ts";
import { hopGuard } from "../src/browse/read/netguard.ts";
import { type PageRecord, fetchOneOrPage, hasPositiveSpaEvidence, needsBrowserShell, readAuto, readIn, readers } from "../src/browse/read/pages.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
});

describe("read --auto speculative HTTP router", () => {
  test("read --auto serves static pages via HTTP, falls back on SPA shells, and caches SPA origins", async () => {
    const httpCalls: string[] = [];
    const tabCalls: string[] = [];
    const longStatic = "Static documentation body. ".repeat(12);

    readers.readHttpOne = async (url: string): Promise<PageRecord> => {
      httpCalls.push(url);
      if (url.includes("static.example")) {
        return { url, finalUrl: url, source: "http", title: "Docs", text: longStatic };
      }
      return { url, finalUrl: url, source: "http", title: "App", text: "Please enable JavaScript to run this app." };
    };
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Hydrated SPA", text: "Hydrated dashboard content." };
    };

    const fakePage = {
      targetId: "T_TMP",
      sessionId: "S_TMP",
      navigationsSent: 0,
      attach: async () => {},
      keepAwake: async () => {},
      enableNetwork: async () => {},
      detach: () => {},
      state: { targetInfos: new Map() },
    } as unknown as Page;

    const state = new State({} as never, {} as never);
    (state as unknown as { registry: Record<string, unknown> }).registry = {
      claimOrphans: () => [],
      reserveTemporary: () => "slot-1",
      noteTemporary: () => {},
      dropTemporary: () => {},
      reserveClose: () => false,
      nonces: () => new Map(),
    };
    const fakeBrowser = {
      closed: false,
      send: async (method: string) => {
        if (method === "Target.createTarget") return { targetId: "T_TMP" };
        if (method === "Target.getTargets") return { targetInfos: [] };
        return {};
      },
      sendToTarget: async () => ({}),
    };
    state.browser = fakeBrowser as never;
    state.connect = async () => fakeBrowser as never;
    readers.makePage = () => fakePage;

    const ctx = { state, options: {}, stdin: null } as never;
    const first = await cmdRead(ctx, ["--auto", "https://static.example/a", "https://spa.example/app"]);
    const firstPages = (first.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(firstPages.length).toBe(2);
    expect(firstPages[0]?.["source"]).toBe("http");
    expect(firstPages[1]?.["source"]).toBe("browser");
    expect(httpCalls).toEqual(["https://static.example/a", "https://spa.example/app"]);
    expect(tabCalls).toEqual(["https://spa.example/app"]);
    expect(state.spaOrigins.has("https://spa.example")).toBe(true);

    httpCalls.length = 0;
    tabCalls.length = 0;
    const second = await cmdRead(ctx, ["--auto", "https://spa.example/settings"]);
    const secondPages = (second.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(secondPages[0]?.["source"]).toBe("browser");
    expect(httpCalls).toEqual([]);
    expect(tabCalls).toEqual(["https://spa.example/settings"]);
  });

  test("read --auto preserves --nav, does not poison origin on 404, and falls back on login redirect", async () => {
    const httpSrv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/missing") return new Response("Not found", { status: 404 });
        if (url.pathname === "/article") {
          return new Response(
            `<html><head><title>Article</title></head><body><nav>NAV_MARKER_UNIQUE</nav><main><p>${"Article content body text here. ".repeat(12)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/private") {
          return Response.redirect(`${url.origin}/login`, 302);
        }
        if (url.pathname === "/login") {
          return new Response(
            `<html><head><title>Sign in</title></head><body><main><p>${"Please sign in with your account credentials to continue. ".repeat(8)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("ok");
      },
    });
    const tabCalls: string[] = [];
    const fakePage = {
      targetId: "T_TMP",
      sessionId: "S_TMP",
      navigationsSent: 0,
      attach: async () => {},
      keepAwake: async () => {},
      enableNetwork: async () => {},
      detach: () => {},
      state: { targetInfos: new Map() },
    } as unknown as Page;
    const state = new State({} as never, {} as never);
    (state as unknown as { registry: Record<string, unknown> }).registry = {
      claimOrphans: () => [],
      reserveTemporary: () => "slot-1",
      noteTemporary: () => {},
      dropTemporary: () => {},
      reserveClose: () => false,
      nonces: () => new Map(),
    };
    const fakeBrowser = {
      closed: false,
      send: async (method: string) => {
        if (method === "Target.createTarget") return { targetId: "T_TMP" };
        if (method === "Target.getTargets") return { targetInfos: [] };
        return {};
      },
      sendToTarget: async () => ({}),
    };
    state.browser = fakeBrowser as never;
    state.connect = async () => fakeBrowser as never;
    readers.makePage = () => fakePage;
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Browser", text: "Browser content" };
    };

    try {
      const ctx = { state, options: {}, stdin: null } as never;
      const base = `http://127.0.0.1:${httpSrv.port}`;
      await cmdRead(ctx, ["--auto", `${base}/missing`]);
      expect(state.isSpaOrigin(base)).toBe(false);
      expect(tabCalls).toEqual([`${base}/missing`]);

      tabCalls.length = 0;
      const withNav = await cmdRead(ctx, ["--auto", "--nav", `${base}/article`]);
      const navPages = (withNav.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(navPages[0]?.["source"]).toBe("http");
      expect(String(navPages[0]?.["text"])).toContain("NAV_MARKER_UNIQUE");
      expect(tabCalls).toEqual([]);

      const loginFallback = await cmdRead(ctx, ["--auto", `${base}/private`]);
      const loginPages = (loginFallback.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(loginPages[0]?.["source"]).toBe("browser");
      expect(tabCalls).toEqual([`${base}/private`]);
    } finally {
      httpSrv.stop(true);
    }
  });

  test("widgets and challenges do not poison spaOrigins", async () => {
    const httpSrv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/widget") {
          return new Response(
            `<html><head><title>Post</title></head><body><div id="app"></div><main><p>${"Full static article body content here. ".repeat(25)}</p></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/challenge") {
          return new Response(
            "<html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing.</p></body></html>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("ok");
      },
    });
    const fakePage = {
      targetId: "T_TMP",
      sessionId: "S_TMP",
      navigationsSent: 0,
      attach: async () => {},
      keepAwake: async () => {},
      enableNetwork: async () => {},
      detach: () => {},
      state: { targetInfos: new Map() },
    } as unknown as Page;
    const state = new State({} as never, {} as never);
    (state as unknown as { registry: Record<string, unknown> }).registry = {
      claimOrphans: () => [],
      reserveTemporary: () => "slot-1",
      noteTemporary: () => {},
      dropTemporary: () => {},
      reserveClose: () => false,
      nonces: () => new Map(),
    };
    const fakeBrowser = {
      closed: false,
      send: async (method: string) => {
        if (method === "Target.createTarget") return { targetId: "T_TMP" };
        if (method === "Target.getTargets") return { targetInfos: [] };
        return {};
      },
      sendToTarget: async () => ({}),
    };
    state.browser = fakeBrowser as never;
    state.connect = async () => fakeBrowser as never;
    readers.makePage = () => fakePage;
    readers.readIn = async (_page: Page, url: string): Promise<PageRecord> => ({
      url,
      finalUrl: url,
      source: "browser",
      title: "Browser",
      text: "Browser fallback body",
    });
    try {
      const ctx = { state, options: {}, stdin: null } as never;
      const base = `http://127.0.0.1:${httpSrv.port}`;
      const widgetRes = await cmdRead(ctx, ["--auto", `${base}/widget`]);
      const widgetPages = (widgetRes.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(widgetPages[0]?.["source"]).toBe("http");
      expect(state.isSpaOrigin(base)).toBe(false);

      const chalRes = await cmdRead(ctx, ["--auto", `${base}/challenge`]);
      const chalPages = (chalRes.data as Record<string, unknown>)["pages"] as PageRecord[];
      expect(chalPages[0]?.["source"]).toBe("browser");
      expect(state.isSpaOrigin(base)).toBe(false);

      expect(
        hasPositiveSpaEvidence({
          url: `${base}/challenge-root`,
          source: "http",
          text: "",
          spaHint: true,
          note: "Cloudflare challenge",
        }),
      ).toBe(false);
    } finally {
      httpSrv.stop(true);
    }
  });
});

describe("read --auto address guards", () => {
  test("read --auto treats unsafe_address as terminal, never falls back to browser tabs, and leaks no errorCode", async () => {
    const { ctx } = rig(() => undefined);
    const prevReadIn = readers.readIn;
    let tabReadCalled = false;
    readers.readIn = async () => {
      tabReadCalled = true;
      return { url: "http://127.0.0.1/secret", title: "oops", text: "secret" };
    };
    try {
      const guard = hopGuard("https://public.example/");
      const one = await fetchOneOrPage("http://127.0.0.1/secret", {}, {}, guard);
      expect(typeof (one as Record<string, unknown>)["error"]).toBe("string");
      expect("errorCode" in (one as Record<string, unknown>)).toBe(false);
      expect(needsBrowserShell(one as Record<string, unknown>, "http://127.0.0.1/secret")).toBe(false);

      const out = await readAuto(ctx, ["http://127.0.0.1/secret"], null, 5, {}, "https://public.example/");
      expect(tabReadCalled).toBe(false);
      expect(out.length).toBe(1);
      expect(typeof out[0]?.["error"]).toBe("string");
      expect("errorCode" in (out[0] as Record<string, unknown>)).toBe(false);

      ctx.state.rememberSpaOrigin("http://127.0.0.1");
      const outSpa = await readAuto(ctx, ["http://127.0.0.1/secret"], null, 5, {}, "https://public.example/");
      expect(tabReadCalled).toBe(false);
      expect(outSpa.length).toBe(1);
      expect(typeof outSpa[0]?.["error"]).toBe("string");
      expect("errorCode" in (outSpa[0] as Record<string, unknown>)).toBe(false);
    } finally {
      readers.readIn = prevReadIn;
      cleanup();
    }
  });

  test("metrics allowlist keeps read_auto_http and read_auto_browser", () => {
    const cleaned = cleanMetrics(
      new Map<string, unknown>([
        ["read_auto_http", 4],
        ["read_auto_browser", 2],
      ]),
    );
    expect(cleaned.get("read_auto_http")).toBe(4);
    expect(cleaned.get("read_auto_browser")).toBe(2);
  });
  test("readIn enforces hopGuard on browser redirects, DNS-rebound remote IPs, and fails closed if Fetch.enable is refused", async () => {
    const publicResolve = async (host: string) => (host === "public.example" ? ["93.184.216.34"] : ["127.0.0.1"]);
    const guard = hopGuard("https://public.example/", publicResolve);

    const failClosedMethods: string[] = [];
    const failClosedRig = rig((method) => {
      failClosedMethods.push(method);
      if (method === "Fetch.enable") throw new BrowseError("policy_refused", null, "policy_refused");
      return {};
    });
    try {
      const page = await failClosedRig.ctx.state.page();
      const got = await readIn(page, "https://public.example/article", null, 5, {}, guard);
      expect(typeof got["error"]).toBe("string");
      expect(String(got["error"])).toContain("private, local or link-local");
      expect(failClosedMethods.includes("Page.navigate")).toBe(false);
    } finally {
      cleanup();
    }

    const failedRequests: Record<string, unknown>[] = [];
    let redirectPage: Page | null = null;
    const redirectRig = rig((method, params) => {
      if (method === "Fetch.enable" || method === "Fetch.disable") return {};
      if (method === "Fetch.failRequest") {
        failedRequests.push(params);
        return {};
      }
      if (method === "Fetch.continueRequest") return {};
      if (method === "Page.navigate" && redirectPage !== null) {
        for (const listener of [...redirectRig.ctx.state.listeners]) {
          listener(redirectPage, "Fetch.requestPaused", {
            requestId: "r-redir",
            resourceType: "Document",
            request: { url: "http://127.0.0.1/secret" },
          });
        }
        return { errorText: "net::ERR_BLOCKED_BY_CLIENT" };
      }
      return undefined;
    });
    try {
      redirectPage = await redirectRig.ctx.state.page();
      const got = await readIn(redirectPage, "https://public.example/jump", null, 5, {}, guard);
      await new Promise((r) => setTimeout(r, 20));
      expect(failedRequests.length).toBe(1);
      expect(failedRequests[0]?.["requestId"]).toBe("r-redir");
      expect(failedRequests[0]?.["errorReason"]).toBe("BlockedByClient");
      expect(String(got["error"])).toContain("http://127.0.0.1/secret");
      expect(got["text"]).toBeUndefined();
    } finally {
      cleanup();
    }

    let rebindPage: Page | null = null;
    const rebindRig = rig((method) => {
      if (method === "Fetch.enable" || method === "Fetch.disable") return {};
      if (method === "Page.navigate" && rebindPage !== null) {
        rebindPage.url = "https://public.example/rebind";
        rebindPage.lifecycle.set("F1", { loader: "L1", names: new Set(["DOMContentLoaded", "load", "networkIdle"]) });
        for (const listener of [...rebindRig.ctx.state.listeners]) {
          listener(rebindPage, "Network.responseReceived", {
            type: "Document",
            response: { url: "https://public.example/rebind", remoteIPAddress: "127.0.0.1" },
          });
        }
        return { frameId: "F1", loaderId: "L1" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "F1", url: "https://public.example/rebind", loaderId: "L1" } } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { href: "https://public.example/rebind", title: "Private", text: "LEAKED", ready: "complete", epoch: 1, len: 10, nodes: 5 } } };
      }
      return undefined;
    });
    try {
      rebindPage = await rebindRig.ctx.state.page();
      const got = await readIn(rebindPage, "https://public.example/rebind", null, 0.5, {}, guard);
      expect(String(got["error"])).toContain("private, local or link-local");
      expect(got["text"]).toBeUndefined();
    } finally {
      cleanup();
    }
  });

});
