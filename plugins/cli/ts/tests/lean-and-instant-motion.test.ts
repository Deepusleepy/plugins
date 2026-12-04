import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { cleanMetrics as cleanAnswerMetrics } from "../src/browse/answer.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { cmdOpen } from "../src/browse/commands/core.ts";
import { cmdSet } from "../src/browse/commands/settings.ts";
import { INSTANT_MOTION_RATE, LEAN_BLOCKED_PATTERNS, setInstantMotion, setLeanMode } from "../src/browse/commands/setup.ts";
import { BrowseError, CdpError, Usage } from "../src/browse/daemon-errors.ts";
import { SOCKET_FILE } from "../src/browse/daemon/announce.ts";
import { begin, clean as cleanMetrics } from "../src/browse/metrics.ts";
import { pluginVerdict } from "../src/browse/plugin-grammar.ts";
import { targetScope } from "../src/browse/state/state.ts";
import { cleanMetrics as cleanTelemetryMetrics, isMetricFlag } from "../src/command-metrics.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

function attachControlSocketDir(state: { endpoint: unknown }, dir: string): void {
  Object.defineProperty(state, "dataDir", { value: dir, configurable: true });
  state.endpoint = {
    ws: "ws://127.0.0.1:9222/devtools/browser/1",
    source: "--port 9222",
    explicit: true,
    active: null,
    instance: "127.0.0.1:9222/devtools/browser/1",
  };
}

describe("lean mode and instant motion", () => {
  test("LEAN_BLOCKED_PATTERNS matches media extensions on http/https with ports and never blocks scripts, APIs or query strings", () => {
    const matchers = LEAN_BLOCKED_PATTERNS.map((item) => new URLPattern(item.urlPattern));
    const blocked = (url: string) => matchers.some((matcher) => matcher.test(url));

    for (const url of [
      "https://cdn.example.com/hero.png",
      "https://cdn.example.com/hero.PNG?w=800#top",
      "http://127.0.0.1:8080/assets/font.woff2?v=2",
      "http://127.0.0.1:8080/assets/clip.MP4",
      "https://example.com/icon.ico",
      "https://example.com/photo.JPG",
    ]) {
      expect(blocked(url)).toBe(true);
    }

    for (const url of [
      "https://example.com/static/main.webpack.js",
      "https://example.com/static/feather.icons.min.js",
      "https://www.moviefone.com/api/cart.json",
      "https://shop.gifts.com/app.js",
      "https://example.com/site.webmanifest",
      "https://example.com/api/resize?name=avatar.png",
      "data:image/png;base64,iVBORw0KGgo=",
      "blob:https://example.com/abc.png",
    ]) {
      expect(blocked(url)).toBe(false);
    }
  });

  test("setLeanMode uses Ardia.setLeanMode when control socket exists, falls back to URLPatterns, manages lean lease and preserves unrelated blocks", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/tmp", "acw20-lean-"));
    const sockPath = path.join(tmpDir, SOCKET_FILE);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sockPath, () => { fs.chmodSync(sockPath, 0o600); resolve(); }));
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    let unsupportedEngine = false;
    let otherSessionHolds = false;
    const { ctx } = rig((method, params) => {
      calls.push({ method, params });
      if (method === "Ardia.setLeanMode") {
        if (unsupportedEngine) throw new CdpError("Ardia.setLeanMode", "'Ardia.setLeanMode' wasn't found", null, -32601);
        return { enabled: Boolean(params["enabled"]) || otherSessionHolds };
      }
      if (method === "Network.enable" || method === "Network.setBlockedURLs" || method === "Emulation.clearDeviceMetricsOverride") return {};
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      await setLeanMode(ctx.state, page, false);
      expect(calls.some((c) => c.method === "Network.setBlockedURLs")).toBe(false);

      const nonArdiaMode = await setLeanMode(ctx.state, page, true);
      expect(nonArdiaMode).toEqual({ mode: "network", active: true });
      expect(calls.some((c) => c.method === "Ardia.setLeanMode")).toBe(false);
      expect(page.overrides.get("Network.setBlockedURLs")).toEqual({ urlPatterns: LEAN_BLOCKED_PATTERNS.map((item) => ({ ...item })) });
      expect(ctx.state.leases.has("lean")).toBe(true);
      expect(ctx.state.leases.has("emulation")).toBe(false);

      await cmdSet(ctx, ["viewport", "reset"]);
      expect(ctx.state.leases.has("lean")).toBe(true);

      await setLeanMode(ctx.state, page, false);
      expect(page.overrides.has("Network.setBlockedURLs")).toBe(false);
      expect(ctx.state.leases.has("lean")).toBe(false);

      attachControlSocketDir(ctx.state, tmpDir);
      let recorded: Map<string, number | boolean> = new Map();
      const engineMode = await begin({ argv: ["set", "lean", "on"] }, async (metrics) => {
        const m = await setLeanMode(ctx.state, page, true);
        recorded = cleanMetrics(metrics.values);
        return m;
      });
      expect(engineMode).toEqual({ mode: "engine", active: true });
      expect(page.overrides.get("Ardia.setLeanMode")).toEqual({ enabled: true });
      expect(ctx.state.leases.has("lean")).toBe(true);
      expect(ctx.state.leases.has("emulation")).toBe(false);
      expect(recorded.get("lean_mode")).toBe(true);

      otherSessionHolds = true;
      const heldRes = await cmdSet(ctx, ["lean", "off"]);
      expect(heldRes.data).toEqual({ lean: true, mode: "engine", heldByOtherSession: true });
      expect(heldRes.text).toContain("another session still keeps lean mode on");
      expect(page.overrides.has("Ardia.setLeanMode")).toBe(false);
      expect(ctx.state.leases.has("lean")).toBe(false);
      otherSessionHolds = false;

      unsupportedEngine = true;
      const fallbackMode = await setLeanMode(ctx.state, page, true);
      expect(fallbackMode).toEqual({ mode: "network", active: true });
      expect(page.overrides.get("Network.setBlockedURLs")).toEqual({ urlPatterns: LEAN_BLOCKED_PATTERNS.map((item) => ({ ...item })) });
      expect(ctx.state.leases.has("lean")).toBe(true);
    } finally {
      cleanup();
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("setInstantMotion composes with set media in both orders, uses motion lease, and rolls back or reports CDP errors", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    let failMedia = false;
    let failAnim = false;
    const { ctx } = rig((method, params) => {
      calls.push({ method, params });
      if (method === "Animation.setPlaybackRate" && failAnim) throw new CdpError("Animation.setPlaybackRate", "boom");
      if (method === "Emulation.setEmulatedMedia" && failMedia) throw new CdpError("Emulation.setEmulatedMedia", "media boom");
      if (method === "Animation.enable" || method === "Animation.setPlaybackRate" || method === "Emulation.setEmulatedMedia") return {};
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      await cmdSet(ctx, ["media", "dark", "reduced-motion"]);
      expect(page.overrides.get("Emulation.setEmulatedMedia")).toEqual({
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });

      let recorded: Map<string, number | boolean> = new Map();
      await begin({ argv: ["set", "motion", "instant"] }, async (metrics) => {
        await cmdSet(ctx, ["motion", "instant"]);
        recorded = cleanMetrics(metrics.values);
      });
      expect(recorded.get("instant_motion")).toBe(true);
      expect(ctx.state.leases.has("motion")).toBe(true);
      expect(page.overrides.get("Animation.setPlaybackRate")).toEqual({ playbackRate: INSTANT_MOTION_RATE });

      await cmdSet(ctx, ["media", "light"]);
      expect(page.overrides.get("Emulation.setEmulatedMedia")).toEqual({
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });

      failAnim = true;
      await expect(setInstantMotion(ctx.state, page, false)).rejects.toBeInstanceOf(BrowseError);
      expect(page.overrides.has("Animation.setPlaybackRate")).toBe(true);
      expect(ctx.state.leases.has("motion")).toBe(true);
      failAnim = false;

      await setInstantMotion(ctx.state, page, false);
      expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
      expect(ctx.state.leases.has("motion")).toBe(false);
      expect(page.overrides.get("Emulation.setEmulatedMedia")).toEqual({
        features: [{ name: "prefers-color-scheme", value: "light" }],
      });

      await cmdSet(ctx, ["media", "dark", "reduced-motion"]);
      await setInstantMotion(ctx.state, page, true);
      await setInstantMotion(ctx.state, page, false);
      expect(page.overrides.get("Emulation.setEmulatedMedia")).toEqual({
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });

      calls.length = 0;
      failMedia = true;
      await expect(setInstantMotion(ctx.state, page, true)).rejects.toBeInstanceOf(BrowseError);
      expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
      expect(ctx.state.leases.has("motion")).toBe(false);
      const playbackCalls = calls.filter((c) => c.method === "Animation.setPlaybackRate").map((c) => c.params["playbackRate"]);
      expect(playbackCalls).toEqual([INSTANT_MOTION_RATE, 1]);
      failMedia = false;

      calls.length = 0;
      const ac = new AbortController();
      await withSignal(ac.signal, async () => {
        const origSend = page.send.bind(page);
        page.send = (async (method: string, params?: Record<string, unknown> | null, opts?: Record<string, unknown>) => {
          if (method === "Emulation.setEmulatedMedia") {
            ac.abort();
            throw new Cancelled();
          }
          return await origSend(method, params ?? null, opts);
        }) as typeof page.send;
        try {
          await expect(setInstantMotion(ctx.state, page, true)).rejects.toBeInstanceOf(Cancelled);
        } finally {
          page.send = origSend;
        }
      });
      expect(calls.filter((c) => c.method === "Animation.setPlaybackRate").map((c) => c.params["playbackRate"])).toEqual([INSTANT_MOTION_RATE, 1]);
      expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
      expect(ctx.state.leases.has("motion")).toBe(false);

      await expect(cmdSet(ctx, ["motion", "bogus"])).rejects.toBeInstanceOf(Usage);
      await expect(cmdSet(ctx, ["lean", "bogus"])).rejects.toBeInstanceOf(Usage);
    } finally {
      cleanup();
    }
  });

  test("open --here and scoped borrowed open reject --lean and --instant-motion", async () => {
    const { ctx } = rig(() => ({}));
    try {
      await expect(cmdOpen(ctx, ["--here", "--lean", "https://example.com"])).rejects.toBeInstanceOf(Usage);
      await expect(cmdOpen(ctx, ["--here", "--instant-motion", "https://example.com"])).rejects.toBeInstanceOf(Usage);

      const page = await ctx.state.page();
      ctx.state.attached = page.targetId;
      ctx.state.opened.delete(page.targetId);
      await targetScope.run(page.targetId, async () => {
        await expect(cmdOpen(ctx, ["--lean"])).rejects.toBeInstanceOf(BrowseError);
        await expect(cmdOpen(ctx, ["--instant-motion"])).rejects.toBeInstanceOf(BrowseError);
      });
    } finally {
      cleanup();
    }
  });

  test("metrics pipeline, plugin guard, and Page.restoreSetup support lean mode and instant motion", async () => {
    expect(isMetricFlag("lean_mode")).toBe(true);
    expect(isMetricFlag("instant_motion")).toBe(true);
    const sample = new Map<string, boolean>([["lean_mode", true], ["instant_motion", true]]);
    expect(cleanAnswerMetrics(sample).get("lean_mode")).toBe(true);
    expect(cleanAnswerMetrics(sample).get("instant_motion")).toBe(true);
    expect(cleanTelemetryMetrics(sample).get("lean_mode")).toBe(true);
    expect(cleanTelemetryMetrics(sample).get("instant_motion")).toBe(true);

    expect(pluginVerdict(["open", "--lean", "--read", "https://example.com"])).toEqual({
      allowed: false,
      why: "`open --read`",
      nested: true,
    });
    expect(pluginVerdict(["open", "--instant-motion", "--read", "https://example.com"])).toEqual({
      allowed: false,
      why: "`open --read`",
      nested: true,
    });

    const sent: string[] = [];
    const { ctx } = rig((method) => {
      sent.push(method);
      return {};
    });
    try {
      const page = await ctx.state.page();
      page.overrides.set("Ardia.setLeanMode", { enabled: true });
      page.overrides.set("Network.setBlockedURLs", { urlPatterns: LEAN_BLOCKED_PATTERNS.map((item) => ({ ...item })) });
      page.overrides.set("Animation.setPlaybackRate", { playbackRate: INSTANT_MOTION_RATE });
      page.needsRestore = true;
      sent.length = 0;
      await page.restoreSetup();
      expect(sent).toContain("Ardia.setLeanMode");
      expect(sent).toContain("Network.enable");
      expect(sent).toContain("Network.setBlockedURLs");
      expect(sent).toContain("Animation.enable");
      expect(sent).toContain("Animation.setPlaybackRate");
    } finally {
      cleanup();
    }

    const partialSent: { method: string; params: Record<string, unknown> }[] = [];
    const { ctx: partialCtx } = rig((method, params) => {
      partialSent.push({ method, params });
      if (method === "Animation.setPlaybackRate") throw new CdpError("Animation.setPlaybackRate", "refused");
      return {};
    });
    try {
      const page = await partialCtx.state.page();
      page.userMediaFeatures = [{ name: "prefers-color-scheme", value: "dark" }];
      page.overrides.set("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: "reduce" },
        ],
      });
      page.overrides.set("Animation.setPlaybackRate", { playbackRate: INSTANT_MOTION_RATE });
      page.needsRestore = true;
      partialSent.length = 0;
      await expect(page.restoreSetup()).rejects.toBeInstanceOf(BrowseError);
      const mediaCall = partialSent.find((c) => c.method === "Emulation.setEmulatedMedia");
      expect(mediaCall?.params).toEqual({ features: [{ name: "prefers-color-scheme", value: "dark" }] });
      expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
    } finally {
      cleanup();
    }
  });
});
