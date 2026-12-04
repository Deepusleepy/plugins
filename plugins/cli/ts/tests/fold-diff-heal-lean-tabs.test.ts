import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { arrival } from "../src/browse/changes/observe.ts";
import { entry, foldSameOriginChrome, markRowChrome, type Row, type View } from "../src/browse/changes/report.ts";
import { Node } from "../src/browse/snapshot/tree.ts";
import { renderReport } from "../src/browse/changes/text.ts";
import { shownOf } from "../src/browse/changes/views.ts";
import { rebound } from "../src/browse/commands/batch.ts";
import { cmdOpen } from "../src/browse/commands/core.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import * as commandsIndex from "../src/browse/commands/index.ts";
import { cmdSnapshot } from "../src/browse/commands/snapshot.ts";
import { cmdTab } from "../src/browse/commands/tabs.ts";
import { BrowseError, StaleRef } from "../src/browse/daemon-errors.ts";
import { Result } from "../src/browse/daemon/render.ts";
import { begin } from "../src/browse/metrics.ts";
import { cmdScript } from "../src/browse/script/script.ts";
import { COMMAND_FLAGS } from "../src/browse/tables.ts";
import type { Page } from "../src/browse/state/page.ts";
import { SOCKET_FILE } from "../src/browse/daemon/announce.ts";
import { cleanup, emit, rig } from "./m3/capture-helpers.ts";

const socketDirs: { dir: string; server: net.Server }[] = [];

afterEach(() => {
  cleanup();
  for (const { dir, server } of socketDirs.splice(0)) {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function withControlSocket(state: { endpoint: unknown }): Promise<void> {
  const dir = fs.mkdtempSync(path.join("/tmp", "acw20-lean-"));
  const server = net.createServer();
  const sockPath = path.join(dir, SOCKET_FILE);
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
  fs.chmodSync(sockPath, 0o600);
  socketDirs.push({ dir, server });
  Object.defineProperty(state, "dataDir", { value: dir, configurable: true });
  state.endpoint = { ws: "ws://127.0.0.1:9222/devtools/browser/1", source: "--port 9222", explicit: true, active: null, instance: "127.0.0.1:9222/devtools/browser/1" };
}

function listAxNodes(count: number, renameIndex = -1, renamedTo = "Updated"): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [
    { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["list1"], backendDOMNodeId: 1 },
    { nodeId: "list1", parentId: "root", role: { value: "list" }, childIds: Array.from({ length: count }, (_, i) => `item-${i}`), backendDOMNodeId: 2 },
  ];
  let bid = 10;
  for (let i = 0; i < count; i += 1) {
    const label = i === renameIndex ? renamedTo : `Open item number ${i + 1}`;
    nodes.push(
      { nodeId: `item-${i}`, parentId: "list1", role: { value: "listitem" }, childIds: [`link-${i}`], backendDOMNodeId: bid++ },
      { nodeId: `link-${i}`, parentId: `item-${i}`, role: { value: "link" }, name: { value: label }, childIds: [], backendDOMNodeId: bid++ },
    );
  }
  return nodes;
}

function splitListAxNodes(count: number, swapped = false): Record<string, unknown>[] {
  const half = Math.floor(count / 2);
  const order = Array.from({ length: count }, (_, i) => i);
  if (swapped && count >= 2) {
    const tmp = order[0]!;
    order[0] = order[half]!;
    order[half] = tmp;
  }
  const nodes: Record<string, unknown>[] = [
    { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["list1", "list2"], backendDOMNodeId: 1 },
    { nodeId: "list1", parentId: "root", role: { value: "list" }, childIds: order.slice(0, half).map((i) => `item-${i}`), backendDOMNodeId: 2 },
    { nodeId: "list2", parentId: "root", role: { value: "list" }, childIds: order.slice(half).map((i) => `item-${i}`), backendDOMNodeId: 3 },
  ];
  let bid = 10;
  for (let i = 0; i < count; i += 1) {
    const parent = order.indexOf(i) < half ? "list1" : "list2";
    nodes.push(
      { nodeId: `item-${i}`, parentId: parent, role: { value: "listitem" }, childIds: [`link-${i}`], backendDOMNodeId: bid++ },
      { nodeId: `link-${i}`, parentId: `item-${i}`, role: { value: "link" }, name: { value: `Open item number ${i + 1}` }, childIds: [], backendDOMNodeId: bid++ },
    );
  }
  return nodes;
}

describe("snapshot -i --fold auto-diff composition", () => {
  test("remembers interactive fold scope, emits compact auto-diff on repeat or tiny change, falls back when group boundaries or group membership change, honors --full, and isolates scopes", async () => {
    let renameIndex = -1;
    let split = false;
    let swapped = false;
    const { ctx } = rig((method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: split ? splitListAxNodes(8, swapped) : listAxNodes(8, renameIndex, "Open item renamed") };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: null } };
      return undefined;
    });

    ctx.state.commandsRun = 1;
    const first = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(first.text).toContain("8× link");
    expect((first.data as Record<string, unknown>)["diff"]).toBeUndefined();

    ctx.state.commandsRun = 2;
    const second = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(second.text).toContain("snapshot -i --fold (no changes since your snapshot 1 command ago");
    expect(second.text).toContain("`snapshot -i --fold --full` lists everything");
    expect((second.text ?? "").length).toBeLessThan((first.text ?? "").length);
    expect((second.data as Record<string, unknown>)["diff"]).toBeDefined();

    split = true;
    ctx.state.commandsRun = 3;
    const regrouped = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(regrouped.text).toContain("4× link");
    expect((regrouped.data as Record<string, unknown>)["diff"]).toBeUndefined();

    swapped = true;
    ctx.state.commandsRun = 4;
    const movedBetweenGroups = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(movedBetweenGroups.text).toContain("4× link");
    expect((movedBetweenGroups.data as Record<string, unknown>)["diff"]).toBeUndefined();

    swapped = false;
    split = false;
    ctx.state.commandsRun = 5;
    await cmdSnapshot(ctx, ["-i", "--fold"]);

    renameIndex = 0;
    ctx.state.commandsRun = 6;
    const changed = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(changed.text).toContain("snapshot -i --fold (changes since your snapshot 1 command ago");
    expect(changed.text).toContain("Open item renamed");
    expect((changed.text ?? "").length).toBeLessThan((first.text ?? "").length);

    ctx.state.commandsRun = 7;
    const fullCtx = new Ctx(ctx.state, { ...ctx.options, full: true }, ctx.cwd, ctx.env, null, "snapshot");
    const fullFold = await cmdSnapshot(fullCtx, ["-i", "--fold"]);
    expect(fullFold.text).toContain("8× link");
    expect((fullFold.data as Record<string, unknown>)["diff"]).toBeUndefined();

    ctx.state.commandsRun = 8;
    const plainInteractive = await cmdSnapshot(ctx, ["-i"]);
    expect(plainInteractive.text).not.toContain("snapshot -i --fold (");
    expect((plainInteractive.data as Record<string, unknown>)["diff"]).toBeUndefined();

    ctx.state.commandsRun = 9;
    const nonInteractiveFold = await cmdSnapshot(ctx, ["--fold"]);
    expect(nonInteractiveFold.text).toContain("8× link");
    ctx.state.commandsRun = 10;
    const afterNonInteractive = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(afterNonInteractive.text).toContain("8× link");
    expect((afterNonInteractive.data as Record<string, unknown>)["diff"]).toBeUndefined();
  });
});

const LINK_NAMES: Readonly<Record<number, string>> = { 10: "Home", 11: "Products", 12: "Pricing", 13: "Docs", 15: "Privacy", 16: "Terms" };

function chromeLinkRow(ref: string, name: string): Row {
  return entry(0, new Node("link", name, "", new Map(), null, [], ref, null, `https://shop.example/${name}`), true);
}

describe("same-origin arrival chrome folding and detached-frame safety", () => {
  function chromeAxNodes(uniqueTitle: string | null, mainButtonsOnly = false): Record<string, unknown>[] {
    if (mainButtonsOnly) {
      return [
        { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["main"], backendDOMNodeId: 1 },
        { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b1", "b2", "b3", "b4"], backendDOMNodeId: 2 },
        { nodeId: "b1", parentId: "main", role: { value: "button" }, name: { value: "Back" }, childIds: [], backendDOMNodeId: 20 },
        { nodeId: "b2", parentId: "main", role: { value: "button" }, name: { value: "Save" }, childIds: [], backendDOMNodeId: 21 },
        { nodeId: "b3", parentId: "main", role: { value: "button" }, name: { value: "Continue" }, childIds: [], backendDOMNodeId: 22 },
        { nodeId: "b4", parentId: "main", role: { value: "button" }, name: { value: uniqueTitle ?? "Submit" }, childIds: [], backendDOMNodeId: 23 },
      ];
    }
    const childIds = uniqueTitle === null ? ["nav", "foot"] : ["nav", "main", "foot"];
    const nodes: Record<string, unknown>[] = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds, backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2", "h3", "h4"], backendDOMNodeId: 2 },
      { nodeId: "h1", parentId: "nav", role: { value: "link" }, name: { value: "Home" }, childIds: [], backendDOMNodeId: 10 },
      { nodeId: "h2", parentId: "nav", role: { value: "link" }, name: { value: "Products" }, childIds: [], backendDOMNodeId: 11 },
      { nodeId: "h3", parentId: "nav", role: { value: "link" }, name: { value: "Pricing" }, childIds: [], backendDOMNodeId: 12 },
      { nodeId: "h4", parentId: "nav", role: { value: "link" }, name: { value: "Docs" }, childIds: [], backendDOMNodeId: 13 },
      { nodeId: "foot", parentId: "root", role: { value: "contentinfo" }, childIds: ["f1", "f2"], backendDOMNodeId: 3 },
      { nodeId: "f1", parentId: "foot", role: { value: "link" }, name: { value: "Privacy" }, childIds: [], backendDOMNodeId: 15 },
      { nodeId: "f2", parentId: "foot", role: { value: "link" }, name: { value: "Terms" }, childIds: [], backendDOMNodeId: 16 },
    ];
    if (uniqueTitle !== null) {
      nodes.push(
        { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["mainBtn"], backendDOMNodeId: 4 },
        { nodeId: "mainBtn", parentId: "main", role: { value: "button" }, name: { value: uniqueTitle }, childIds: [], backendDOMNodeId: 14 },
      );
    }
    return nodes;
  }

  test("folds repeated navigation/footer chrome on same-origin new document, never folds main buttons, same-URL reopens, or all rows, and skips folded refs in markShown", async () => {
    let uniqueTitle: string | null = "Buy Gadget B";
    let mainButtonsOnly = false;
    let currentUrl = "https://shop.example/item-b";
    let currentLoader = "loader-2";
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "main", url: currentUrl, securityOrigin: "https://shop.example", loaderId: currentLoader },
            childFrames: [],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: chromeAxNodes(uniqueTitle, mainButtonsOnly) };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const name = LINK_NAMES[Number(String(args[0]?.objectId ?? "").replace("obj-", ""))];
        return { result: { value: String(params["functionDeclaration"]).includes("el.href") && name !== undefined ? `https://shop.example/${name}` : null } };
      }
      return undefined;
    });
    const page = await ctx.state.page();

    const priorEntries = [
      chromeLinkRow("e1", "Home"),
      chromeLinkRow("e2", "Products"),
      chromeLinkRow("e3", "Pricing"),
      chromeLinkRow("e4", "Docs"),
      markRowChrome({ ref: "e5", level: 0, role: "button", name: "Buy Gadget A", value: "", attrs: [], line: 'button "Buy Gadget A" [ref=e5]' }, false),
      chromeLinkRow("e6", "Privacy"),
      chromeLinkRow("e7", "Terms"),
    ];
    const sameOriginPrior: View = { target: page.targetId, loader: "loader-1", url: "https://shop.example/item-a", title: "Item A", entries: priorEntries, containers: new Set() };
    const report = await arrival(ctx, page, sameOriginPrior.url, sameOriginPrior);
    expect(report).not.toBeNull();
    expect(report!.document).toBe("new");
    expect(report!.url).toBeNull();
    expect(report!.chromePrefix).toBe(4);
    expect(report!.chromeSuffix).toBe(2);
    const rendered = renderReport(report!);
    expect(rendered).toContain("new document, 7 interactive nodes:");
    expect(rendered).toContain("+ 6 unchanged site header/footer refs");
    expect(rendered).toContain("Buy Gadget B");
    expect(rendered).not.toContain('link "Home"');
    expect(rendered).not.toContain('link "Terms"');
    const shown = shownOf(ctx.state);
    expect(shown.size).toBe(1);

    mainButtonsOnly = true;
    currentUrl = "https://shop.example/step-2";
    currentLoader = "loader-main";
    await page.refreshFrames(true);
    const mainPrior: View = {
      target: page.targetId,
      loader: "loader-1",
      url: "https://shop.example/step-1",
      title: "Step 1",
      entries: [
        markRowChrome({ ref: "e1", level: 0, role: "button", name: "Back", value: "", attrs: [], line: 'button "Back" [ref=e1]' }, false),
        markRowChrome({ ref: "e2", level: 0, role: "button", name: "Save", value: "", attrs: [], line: 'button "Save" [ref=e2]' }, false),
        markRowChrome({ ref: "e3", level: 0, role: "button", name: "Continue", value: "", attrs: [], line: 'button "Continue" [ref=e3]' }, false),
        markRowChrome({ ref: "e4", level: 0, role: "button", name: "Review", value: "", attrs: [], line: 'button "Review" [ref=e4]' }, false),
      ],
      containers: new Set(),
    };
    const mainReport = await arrival(ctx, page, mainPrior.url, mainPrior);
    expect(mainReport?.chromePrefix).toBeUndefined();
    expect(mainReport?.chromeSuffix).toBeUndefined();
    mainButtonsOnly = false;

    currentUrl = "https://shop.example/item-a";
    currentLoader = "loader-3";
    await page.refreshFrames(true);
    const sameUrlReport = await arrival(ctx, page, sameOriginPrior.url, sameOriginPrior);
    expect(sameUrlReport?.chromePrefix).toBeUndefined();
    expect(sameUrlReport?.chromeSuffix).toBeUndefined();

    currentUrl = "https://shop.example/chrome-only";
    currentLoader = "loader-4";
    uniqueTitle = null;
    await page.refreshFrames(true);
    const allFolded = await arrival(ctx, page, sameOriginPrior.url, sameOriginPrior);
    expect(allFolded?.chromePrefix).toBeUndefined();
    expect(allFolded?.chromeSuffix).toBeUndefined();

    currentUrl = "https://shop.example/item-b";
    currentLoader = "loader-2";
    uniqueTitle = "Buy Gadget B";
    await page.refreshFrames(true);
    const crossOriginPrior: View = { ...sameOriginPrior, url: "https://other.example/item-a" };
    const cross = await arrival(ctx, page, crossOriginPrior.url, crossOriginPrior);
    expect(cross?.chromePrefix).toBeUndefined();
    expect(cross?.chromeSuffix).toBeUndefined();

    const sameLoaderPrior: View = { ...sameOriginPrior, loader: "loader-2" };
    const sameDoc = await arrival(ctx, page, sameLoaderPrior.url, sameLoaderPrior);
    expect(sameDoc?.chromePrefix).toBeUndefined();
    expect(sameDoc?.chromeSuffix).toBeUndefined();

    expect(foldSameOriginChrome(crossOriginPrior, priorEntries, currentUrl)).toEqual({ chromePrefix: 0, chromeSuffix: 0 });
  });

  test("cmdOpen does not fail with frame_gone when a previously chosen child frame disappears", async () => {
    let url = "https://shop.example/a";
    let loader = "L1";
    let navPage: Page | null = null;
    const { ctx } = rig((method, params) => {
      if (method === "Page.navigate") {
        url = String(params?.["url"] ?? url);
        loader = "L2";
        queueMicrotask(() => {
          if (navPage !== null) {
            emit(ctx.state, navPage, "Page.frameNavigated", { frame: { id: "main", url, securityOrigin: "https://shop.example", loaderId: loader } });
            emit(ctx.state, navPage, "Page.lifecycleEvent", { frameId: "main", loaderId: loader, name: "load" });
          }
        });
        return { loaderId: loader };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main", url, securityOrigin: "https://shop.example", loaderId: loader }, childFrames: [] } };
      }
      if (method === "Runtime.callFunctionOn") return { result: { value: "complete" } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [{ nodeId: "root", role: { value: "RootWebArea" }, childIds: [], backendDOMNodeId: 1 }] };
      return {};
    });
    const page = await ctx.state.page();
    navPage = page;
    ctx.state.frames.set(page.targetId, "gone-iframe");
    ctx.state.views.set(page.targetId, { target: page.targetId, loader: "L1", url, title: "A", entries: [], containers: new Set() });

    const noChangesCtx = new Ctx(ctx.state, { ...ctx.options, no_changes: true }, ctx.cwd, ctx.env, null, "open");
    const res = await cmdOpen(noChangesCtx, ["https://shop.example/b"]);
    expect((res.data as Record<string, unknown>)["url"]).toBe("https://shop.example/b");
  });
});

describe("lean and instantMotion on tab new, page.goto, and openTab", () => {
  test("cmdTab rejects --lean/--instant-motion on non-new before connecting, cleans up failed tab new, and keeps ctx.options clean", async () => {
    expect(COMMAND_FLAGS["tab"]).toContain("--lean");
    expect(COMMAND_FLAGS["tab"]).toContain("--instant-motion");

    let connectCalled = false;
    const { browser, ctx } = rig((method) => {
      if (method === "Target.createTarget") return { targetId: "T-lean" };
      if (method === "Target.attachToTarget") return { sessionId: "S-lean" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F-lean", url: "about:blank", securityOrigin: "null" }, childFrames: [] } };
      return {};
    });
    await withControlSocket(ctx.state);
    const origConnect = ctx.state.connect.bind(ctx.state);
    ctx.state.connect = async () => {
      connectCalled = true;
      return origConnect();
    };
    await expect(cmdTab(ctx, ["list", "--lean"])).rejects.toThrow("--lean and --instant-motion only apply to `tab new`");
    await expect(cmdTab(ctx, ["active", "--instant-motion"])).rejects.toThrow("--lean and --instant-motion only apply to `tab new`");
    expect(connectCalled).toBe(false);

    const res = await cmdTab(ctx, ["new", "--lean", "--instant-motion"]);
    expect((res.data as Record<string, unknown>)["targetId"]).toBe("T-lean");
    expect(ctx.options["lean"]).toBeUndefined();
    expect(ctx.options["instant_motion"]).toBeUndefined();
    const methods = browser.sent.map((entry) => entry.method);
    expect(methods).toContain("Ardia.setLeanMode");
    expect(methods).toContain("Animation.setPlaybackRate");
    expect(methods).toContain("Emulation.setEmulatedMedia");

    const closedTargets: string[] = [];
    const { ctx: failCtx } = rig((method, params) => {
      if (method === "Target.createTarget") return { targetId: "T-fail" };
      if (method === "Target.attachToTarget") return { sessionId: "S-fail" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F-fail", url: "about:blank", securityOrigin: "null" }, childFrames: [] } };
      if (method === "Animation.setPlaybackRate") throw new BrowseError("motion refused");
      if (method === "Target.closeTarget") {
        closedTargets.push(String(params?.["targetId"] ?? ""));
        return { success: true };
      }
      return {};
    });
    failCtx.state.current = null;
    failCtx.state.hadTab = false;
    await expect(cmdTab(failCtx, ["new", "--instant-motion"])).rejects.toThrow("motion refused");
    expect(closedTargets).toEqual(["T-fail"]);
    expect(failCtx.state.current).toBeNull();
    expect(failCtx.state.hadTab).toBe(false);
  });

  test("cmdScript openTab puts url after -- and isolates lean/instantMotion per tab; page.goto forwards flags before --", async () => {
    const liveTargets = new Set<string>(["TARGET"]);
    let createdCount = 0;
    let navLoader: string | null = null;
    const navigatedUrls: string[] = [];
    const { browser, ctx } = rig((method, params) => {
      if (method === "Target.createTarget") {
        createdCount += 1;
        navLoader = null;
        const targetId = `T-par-${createdCount}`;
        liveTargets.add(targetId);
        return { targetId };
      }
      if (method === "Target.getTargets") {
        return { targetInfos: [...liveTargets].map((targetId) => ({ targetId, type: "page", url: "about:blank", title: "" })) };
      }
      if (method === "Target.attachToTarget") return { sessionId: `S-par-${createdCount}` };
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: `F-par-${createdCount}`, url: navigatedUrls.at(-1) ?? "about:blank", securityOrigin: "null", ...(navLoader ? { loaderId: navLoader } : {}) },
            childFrames: [],
          },
        };
      }
      if (method === "Page.navigate") {
        const navUrl = String(params?.["url"] ?? "");
        navigatedUrls.push(navUrl);
        navLoader = `L-${createdCount}`;
        const sid = `S-par-${createdCount}`;
        const fid = `F-par-${createdCount}`;
        const lid = navLoader;
        queueMicrotask(() => {
          ctx.state.onEvent("Page.frameNavigated", { frame: { id: fid, url: navUrl, securityOrigin: "null", loaderId: lid } }, sid);
          ctx.state.onEvent("Page.lifecycleEvent", { frameId: fid, loaderId: lid, name: "load" }, sid);
        });
        return { loaderId: navLoader };
      }
      if (method === "Runtime.callFunctionOn") return { result: { value: "complete" } };
      if (method === "Target.closeTarget") {
        liveTargets.delete(String(params?.["targetId"] ?? ""));
        return { success: true };
      }
      return {};
    });

    await withControlSocket(ctx.state);
    const gotoArgs: string[][] = [];
    const origDispatch = commandsIndex.dispatch;
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (sub: Ctx, name: string, argv: string[]) => {
      if (name === "open") {
        gotoArgs.push([...argv]);
        return new Result({ url: argv[argv.length - 1] ?? "", title: "OK" }, "✓ OK");
      }
      return origDispatch(sub, name, argv);
    });

    try {
      const code = [
        "const t1 = await openTab(null, { lean: true, instantMotion: true });",
        "const t2 = await openTab(null);",
        'const t3 = await openTab("--lean");',
        'await page.goto("https://shop.example/a", { lean: true, instantMotion: true });',
        'await page.goto("--show", { lean: true });',
        "await t1.close();",
        "await t2.close();",
        "await t3.close();",
        "return { ok: true };",
      ].join(" ");
      const scriptCtx = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script");
      const res = await cmdScript(scriptCtx, []);
      expect((res.data as Record<string, unknown>)["value"]).toEqual({ ok: true });
      expect(ctx.options["lean"]).toBeUndefined();
      expect(ctx.options["instant_motion"]).toBeUndefined();
      expect(navigatedUrls).toEqual(["https://--lean"]);
      expect(gotoArgs).toEqual([
        ["--lean", "--instant-motion", "--", "https://shop.example/a"],
        ["--lean", "--", "--show"],
      ]);
      const leanCalls = browser.sent.filter((entry) => entry.method === "Ardia.setLeanMode");
      const motionCalls = browser.sent.filter((entry) => entry.method === "Animation.setPlaybackRate");
      expect(leanCalls.length).toBe(1);
      expect(motionCalls.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("script StaleRef.successor auto-healing and rebound coverage", () => {
  test("rebound updates --within and --within= without touching literal values or post--- args", () => {
    expect(rebound(["click", "Save", "--within", "@e1"], "e1", "e9")).toEqual(["click", "Save", "--within", "@e9"]);
    expect(rebound(["click", "Save", "--within=@e1"], "e1", "e9")).toEqual(["click", "Save", "--within=@e9"]);
    expect(rebound(["edit-cell", "@e1", "--within=@e1"], "e1", "e9")).toEqual(["edit-cell", "@e9", "--within=@e1"]);
    expect(rebound(["edit-cell", "@e2", "--within=@e1"], "e1", "e9")).toBeNull();
    expect(rebound(["click", "--", "@e1"], "e1", "e9")).toEqual(["click", "--", "@e9"]);
    expect(rebound(["fill", "@e2", "@e1"], "e1", "e9")).toBeNull();
  });

  test("answerCall auto-heals unique same-scope StaleRef.successor (including --within), surfaces swap in text/error, abandons intermediate flow step, and caps retries", async () => {
    const { ctx } = rig();
    const calls: string[][] = [];
    const flowEnded: { ok: boolean }[] = [];
    let abandoned = 0;
    let mode: "heal" | "within" | "failAfterHeal" | "null" | "loop" = "heal";
    let loopCount = 0;

    const origBegin = commandsIndex.hooks.begin;
    const origEnd = commandsIndex.hooks.end;
    const origAbandon = commandsIndex.hooks.abandon;
    commandsIndex.hooks.begin = async () => ({ id: 1 });
    commandsIndex.hooks.end = async (_sub, _step, error) => {
      flowEnded.push({ ok: error === null });
    };
    commandsIndex.hooks.abandon = () => {
      abandoned += 1;
    };

    const origDispatch = commandsIndex.dispatch;
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (sub: Ctx, name: string, argv: string[]) => {
      if (name === "click") {
        calls.push([...argv]);
        const runClick = async () => {
          if (mode === "heal") {
            if (argv.includes("@e1")) {
              const err = new StaleRef("e1", 'button "Save" is now @e9');
              err.successor = "e9";
              throw err;
            }
            return new Result({ clicked: argv[0] }, `✓ Clicked ${argv[0]}`);
          }
          if (mode === "within") {
            if (argv.includes("@e1")) {
              const err = new StaleRef("e1", 'dialog "Confirm" is now @e7');
              err.successor = "e7";
              throw err;
            }
            return new Result({ clicked: argv.join(" ") }, "✓ Clicked Save");
          }
          if (mode === "failAfterHeal") {
            if (argv[0] === "@e1") {
              const err = new StaleRef("e1", 'button "Save" is now @e9');
              err.successor = "e9";
              throw err;
            }
            throw new BrowseError("covered by modal on @e9", null, "covered");
          }
          if (mode === "null") {
            throw new StaleRef("e2", "2 buttons match");
          }
          loopCount += 1;
          const err = new StaleRef(`e${loopCount}`, `moved to @e${loopCount + 1}`);
          err.successor = `e${loopCount + 1}`;
          throw err;
        };
        const step = await commandsIndex.hooks.begin!(sub, name, argv);
        try {
          const out = await runClick();
          await commandsIndex.hooks.end!(sub, step, null);
          return out;
        } catch (error) {
          const willHeal = sub.options["will_heal_stale_ref"] as ((err: StaleRef) => boolean) | undefined;
          const healing = error instanceof StaleRef && typeof willHeal === "function" && willHeal(error);
          if (error instanceof BrowseError && !healing) await commandsIndex.hooks.end!(sub, step, error);
          else commandsIndex.hooks.abandon!(sub, step);
          throw error;
        }
      }
      return origDispatch(sub, name, argv);
    });

    try {
      let healedFlag: unknown = false;
      await begin({ argv: ["script"], telemetry: true }, async (m) => {
        const s1 = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'await page.click("@e1"); return "done";', "script");
        const ok = await cmdScript(s1, []);
        expect((ok.data as Record<string, unknown>)["value"]).toBe("done");
        expect((ok.data as Record<string, unknown>)["healed"]).toEqual(["@e1→@e9"]);
        expect(ok.text).toContain("↻ @e1→@e9");
        expect(ok.text).toContain("done");
        healedFlag = m.values.get("followed_redrawn_ref");
      });
      expect(healedFlag).toBe(true);
      expect(calls).toEqual([["@e1"], ["@e9"]]);
      expect(abandoned).toBe(1);
      expect(flowEnded).toEqual([{ ok: true }]);

      calls.length = 0;
      const beforeAbandoned = abandoned;
      const beforeEnded = flowEnded.length;
      const sAfterDashes = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'try { await browse("click", "--", "@e1"); return "ok"; } catch (e) { return e.code; }', "script");
      const afterDashesRes = await cmdScript(sAfterDashes, []);
      expect((afterDashesRes.data as Record<string, unknown>)["value"]).toBe("ok");
      expect(calls).toEqual([["--", "@e1"], ["--", "@e9"]]);
      expect(abandoned).toBe(beforeAbandoned + 1);
      expect(flowEnded.length).toBe(beforeEnded + 1);
      expect(flowEnded.at(-1)).toEqual({ ok: true });

      calls.length = 0;
      mode = "within";
      const sWithin = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'return await page.click("Save", { within: "@e1" })', "script");
      const withinRes = await cmdScript(sWithin, []);
      expect((withinRes.data as Record<string, unknown>)["value"]).toBe("↻ @e1→@e7\n✓ Clicked Save");
      expect(calls).toEqual([["Save", "--within", "@e1"], ["Save", "--within", "@e7"]]);

      calls.length = 0;
      mode = "failAfterHeal";
      const sFail = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'try { await page.click("@e1"); return "ok"; } catch (e) { return e.message; }', "script");
      const failRes = await cmdScript(sFail, []);
      expect(String((failRes.data as Record<string, unknown>)["value"])).toContain("↻ @e1→@e9");
      expect(String((failRes.data as Record<string, unknown>)["value"])).toContain("covered by modal on @e9");

      calls.length = 0;
      mode = "null";
      const s2 = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'try { await page.click("@e2"); return "ok"; } catch (e) { return e.code; }', "script");
      const errRes = await cmdScript(s2, []);
      expect((errRes.data as Record<string, unknown>)["value"]).toBe("stale_ref");
      expect(calls).toEqual([["@e2"]]);

      calls.length = 0;
      mode = "loop";
      loopCount = 0;
      const s3 = new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, 'try { await page.click("@e1"); return "ok"; } catch (e) { return e.code; }', "script");
      const capRes = await cmdScript(s3, []);
      expect((capRes.data as Record<string, unknown>)["value"]).toBe("stale_ref");
      expect(calls.length).toBe(5);
    } finally {
      spy.mockRestore();
      if (origBegin !== undefined) commandsIndex.hooks.begin = origBegin;
      else delete commandsIndex.hooks.begin;
      if (origEnd !== undefined) commandsIndex.hooks.end = origEnd;
      else delete commandsIndex.hooks.end;
      if (origAbandon !== undefined) commandsIndex.hooks.abandon = origAbandon;
      else delete commandsIndex.hooks.abandon;
    }
  });
});

describe("edge-case regressions", () => {
  test("navigation inside main content and unmarked rows are never folded as site chrome", async () => {
    const checkoutNavNodes = (stepLabel: string): Record<string, unknown>[] => [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["main"], backendDOMNodeId: 1 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["steps", "cta"], backendDOMNodeId: 2 },
      { nodeId: "steps", parentId: "main", role: { value: "navigation" }, childIds: ["s1", "s2", "s3"], backendDOMNodeId: 3 },
      { nodeId: "s1", parentId: "steps", role: { value: "button" }, name: { value: "Cart" }, childIds: [], backendDOMNodeId: 10 },
      { nodeId: "s2", parentId: "steps", role: { value: "button" }, name: { value: "Delivery" }, childIds: [], backendDOMNodeId: 11 },
      { nodeId: "s3", parentId: "steps", role: { value: "button" }, name: { value: "Payment" }, childIds: [], backendDOMNodeId: 12 },
      { nodeId: "cta", parentId: "main", role: { value: "button" }, name: { value: stepLabel }, childIds: [], backendDOMNodeId: 13 },
    ];
    let currentUrl = "https://shop.example/checkout/step-1";
    let currentLoader = "loader-c1";
    let ctaLabel = "Continue to Delivery";
    const { ctx } = rig((method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main", url: currentUrl, securityOrigin: "https://shop.example", loaderId: currentLoader }, childFrames: [] } };
      }
      if (method === "Accessibility.getFullAXTree") return { nodes: checkoutNavNodes(ctaLabel) };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: null } };
      return undefined;
    });
    const page = await ctx.state.page();
    await arrival(ctx, page, "", null);
    const prior = (ctx.state.views.get(page.targetId) as View | undefined) ?? null;
    expect(prior).not.toBeNull();

    currentUrl = "https://shop.example/checkout/step-2";
    currentLoader = "loader-c2";
    ctaLabel = "Continue to Payment";
    await page.refreshFrames(true);
    const nextReport = await arrival(ctx, page, "https://shop.example/checkout/step-1", prior);
    expect(nextReport?.chromePrefix).toBeUndefined();
    expect(nextReport?.chromeSuffix).toBeUndefined();
    const rendered = renderReport(nextReport!);
    expect(rendered).toContain("Cart");
    expect(rendered).toContain("Delivery");
    expect(rendered).toContain("Payment");

    const unmarked = [
      { ref: "e1", level: 0, role: "link", name: "Home", value: "", attrs: [], line: 'link "Home" [ref=e1]' },
      { ref: "e2", level: 0, role: "link", name: "About", value: "", attrs: [], line: 'link "About" [ref=e2]' },
      { ref: "e3", level: 0, role: "link", name: "Pricing", value: "", attrs: [], line: 'link "Pricing" [ref=e3]' },
      { ref: "e4", level: 0, role: "button", name: "Action", value: "", attrs: [], line: 'button "Action" [ref=e4]' },
    ];
    const priorUnmarked: View = { target: "T", loader: "L1", url: "https://shop.example/a", title: "A", entries: unmarked, containers: new Set() };
    expect(foldSameOriginChrome(priorUnmarked, unmarked, "https://shop.example/b")).toEqual({ chromePrefix: 0, chromeSuffix: 0 });
  });

  test("snapshot -i --fold keeps compact auto-diff when a control is added above a folded group", async () => {
    let showUndo = false;
    const { ctx } = rig((method) => {
      if (method === "Accessibility.getFullAXTree") {
        const list = listAxNodes(8);
        if (!showUndo) return { nodes: list };
        const root = { ...(list[0] as Record<string, unknown>), childIds: ["undo", "list1"] };
        const undo = { nodeId: "undo", parentId: "root", role: { value: "button" }, name: { value: "Undo" }, childIds: [], backendDOMNodeId: 999 };
        return { nodes: [root, undo, ...list.slice(1)] };
      }
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: null } };
      return undefined;
    });
    ctx.state.commandsRun = 1;
    const first = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(first.text).toContain("8× link");

    showUndo = true;
    ctx.state.commandsRun = 2;
    const second = await cmdSnapshot(ctx, ["-i", "--fold"]);
    expect(second.text).toContain("snapshot -i --fold (changes since your snapshot 1 command ago");
    expect(second.text).toContain('button "Undo"');
    expect((second.data as Record<string, unknown>)["diff"]).toBeDefined();
  });

  test("rebound handles --within across all scoped commands without mutating fill literal values", () => {
    expect(rebound(["fill", "--within=@e1", "@e2", "hello"], "e1", "e9")).toEqual(["fill", "--within=@e9", "@e2", "hello"]);
    expect(rebound(["fill", "--within=@e1", "@e2", "hello"], "e2", "e8")).toEqual(["fill", "--within=@e1", "@e8", "hello"]);
    expect(rebound(["fill", "--within", "@e1", "@e2", "hello"], "e1", "e9")).toEqual(["fill", "--within", "@e9", "@e2", "hello"]);
    expect(rebound(["fill", "--within", "@e1", "@e2", "hello"], "e2", "e8")).toEqual(["fill", "--within", "@e1", "@e8", "hello"]);
    expect(rebound(["fill", "@e1", "--within=@e1"], "e1", "e9")).toEqual(["fill", "@e9", "--within=@e1"]);
    expect(rebound(["fill", "-s", "@e1", "--within=@e1"], "e1", "e9")).toEqual(["fill", "-s", "@e9", "--within=@e1"]);
    expect(rebound(["fill", "--within=@e1", "-s", "@e2", "--within=@e1"], "e1", "e9")).toEqual(["fill", "--within=@e9", "-s", "@e2", "--within=@e1"]);
    expect(rebound(["fill", "@e1", "hello", "--within=@e1"], "e1", "e9")).toEqual(["fill", "@e9", "hello", "--within=@e9"]);
    expect(rebound(["focus", "--within", "@e1", "@e2"], "e1", "e9")).toEqual(["focus", "--within", "@e9", "@e2"]);
    expect(rebound(["focus", "--within=@e1", "@e2"], "e2", "e8")).toEqual(["focus", "--within=@e1", "@e8"]);
    expect(rebound(["type", "--within", "@e1", "@e2", "--within=@e1"], "e1", "e9")).toEqual(["type", "--within", "@e9", "@e2", "--within=@e1"]);
    expect(rebound(["check", "--within=@e1", "@e2"], "e1", "e9")).toEqual(["check", "--within=@e9", "@e2"]);
    expect(rebound(["uncheck", "--within", "@e1", "@e2"], "e1", "e9")).toEqual(["uncheck", "--within", "@e9", "@e2"]);
    expect(rebound(["select", "--within", "@e1", "@e2", "US"], "e1", "e9")).toEqual(["select", "--within", "@e9", "@e2", "US"]);
    expect(rebound(["find", "role", "button", "click", "--within", "@e1"], "e1", "e9")).toEqual(["find", "role", "button", "click", "--within", "@e9"]);
  });

  test("failed background openTab and failed plain tab new roll back hadTab and created tab without harming parallel tabs", async () => {
    let created = 0;
    const closed: string[] = [];
    const { ctx } = rig((method, params) => {
      if (method === "Target.createTarget") {
        created += 1;
        return { targetId: `T-RB-${created}` };
      }
      if (method === "Target.closeTarget") {
        closed.push(String(params?.["targetId"] ?? ""));
        return { success: true };
      }
      if (method === "Animation.setPlaybackRate") {
        throw new BrowseError("animation setup failed", null, "cdp_error");
      }
      if (method === "Page.navigate" && String(params?.["url"] ?? "").includes("fail.example")) {
        return { frameId: "main", loaderId: "L-FAIL", errorText: "net::ERR_NAME_NOT_RESOLVED" };
      }
      if (method === "Runtime.evaluate") return { result: { value: "OK" } };
      return undefined;
    });
    ctx.state.current = null;
    ctx.state.hadTab = false;
    ctx.state.opened.clear();
    ctx.state.created.clear();

    const bgFail = new Ctx(
      ctx.state,
      ctx.options,
      ctx.cwd,
      ctx.env,
      'try { await openTab(null, { background: true, instantMotion: true }); return "ok"; } catch (e) { return e.code || e.message; }',
      "script",
    );
    const bgRes = await cmdScript(bgFail, []);
    expect(String((bgRes.data as Record<string, unknown>)["value"])).not.toBe("ok");
    expect(closed).toContain("T-RB-1");
    expect(ctx.state.current).toBeNull();
    expect(ctx.state.hadTab).toBe(false);
    await expect(ctx.state.page()).rejects.toMatchObject({ code: "no_session_tab" });

    await expect(cmdTab(ctx, ["new", "https://fail.example/"])).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(closed).toContain("T-RB-2");
    expect(ctx.state.current).toBeNull();
    expect(ctx.state.hadTab).toBe(false);
    expect(ctx.state.opened.size).toBe(0);
    await expect(ctx.state.page()).rejects.toMatchObject({ code: "no_session_tab" });

    const mixed = new Ctx(
      ctx.state,
      ctx.options,
      ctx.cwd,
      ctx.env,
      'const results = await Promise.allSettled([openTab("https://ok.example/", { background: true }), openTab(null, { background: true, instantMotion: true })]); return results.map((r) => r.status);',
      "script",
    );
    const mixedRes = await cmdScript(mixed, []);
    expect((mixedRes.data as Record<string, unknown>)["value"]).toEqual(["fulfilled", "rejected"]);
    expect(ctx.state.opened.size).toBe(1);
    expect(ctx.state.hadTab).toBe(true);
  });
});
