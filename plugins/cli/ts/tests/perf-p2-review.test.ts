import { afterEach, describe, expect, spyOn, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import * as drift from "../src/browse/act/drift.ts";
import * as pointer from "../src/browse/act/pointer.ts";
import * as dialogs from "../src/browse/changes/dialogs.ts";
import * as observeModule from "../src/browse/changes/observe.ts";
import { arrival } from "../src/browse/changes/observe.ts";
import { entry, foldSameOriginChrome, type Row, type View } from "../src/browse/changes/report.ts";
import "../src/browse/commands/act.ts";
import { rebound } from "../src/browse/commands/batch.ts";
import { cmdOpen } from "../src/browse/commands/core.ts";
import * as findAct from "../src/browse/commands/find-act.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import * as commandsIndex from "../src/browse/commands/index.ts";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { cmdSet } from "../src/browse/commands/settings.ts";
import { INSTANT_MOTION_RATE, setInstantMotion, setLeanMode } from "../src/browse/commands/setup.ts";
import { BrowseError, CdpError, ConnectionLost, StaleRef, Usage } from "../src/browse/daemon-errors.ts";
import { Result } from "../src/browse/daemon/render.ts";
import { capturePng, cmdScreenshot, imageFormat, screenshotFormat, screenshotQuality } from "../src/browse/media/commands.ts";
import { metaCharset, run as fetchRun } from "../src/browse/read/fetch.ts";
import {
  hashRouted,
  LINKED_PAGE_FALLBACK,
  needsBrowserShell,
  type PageRecord,
  readAuto,
  readers,
  readIn,
  readLocal,
  resultFor,
  run as readRun,
  scrubUserinfo,
  withoutUserinfo,
} from "../src/browse/read/pages.ts";
import { cmdScript } from "../src/browse/script/script.ts";
import { refsOf } from "../src/browse/snapshot/collect.ts";
import { foldLines } from "../src/browse/snapshot/fold.ts";
import type { Line } from "../src/browse/snapshot/take.ts";
import { type AxNode, buildTree, Node, walk } from "../src/browse/snapshot/tree.ts";
import { browseDir, closeFd, takeLock } from "../src/browse/paths.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { type Ref, Refs, type Snapshots } from "../src/browse/state/refs.ts";
import { State } from "../src/browse/state/state.ts";
import { monotonic } from "../src/browse/state/wait.ts";
import { cleanup, cleanups, rig, scratchDir } from "./m3/capture-helpers.ts";
import { FakeBrowser, stateWith } from "./m3/core-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;
const origLinksIn = readers.linksIn;
const origSnapshots = Refs.snapshots;

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
  readers.linksIn = origLinksIn;
  Refs.snapshots = origSnapshots;
  cleanup();
});

function ax(nodeId: string, role: string, backend: number, childIds: string[] = [], extra: Record<string, unknown> = {}): AxNode {
  return { nodeId, role: { value: role }, backendDOMNodeId: backend, childIds, ...extra };
}

function framedTree(nodes: Node[], refs: Readonly<Record<number, string>>): Node[] {
  for (const node of walk(nodes)) {
    node.frame = "F";
    if (node.backend !== null && refs[node.backend] !== undefined) node.ref = refs[node.backend] as string;
  }
  return nodes;
}

class HealRefs extends Refs {
  instance: string | null = "i";
  readonly pages = new Map<string, Page>();
  targetInfos = new Map<string, Record<string, unknown>>([["T", {}]]);
  constructor(private readonly live: Page) {
    super();
  }
  async page(): Promise<Page> {
    return this.live;
  }
}

function livePage(connected: ReadonlySet<number>): Page {
  return {
    targetId: "T",
    loader: () => "L",
    frameSessions: new Map(),
    frames: new Map([["F", { loader: "L" }]]),
    refreshFrames: async () => {},
    resolveBackend: async (backend: number, frame: string, label: string) => (connected.has(backend) ? new Element(frame, `OBJ${backend}`, backend, label) : null),
    call: async () => true,
  } as unknown as Page;
}

function snapshotsOf(nodes: Node[]): Snapshots {
  return {
    collect: async () => nodes,
    refsOf: (state, page, given) => refsOf(state, page, given as Node[]),
    walk: (given) => walk(given as Node[]),
  };
}

function withParents(nodes: AxNode[]): AxNode[] {
  const parentOf = new Map<string, string>();
  for (const node of nodes) {
    const id = String(node["nodeId"] ?? "");
    const kids = Array.isArray(node["childIds"]) ? (node["childIds"] as unknown[]) : [];
    for (const childId of kids) parentOf.set(String(childId), id);
  }
  return nodes.map((node) => {
    const id = String(node["nodeId"] ?? "");
    return parentOf.has(id) ? { ...node, parentId: parentOf.get(id) } : node;
  });
}

async function healAcross(before: AxNode[], after: AxNode[], connected: number[]): Promise<{ old: Ref; error: StaleRef; followable: string | null }> {
  const page = livePage(new Set(connected));
  const state = new HealRefs(page);
  state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), { 101: "e1" })), null, page);
  const old = state.refs.get("e1") as Ref;
  Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), { 102: "e2", 201: "e2", 401: "e2" }));
  const found = await state.redrawnAll(page, old);
  expect(found.unique?.id).toBe("e2");
  const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
  expect(error).toBeInstanceOf(StaleRef);
  return { old, error, followable: found.followable?.id ?? null };
}

describe("P1-1 a redrawn ref heals only inside the same live container", () => {
  test("a button removed from one unnamed container never heals onto a same-named button in a sibling container", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, []), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const { old, error, followable } = await healAcross(before, after, [1, 10, 100, 200]);
    expect(old.ancestors?.slice(0, 3)).toEqual([100, 10, 1]);
    expect(old.context).toEqual([]);
    expect(followable).toBeNull();
    expect(error.successor).toBeNull();
    expect(rebound(["click", "@e1"], error.staleRef, error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });

  test("ignored wrappers and distinct shadow hosts count as containers even though the snapshot drops them", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["h1", "h2"]),
      ax("h1", "generic", 300, ["s1"], { ignored: true }),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("h2", "generic", 400, [], { ignored: true }),
    ];
    const after = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["h1", "h2"]),
      ax("h1", "generic", 300, [], { ignored: true }),
      ax("h2", "generic", 400, ["s2"], { ignored: true }),
      ax("s2", "button", 401, [], { name: { value: "Save" } }),
    ];
    const { old, error, followable } = await healAcross(before, after, [1, 10, 300, 400]);
    expect(old.ancestors?.[0]).toBe(300);
    expect(followable).toBeNull();
    expect(error.successor).toBeNull();
  });

  test("a button redrawn inside the same live container still heals, and so does one whose whole container was replaced", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } })];
    const sameContainer = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a"]), ax("a", "generic", 100, ["s2"]), ax("s2", "button", 102, [], { name: { value: "Save" } })];
    const kept = await healAcross(before, sameContainer, [1, 10, 100]);
    expect(kept.followable).toBe("e2");
    expect(kept.error.successor).toBe("e2");
    const replaced = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const swapped = await healAcross(before, replaced, [1, 10, 200]);
    expect(swapped.followable).toBe("e2");
  });
});

function fakeReaderCtx(connect?: () => Promise<never>): Ctx {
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
  state.connect = connect ?? (async () => fakeBrowser as never);
  readers.makePage = () => fakePage;
  return { state, options: {}, stdin: null } as unknown as Ctx;
}

const SHELL = "Please enable JavaScript to run this app.";
const LONG = "Static documentation body that reads fine over HTTP. ".repeat(6);

describe("P1-2 read --auto keeps page-discovered links inside the HTTP network boundary", () => {
  test("a discovered link that needs the browser is never opened in a tab, cross-site or same-site", async () => {
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => ({ url, finalUrl: url, source: "http", title: "App", text: SHELL });
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const same = "http://93.184.216.34/a";
    const cross = "http://8.8.8.8/b";
    const ctx = fakeReaderCtx();
    const out = await readAuto(ctx, [same, cross], null, 5, {}, new Map([[same, listing], [cross, listing]]));
    expect(tabs).toEqual([]);
    expect(out[0]?.["source"]).toBe("http");
    expect(String(out[0]?.["note"])).toContain(LINKED_PAGE_FALLBACK);
    expect(out[1]?.["source"]).toBe("http");
    expect(String(out[1]?.["note"])).toContain(LINKED_PAGE_FALLBACK);
  });

  test("a cross-site discovered link whose HTTP read failed reports why instead of retrying in a tab, and so does -s", async () => {
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => ({ url, source: "http", error: `Couldn't fetch ${url}: timed out` });
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "x", text: LONG };
    };
    const cross = "http://8.8.8.8/b";
    const ctx = fakeReaderCtx();
    const out = await readAuto(ctx, [cross], null, 5, {}, new Map([[cross, "http://93.184.216.34/list"]]));
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"])).toContain("timed out");
    expect(String(out[0]?.["error"])).toContain(LINKED_PAGE_FALLBACK);
    const scoped = await readAuto(ctx, [cross], "main", 5, {}, new Map([[cross, "http://93.184.216.34/list"]]));
    expect(tabs).toEqual([]);
    expect(String(scoped[0]?.["error"])).toContain(LINKED_PAGE_FALLBACK);
  });

  test("a discovered link that points at a private address is refused before HTTP or the browser", async () => {
    let httpCalls = 0;
    readers.readHttpOne = async (url) => {
      httpCalls += 1;
      return { url, source: "http", text: LONG };
    };
    readers.readIn = async () => {
      throw new Error("must not open a tab");
    };
    const target = "http://127.0.0.1/secret";
    const out = await readAuto(fakeReaderCtx(), [target], null, 5, {}, new Map([[target, "http://93.184.216.34/list"]]));
    expect(httpCalls).toBe(0);
    expect(String(out[0]?.["error"])).toContain("private, local or link-local");
  });
});

describe("P2-1 hash routes go straight to the browser", () => {
  test("#/ and #! routes skip HTTP, plain fragments don't", async () => {
    expect(hashRouted("https://app.example/#/article/1")).toBe(true);
    expect(hashRouted("https://app.example/#!/inbox")).toBe(true);
    expect(hashRouted("https://app.example/#!inbox")).toBe(true);
    expect(hashRouted("https://docs.example/page#section-2")).toBe(false);
    expect(hashRouted("https://docs.example/page")).toBe(false);
    const http: string[] = [];
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "Docs", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Article", text: LONG };
    };
    await readAuto(fakeReaderCtx(), ["https://app.example/#/article/1", "https://docs.example/page#section-2"], null, 5, {});
    expect(http).toEqual(["https://docs.example/page#section-2"]);
    expect(tabs).toEqual(["https://app.example/#/article/1"]);
  });
});

describe("P2-2 speculative HTTP never reports mis-decoded or cut bodies as clean text", () => {
  test("a meta charset is honored, a body that isn't valid in its charset falls back, and a body over 8 MiB falls back", async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 10, 0x61);
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/latin") {
          const html = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"><title>Menu</title></head><body><main><p>caf'), Buffer.from([0xe9]), Buffer.from(` ${"menu ".repeat(40)}</p></main></body></html>`)]);
          return new Response(html, { headers: { "content-type": "text/html" } });
        }
        if (path === "/broken") {
          const html = Buffer.concat([Buffer.from("<html><body><main><p>caf"), Buffer.from([0xe9]), Buffer.from(` ${"menu ".repeat(40)}</p></main></body></html>`)]);
          return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (path === "/big") return new Response(big, { headers: { "content-type": "text/plain" } });
        return new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const latin = await fetchRun(`${base}/latin`, { speculative: true, http: true }, {});
      expect(String((latin.data as Record<string, unknown>)["content"])).toContain("café");
      const broken = await fetchRun(`${base}/broken`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(broken).toBeInstanceOf(BrowseError);
      expect((broken as BrowseError).code).toBe("http_incomplete");
      const cut = await fetchRun(`${base}/big`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(cut).toBeInstanceOf(BrowseError);
      expect((cut as BrowseError).code).toBe("http_incomplete");
      expect(needsBrowserShell({ url: `${base}/big`, source: "http", error: (cut as BrowseError).text })).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("P2-3 and P2-4 browser fallback failures stay local and every page keeps one budget", () => {
  test("a browser that can't be reached marks only the pages that needed it and keeps the HTTP results", async () => {
    readers.readHttpOne = async (url) => (url.includes("static") ? { url, finalUrl: url, source: "http", title: "Docs", text: LONG } : { url, finalUrl: url, source: "http", title: "App", text: SHELL });
    const ctx = fakeReaderCtx(async () => {
      throw new ConnectionLost();
    });
    const out = await readAuto(ctx, ["https://static.example/a", "https://spa.example/app"], null, 5, {});
    expect(out[0]?.["source"]).toBe("http");
    expect(out[0]?.["text"]).toBe(LONG);
    expect(String(out[1]?.["error"])).toContain("browser fallback failed");
    const allBrowser = await readAuto(ctx, ["https://spa.example/app"], null, 5, {}).catch((error: unknown) => error);
    expect(allBrowser).toBeInstanceOf(ConnectionLost);
  });

  test("the browser fallback only gets what the HTTP attempt left of the page's timeout", async () => {
    let httpTimeout = 0;
    const seen: { timeout: number; deadline: number | null; at: number }[] = [];
    readers.readHttpOne = async (url, options) => {
      httpTimeout = Number(options["timeout"]);
      await Bun.sleep(400);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url, _selector, timeout, _options, deadline) => {
      seen.push({ timeout, deadline: deadline ?? null, at: performance.now() / 1000 });
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const started = performance.now() / 1000;
    await readAuto(fakeReaderCtx(), ["https://spa.example/app"], null, 1, {});
    expect(httpTimeout).toBeLessThanOrEqual(1000);
    expect(seen.length).toBe(1);
    expect(seen[0]?.timeout).toBeLessThan(0.7);
    expect(seen[0]?.deadline).not.toBeNull();
    expect((seen[0]?.deadline as number) - started).toBeLessThan(1.05);
  });
});

describe("P2-5 URL credentials never reach output", () => {
  test("headers, errors, notes and saved records drop user:pass@", () => {
    expect(withoutUserinfo("see https://ana:hunter2@host.example/a?x=1")).toBe("see https://host.example/a?x=1");
    const records: PageRecord[] = [
      { url: "https://ana:hunter2@host.example/a", finalUrl: "https://ana:hunter2@host.example/a", source: "http", title: "A", text: "body" },
      { url: "https://ana:hunter2@host.example/b", source: "browser", error: "Couldn't fetch https://ana:hunter2@host.example/b: timed out" },
    ];
    const result = resultFor(records, {}, {}, "[couldn't list the links on https://ana:hunter2@host.example/: down]");
    expect(String(result.text)).not.toContain("hunter2");
    expect(JSON.stringify(result.data)).not.toContain("hunter2");
    expect(String(result.text)).toContain("https://host.example/b");
  });
});

describe("P2-6 lean mode never blocks the page's own fetches by URL", () => {
  test("plain CDP sends no URL blocking, set lean on says it's unsupported, and open --lean says lean is off", async () => {
    const { browser, ctx } = rig((method) => {
      if (method === "Page.navigate") return { frameId: "F", loaderId: "L2" };
      return {};
    });
    const page = await ctx.state.page();
    expect(await setLeanMode(ctx.state, page, true)).toEqual({ mode: "unsupported", active: false });
    await expect(cmdSet(ctx, ["lean", "on"])).rejects.toThrow("Lean mode isn't on");
    const opened = await cmdOpen(ctx, ["--lean", "--no-changes"]).catch((error: unknown) => error);
    if (opened instanceof Result) {
      expect(opened.text).toContain("--lean is off");
      expect((opened.data as Record<string, unknown>)["lean"]).toBe(false);
    }
    expect(browser.sent.some((entry) => entry.method === "Network.setBlockedURLs" || entry.method === "Fetch.enable")).toBe(false);
  });
});

function sharedSessions(): { a: State; b: State } {
  const root = scratchDir();
  const fd = browseDir(root);
  const locks = [takeLock("a.lock", fd), takeLock("b.lock", fd)];
  cleanups.push(() => {
    for (const lock of locks) if (lock !== null) closeFd(lock);
    closeFd(fd);
  });
  const make = (key: string): State => {
    const plain = stateWith(new FakeBrowser(() => ({})));
    const state = new State({ session: key, key, browseFd: fd, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
    state.browser = plain.browser;
    state.instance = plain.instance;
    state.endpoint = plain.endpoint;
    state.targetInfos = plain.targetInfos;
    state.current = "TARGET";
    state.hadTab = true;
    return state;
  };
  return { a: make("a"), b: make("b") };
}

function playbackRates(state: State): number[] {
  return (state.browser as unknown as FakeBrowser).sent.filter((entry) => entry.method === "Animation.setPlaybackRate").map((entry) => Number(entry.params["playbackRate"]));
}

describe("P2-7 instant motion is shared per tab and a failed open rolls it back", () => {
  test("one session turning motion normal leaves another session's instant motion on the shared tab", async () => {
    const { a, b } = sharedSessions();
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    expect(playbackRates(a)).toEqual([INSTANT_MOTION_RATE]);
    const ctxB = new Ctx(b, {}, scratchDir(), {}, null, "set");
    const released = await cmdSet(ctxB, ["motion", "normal"]);
    expect((released.data as Record<string, unknown>)["heldByOtherSession"]).toBe(true);
    expect(playbackRates(b)).toEqual([]);
    expect(await setInstantMotion(b, pageB, true)).toEqual({ active: true });
    expect(await setInstantMotion(a, pageA, false)).toEqual({ active: true });
    expect(playbackRates(a)).toEqual([INSTANT_MOTION_RATE]);
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(playbackRates(b)).toEqual([INSTANT_MOTION_RATE, 1]);
  });

  test("open --instant-motion on the session's tab undoes the motion setup when the navigation fails", async () => {
    const { browser, ctx } = rig((method) => {
      if (method === "Page.navigate") throw new CdpError("Page.navigate", "Cannot navigate to invalid URL", null, -32000);
      return {};
    });
    await ctx.state.page();
    const failed = await cmdOpen(ctx, ["--instant-motion", "https://example.com/"]).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const rates = browser.sent.filter((entry) => entry.method === "Animation.setPlaybackRate").map((entry) => entry.params["playbackRate"]);
    expect(rates).toEqual([INSTANT_MOTION_RATE, 1]);
    const page = await ctx.state.page();
    expect(page.overrides.has("Animation.setPlaybackRate")).toBe(false);
  });
});

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("P2-8 WebP screenshots match their name, quality and bytes", () => {
  test("quality must be 0..100, the .webp suffix picks WebP, a mismatched suffix is refused", () => {
    expect(() => screenshotQuality("-1")).toThrow(Usage);
    expect(() => screenshotQuality("101")).toThrow(Usage);
    expect(() => screenshotQuality("7.5")).toThrow(Usage);
    expect(screenshotQuality("0")).toBe(0);
    expect(screenshotQuality("100")).toBe(100);
    expect(screenshotQuality(undefined)).toBeNull();
    expect(screenshotFormat(null, "png", "shot.webp")).toBe("webp");
    expect(screenshotFormat(null, "png", "shot.JPG")).toBe("jpeg");
    expect(screenshotFormat(null, "webp", null)).toBe("webp");
    expect(screenshotFormat("webp", "png", "shot.webp")).toBe("webp");
    expect(() => screenshotFormat("png", "png", "shot.webp")).toThrow(Usage);
  });

  test("a .webp path asks for WebP, and PNG bytes or a refusal from an older Ardia fail clearly instead of saving PNG as .webp", async () => {
    let reply: () => Record<string, unknown> = () => ({ data: WEBP.toString("base64") });
    const { browser, ctx } = rig((method) => (method === "Page.captureScreenshot" ? reply() : undefined));
    const saved = await cmdScreenshot(ctx, ["shot.webp"]);
    expect(saved.text).toContain("shot.webp");
    expect(browser.sent.find((entry) => entry.method === "Page.captureScreenshot")?.params["format"]).toBe("webp");
    expect(fs.readFileSync(ctx.path("shot.webp"))).toEqual(WEBP);
    reply = () => ({ data: PNG.toString("base64") });
    const page = await ctx.state.page();
    await expect(capturePng(page, false, null, "webp")).rejects.toThrow("can't take WebP screenshots");
    reply = () => {
      throw new CdpError("Page.captureScreenshot", "Invalid parameters: format", null, -32602);
    };
    await expect(cmdScreenshot(ctx, ["old.webp"])).rejects.toThrow("can't take WebP screenshots");
    expect(fs.existsSync(ctx.path("old.webp"))).toBe(false);
    await expect(cmdScreenshot(ctx, ["--screenshot-quality", "-1", "q.jpg"])).rejects.toThrow("0 to 100");
  });
});

function chromeLink(name: string, url: string): Row {
  return entry(0, new Node("link", name, "", new Map(), null, [], `e-${name}-${url}`, null, url), true);
}

describe("P2-9 arrival chrome folding compares link destinations", () => {
  test("links with the same names but new destinations are not folded as unchanged chrome", () => {
    const names = ["Home", "Docs", "Pricing", "Blog"];
    const before: View = { target: "T", loader: "L1", url: "https://site.example/a", title: "A", entries: names.map((name) => chromeLink(name, `https://site.example/${name}`)), containers: new Set() };
    const content = new Node("heading", "Article", "", new Map(), null, [], "e-main");
    const same = [...names.map((name) => chromeLink(name, `https://site.example/${name}`)), entry(0, content, false)];
    expect(foldSameOriginChrome(before, same, "https://site.example/b").chromePrefix).toBe(4);
    const moved = [...names.map((name) => chromeLink(name, `https://site.example/v2/${name}`)), entry(0, content, false)];
    expect(foldSameOriginChrome(before, moved, "https://site.example/b").chromePrefix).toBe(0);
  });
});

describe("P2-10 script helpers forward within and refuse options they would drop", () => {
  test("fill, type, focus, check, uncheck and select pass --within; an unknown option throws", async () => {
    const { ctx } = rig();
    const calls: string[][] = [];
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (_sub: Ctx, name: string, argv: string[]) => {
      calls.push([name, ...argv]);
      return new Result({}, "✓ Done");
    });
    try {
      const code = [
        'await page.fill("#name", "Ana", { within: "@e1" });',
        'await page.type("#name", "x", { within: "@e1" });',
        'await page.focus("#name", { within: "@e1" });',
        'await page.check("#agree", { within: "@e1" });',
        'await page.uncheck("#agree", { within: "@e1" });',
        'await page.select("#size", "M", { within: "@e1" });',
        'try { await page.fill("#name", "Ana", { timeout: 5 }); return "no"; } catch (e) { return String(e.message); }',
      ].join(" ");
      const res = await cmdScript(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script"), []);
      expect(String((res.data as Record<string, unknown>)["value"])).toContain("doesn't take timeout");
      expect(calls).toEqual([
        ["fill", "#name", "Ana", "--within", "@e1"],
        ["type", "#name", "x", "--within", "@e1"],
        ["focus", "#name", "--within", "@e1"],
        ["check", "#agree", "--within", "@e1"],
        ["uncheck", "#agree", "--within", "@e1"],
        ["select", "#size", "M", "--within", "@e1"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("P3 small fixes", () => {
  test("a ref after -- heals like any other selector", () => {
    expect(rebound(["click", "--", "@e1"], "e1", "e9")).toEqual(["click", "--", "@e9"]);
    expect(rebound(["fill", "--", "@e1", "@e1"], "e1", "e9")).toEqual(["fill", "--", "@e9", "@e1"]);
    expect(rebound(["fill", "-s", "@e1", "--", "@e1"], "e1", "e9")).toEqual(["fill", "-s", "@e9", "--", "@e1"]);
  });

  test("--auto refuses --http and the HTTP-only modifiers instead of silently losing to them", async () => {
    const ctx = fakeReaderCtx();
    await expect(cmdRead(ctx, ["--auto", "--http", "https://docs.example/a"])).rejects.toThrow("--auto picks HTTP or the browser");
    await expect(readLocal({ auto: true, raw: true }, ["https://docs.example/a"], null, {})).rejects.toThrow("--raw");
  });

  test("fold walks a deep chain by index ranges and keeps every line object", () => {
    const depth = 3000;
    const lines: Line[] = [];
    for (let level = 0; level < depth; level += 1) lines.push({ text: `${"  ".repeat(level)}- generic`, level, ref: null, node: new Node("generic"), tier: 3 });
    const started = performance.now();
    const out = foldLines(lines, false);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(out.length).toBe(depth);
    expect(out.every((line, index) => line === lines[index])).toBe(true);
  });
});

describe("R2-1 read --auto never hands a page-discovered link to the browser", () => {
  test("same-origin shells, hash routes and SPA origins found through --links stay on pinned HTTP; a URL the user named still falls back", async () => {
    const tabs: string[] = [];
    const http: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const shell = "http://93.184.216.34/app";
    const routed = "http://93.184.216.34/#/inbox";
    const named = "http://93.184.216.34/named";
    const ctx = fakeReaderCtx();
    ctx.state.rememberSpaOrigin("http://93.184.216.34");
    const out = await readAuto(ctx, [shell, routed], null, 5, {}, new Map([[shell, listing], [routed, listing]]));
    expect(tabs).toEqual([]);
    expect(http).toEqual([shell]);
    expect(out[0]?.["source"]).toBe("http");
    expect(String(out[0]?.["note"])).toContain(LINKED_PAGE_FALLBACK);
    expect(out[1]?.["source"]).toBe("http");
    expect(String(out[1]?.["error"])).toContain(LINKED_PAGE_FALLBACK);
    await readAuto(ctx, [named], null, 5, {});
    expect(tabs).toEqual([named]);
  });
});

describe("R2-2 a ref never heals into a sibling when its own container was removed", () => {
  async function healed(before: AxNode[], beforeRefs: Record<number, string>, after: AxNode[], afterRefs: Record<number, string>, connected: number[]): Promise<{ unique: string | null; followable: string | null; error: StaleRef }> {
    const page = livePage(new Set(connected));
    const state = new HealRefs(page);
    state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), beforeRefs)), null, page);
    const old = state.refs.get("e1") as Ref;
    Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), afterRefs));
    const found = await state.redrawnAll(page, old);
    const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
    expect(error).toBeInstanceOf(StaleRef);
    return { unique: found.unique?.id ?? null, followable: found.followable?.id ?? null, error };
  }

  test("container A holding Save is removed while sibling B already has its own Save: the ref stays stale", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["a", "b"]),
      ax("a", "generic", 100, ["s1"]),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("b", "generic", 200, ["s2"]),
      ax("s2", "button", 201, [], { name: { value: "Save" } }),
    ];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const got = await healed(before, { 101: "e1", 201: "e3" }, after, { 201: "e3" }, [1, 10, 200, 201]);
    expect(got.unique).toBe("e3");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
    expect(rebound(["click", "@e1"], got.error.staleRef, got.error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });

  test("container A holding Save is removed and a Save shows up in sibling B, which the old snapshot already had: the ref stays stale", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const got = await healed(before, { 101: "e1" }, after, { 201: "e2" }, [1, 10, 200, 201]);
    expect(got.unique).toBe("e2");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
  });

  test("a new Save that appears inside a sibling the old snapshot already knew is not the removed container's button", async () => {
    const before = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["a", "b"]),
      ax("a", "generic", 100, ["s1"]),
      ax("s1", "button", 101, [], { name: { value: "Save" } }),
      ax("b", "generic", 200, ["c1"]),
      ax("c1", "button", 202, [], { name: { value: "Cancel" } }),
    ];
    const after = [
      ax("r", "RootWebArea", 1, ["m"]),
      ax("m", "main", 10, ["b"]),
      ax("b", "generic", 200, ["c1", "s2"]),
      ax("c1", "button", 202, [], { name: { value: "Cancel" } }),
      ax("s2", "button", 203, [], { name: { value: "Save" } }),
    ];
    const got = await healed(before, { 101: "e1", 202: "e4" }, after, { 202: "e4", 203: "e2" }, [1, 10, 200, 202, 203]);
    expect(got.unique).toBe("e2");
    expect(got.followable).toBeNull();
    expect(got.error.successor).toBeNull();
  });
});

describe("R2-3 -s on a page read over pinned HTTP fails instead of returning the whole page", () => {
  test("a discovered link with -s is refused before any fetch or tab, cross-site and same-site", async () => {
    let httpCalls = 0;
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      httpCalls += 1;
      return { url, finalUrl: url, source: "http", title: "Docs", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Docs", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const cross = "http://8.8.8.8/b";
    const same = "http://93.184.216.34/a";
    const out = await readAuto(fakeReaderCtx(), [cross, same], "#missing", 5, {}, new Map([[cross, listing], [same, listing]]));
    expect(httpCalls).toBe(0);
    expect(tabs).toEqual([]);
    for (const record of out) {
      expect(record["text"]).toBeUndefined();
      expect(String(record["error"])).toContain("-s #missing can't be applied over HTTP");
    }
    expect(resultFor(out, {}, {}).failed).toBe(true);
  });
});

describe("R2-4 the browser fallback never starts after the page's deadline", () => {
  test("a 50 ms page whose HTTP attempt used the whole budget opens no tab and reports the timeout", async () => {
    let tabsMade = 0;
    let readsStarted = 0;
    readers.readHttpOne = async (url) => {
      await Bun.sleep(120);
      return { url, finalUrl: url, source: "http", title: "App", text: SHELL };
    };
    readers.readIn = async (_page, url) => {
      readsStarted += 1;
      return { url, finalUrl: url, source: "browser", title: "App", text: LONG };
    };
    const ctx = fakeReaderCtx();
    const makePage = readers.makePage;
    readers.makePage = (state, targetId) => {
      tabsMade += 1;
      return makePage(state, targetId);
    };
    const out = await readAuto(ctx, ["https://spa.example/app"], null, 0.05, {});
    expect(tabsMade).toBe(0);
    expect(readsStarted).toBe(0);
    expect(String(out[0]?.["error"])).toContain("timeout ran out before the browser could load it");
  });

  test("readIn with a deadline already past returns the timeout without navigating", async () => {
    const page = { state: {}, url: "", targetId: "T" } as unknown as Page;
    const got = await readIn(page, "https://spa.example/app", null, 5, {}, performance.now() / 1000 - 1);
    expect(String(got["error"])).toContain("timeout ran out");
  });
});

describe("R2-5 HTML charset comes only from real meta declarations", () => {
  test("data-charset, comments and other attributes are ignored; http-equiv works; a UTF-8 body labelled windows-1252 falls back", async () => {
    const tail = ` ${"menu ".repeat(40)}</p></main></body></html>`;
    const utf8Body = (head: string) => Buffer.from(`<html><head>${head}<title>Menu</title></head><body><main><p>Café${tail}`, "utf8");
    const latinBody = (head: string) => Buffer.concat([Buffer.from(`<html><head>${head}<title>Menu</title></head><body><main><p>caf`), Buffer.from([0xe9]), Buffer.from(tail)]);
    const pages: Record<string, Buffer> = {
      "/data-attr": utf8Body('<meta name="x" data-charset="windows-1252"><meta charset="utf-8">'),
      "/same-tag": utf8Body('<meta data-charset="windows-1252" charset="utf-8">'),
      "/comment": utf8Body('<!-- <meta charset="windows-1252"> --><meta charset="utf-8">'),
      "/equiv": latinBody('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'),
      "/mislabeled": utf8Body('<meta charset="windows-1252">'),
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const body = pages[new URL(req.url).pathname];
        return body ? new Response(body, { headers: { "content-type": "text/html" } }) : new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ["/data-attr", "/same-tag", "/comment"]) {
        const got = await fetchRun(`${base}${path}`, { speculative: true, http: true }, {});
        const content = String((got.data as Record<string, unknown>)["content"]);
        expect(content).toContain("Café");
        expect(content).not.toContain("CafÃ©");
      }
      const equiv = await fetchRun(`${base}/equiv`, { speculative: true, http: true }, {});
      expect(String((equiv.data as Record<string, unknown>)["content"])).toContain("café");
      const mislabeled = await fetchRun(`${base}/mislabeled`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
      expect(mislabeled).toBeInstanceOf(BrowseError);
      expect((mislabeled as BrowseError).code).toBe("http_incomplete");
    } finally {
      server.stop(true);
    }
    expect(metaCharset(Buffer.from('<div data-charset="koi8-r"></div><meta charset="utf-8">'))).toBe("utf-8");
    expect(metaCharset(Buffer.from('<meta content="x; charset=koi8-r" name="description">'))).toBeNull();
    expect(metaCharset(Buffer.from("<p>charset=koi8-r</p>"))).toBeNull();
  });
});

describe("R2-6 URL credentials never reach any read output", () => {
  test("a password with a raw @ is dropped whole, and failedListings, --list and errors carry no user:pass@", async () => {
    expect(withoutUserinfo("https://ana:p@ss@host.example/a")).toBe("https://host.example/a");
    expect(withoutUserinfo("Couldn't fetch https://ana:p@ss@host.example/a?x=@y: timed out")).toBe("Couldn't fetch https://host.example/a?x=@y: timed out");
    expect(withoutUserinfo("https://host.example/@ana/repo")).toBe("https://host.example/@ana/repo");
    expect(scrubUserinfo({ failedListings: [{ url: "https://ana:p@ss@bad.example/", error: "down at https://ana:p@ss@bad.example/" }] })).toEqual({
      failedListings: [{ url: "https://bad.example/", error: "down at https://bad.example/" }],
    });
    const result = resultFor([{ url: "https://good.example/a", source: "http", title: "A", text: "body" }], {}, {}, "", {
      listing: "https://ana:p@ss@good.example/",
      failedListings: [{ url: "https://ana:hunter2@bad.example/", error: "Couldn't open https://ana:hunter2@bad.example/: down" }],
    });
    expect(JSON.stringify(result.data)).not.toContain("hunter2");
    expect(JSON.stringify(result.data)).not.toContain("p@ss");

    const good = "https://ana:p@ss@good.example/";
    const bad = "https://ana:hunter2@bad.example/";
    readers.linksIn = async (_page, listing) => {
      if (listing.includes("bad.example")) throw new BrowseError(`Couldn't open ${listing}: down`);
      return ["https://ana:p@ss@good.example/item-1"];
    };
    readers.readHttpOne = async (url) => ({ url, finalUrl: url, source: "http", title: "Item", text: LONG });
    try {
      const listed = await readRun(fakeReaderCtx(), { links: "item", list: true }, [good, bad]);
      const read = await readRun(fakeReaderCtx(), { links: "item", auto: true }, [good, bad]);
      for (const out of [listed, read]) {
        const shown = `${out.text}\n${JSON.stringify(out.data)}`;
        expect(shown).not.toContain("hunter2");
        expect(shown).not.toContain("p@ss");
        expect(shown).not.toContain("ana:");
      }
      expect(JSON.stringify(listed.data)).toContain("https://bad.example/");
    } finally {
      readers.linksIn = origLinksIn;
    }
  });
});

describe("R2-7 instant motion updates on one tab run in order and end on the leased state", () => {
  test("session A releasing while session B acquires leaves the tab fast for B", async () => {
    const root = scratchDir();
    const fd = browseDir(root);
    const locks = [takeLock("a.lock", fd), takeLock("b.lock", fd)];
    cleanups.push(() => {
      for (const lock of locks) if (lock !== null) closeFd(lock);
      closeFd(fd);
    });
    const applied: number[] = [];
    const make = (key: string, slowEnable: boolean): State => {
      const browser = new FakeBrowser((method, params) => {
        if (method === "Animation.setPlaybackRate") applied.push(Number(params["playbackRate"]));
        if (method === "Animation.enable" && slowEnable) return () => Bun.sleep(40).then(() => ({}));
        return {};
      });
      const plain = stateWith(browser);
      const state = new State({ session: key, key, browseFd: fd, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
      state.browser = plain.browser;
      state.instance = plain.instance;
      state.endpoint = plain.endpoint;
      state.targetInfos = plain.targetInfos;
      state.current = "TARGET";
      state.hadTab = true;
      return state;
    };
    const a = make("a", true);
    const b = make("b", false);
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    applied.length = 0;
    const releasing = setInstantMotion(a, pageA, false);
    await Bun.sleep(5);
    const acquiring = setInstantMotion(b, pageB, true);
    await Promise.all([releasing, acquiring]);
    expect(b.leases.has("motion")).toBe(true);
    expect(applied.at(-1)).toBe(INSTANT_MOTION_RATE);
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(applied.at(-1)).toBe(1);
  });
});

describe("R2-8 every screenshot format checks the bytes it got", () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  test("PNG bytes for a .jpg and JPEG bytes for a .png are refused and nothing is saved; matching bytes save", async () => {
    let reply = PNG;
    const { ctx } = rig((method) => (method === "Page.captureScreenshot" ? { data: reply.toString("base64") } : undefined));
    await expect(cmdScreenshot(ctx, ["shot.jpg"])).rejects.toThrow("png bytes for a jpeg screenshot");
    expect(fs.existsSync(ctx.path("shot.jpg"))).toBe(false);
    reply = JPEG;
    await expect(cmdScreenshot(ctx, ["shot.png"])).rejects.toThrow("jpeg bytes for a png screenshot");
    expect(fs.existsSync(ctx.path("shot.png"))).toBe(false);
    reply = Buffer.from("not an image");
    const page = await ctx.state.page();
    await expect(capturePng(page, false, null, "png")).rejects.toThrow("aren't an image");
    reply = JPEG;
    await cmdScreenshot(ctx, ["ok.jpg"]);
    expect(fs.readFileSync(ctx.path("ok.jpg"))).toEqual(JPEG);
    reply = PNG;
    await cmdScreenshot(ctx, ["ok.png"]);
    expect(fs.readFileSync(ctx.path("ok.png"))).toEqual(PNG);
  });
});

describe("R2-9 arrival reads chrome link destinations before folding", () => {
  function navTree(): Record<string, unknown>[] {
    return [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2", "h3"], backendDOMNodeId: 2 },
      { nodeId: "h1", parentId: "nav", role: { value: "link" }, name: { value: "Home" }, childIds: [], backendDOMNodeId: 10 },
      { nodeId: "h2", parentId: "nav", role: { value: "link" }, name: { value: "Docs" }, childIds: [], backendDOMNodeId: 11 },
      { nodeId: "h3", parentId: "nav", role: { value: "link" }, name: { value: "Pricing" }, childIds: [], backendDOMNodeId: 12 },
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Buy" }, childIds: [], backendDOMNodeId: 14 },
    ];
  }
  const NAMES: Record<number, string> = { 10: "Home", 11: "Docs", 12: "Pricing" };

  test("links whose destinations moved stay visible, unchanged ones fold, and the reads actually happen", async () => {
    let prefix = "https://shop.example/";
    let reads = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "https://shop.example/item-b", securityOrigin: "https://shop.example", loaderId: "loader-2" }, childFrames: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: navTree() };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const backend = Number(String(args[0]?.objectId ?? "").replace("obj-", ""));
        if (String(params["functionDeclaration"]).includes("el.href") && NAMES[backend] !== undefined) {
          reads += 1;
          return { result: { value: `${prefix}${NAMES[backend]}` } };
        }
        return { result: { value: null } };
      }
      return undefined;
    });
    const page = await ctx.state.page();
    const priorRow = (backend: number) => entry(0, new Node("link", NAMES[backend] as string, "", new Map(), null, [], `p${backend}`, null, `https://shop.example/${NAMES[backend]}`), true);
    const prior: View = { target: page.targetId, loader: "loader-1", url: "https://shop.example/item-a", title: "A", entries: [10, 11, 12].map(priorRow), containers: new Set() };
    const same = await arrival(ctx, page, prior.url, prior);
    expect(reads).toBe(3);
    expect(same?.chromePrefix).toBe(3);
    prefix = "https://shop.example/v2/";
    reads = 0;
    const moved = await arrival(ctx, page, prior.url, prior);
    expect(reads).toBe(3);
    expect(moved?.chromePrefix).toBeUndefined();
    const unknown: View = { ...prior, entries: [10, 11, 12].map((backend) => entry(0, new Node("link", NAMES[backend] as string, "", new Map(), null, [], `q${backend}`), true)) };
    prefix = "https://shop.example/";
    const blind = await arrival(ctx, page, unknown.url, unknown);
    expect(blind?.chromePrefix).toBeUndefined();
  });
});

describe("R2-10 select({ index }) looks the option up inside within", () => {
  test("the index goes to the select command, which resolves it on the element --within found, with no unscoped page lookup", async () => {
    const { ctx } = rig();
    const calls: string[][] = [];
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (_sub: Ctx, name: string, argv: string[]) => {
      calls.push([name, ...argv]);
      return new Result({}, "✓ Done");
    });
    try {
      const code = 'await page.select("#size", { index: 1 }, { within: "@e7" }); await page.selectOption("#size", [{ index: 0 }, { index: 2 }]); return "ok";';
      await cmdScript(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script"), []);
      expect(calls).toEqual([
        ["select", "#size", "--index", "1", "--within", "@e7"],
        ["select", "#size", "--index", "0,2"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("select --index refuses positions that aren't whole numbers before touching the page", async () => {
    const { ctx } = rig();
    await expect(commandsIndex.dispatch(ctx, "select", ["#size", "--index", "one"])).rejects.toThrow("--index takes 0-based option positions");
    await expect(commandsIndex.dispatch(ctx, "select", ["#size", "--index", "-1"])).rejects.toThrow();
  });
});

describe("R3-1 a stale ref never heals once its document's snapshot history is gone", () => {
  test("16 other documents evict the history, and a Save in a sibling the old snapshot knew stays stale", async () => {
    const before = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["a", "b"]), ax("a", "generic", 100, ["s1"]), ax("s1", "button", 101, [], { name: { value: "Save" } }), ax("b", "generic", 200, [])];
    const after = [ax("r", "RootWebArea", 1, ["m"]), ax("m", "main", 10, ["b"]), ax("b", "generic", 200, ["s2"]), ax("s2", "button", 201, [], { name: { value: "Save" } })];
    const page = livePage(new Set([1, 10, 200, 201]));
    const state = new HealRefs(page);
    state.setRefs(refsOf(state, page, framedTree(buildTree(withParents(before)), { 101: "e1" })), null, page);
    const old = state.refs.get("e1") as Ref;
    for (let other = 0; other < 16; other += 1) state.noteSeen({ targetId: `OTHER${other}`, loader: () => "L" } as unknown as Page, "F", [1, 10, 200]);
    Refs.snapshots = snapshotsOf(framedTree(buildTree(withParents(after)), { 201: "e2" }));
    const found = await state.redrawnAll(page, old);
    expect(found.unique?.id).toBe("e2");
    expect(found.followable).toBeNull();
    const error = (await state.resolveRef("e1").catch((caught: unknown) => caught)) as StaleRef;
    expect(error).toBeInstanceOf(StaleRef);
    expect(error.successor).toBeNull();
    expect(rebound(["click", "@e1"], error.staleRef, error.successor ?? "e1")).toEqual(["click", "@e1"]);
  });
});

describe("R3-2 the browser fallback never sends Page.navigate after the page's deadline", () => {
  test("a 50 ms page whose reattach is slow returns the timeout and sends no navigation", async () => {
    const { browser, ctx } = rig((method) => (method === "Page.navigate" ? { frameId: "F", loaderId: "L2" } : {}));
    const page = await ctx.state.page();
    const reattach = ctx.state.reattach.bind(ctx.state);
    ctx.state.reattach = async (target: Page, url: string | null = null) => {
      await Bun.sleep(130);
      return reattach(target, url);
    };
    const got = await readIn(page, "https://spa.example/app", null, 0.05, {}, monotonic() + 0.05);
    expect(browser.sent.some((entry) => entry.method === "Page.navigate")).toBe(false);
    expect(String(got["error"])).toContain("timeout ran out before the browser could load it");
  });
});

class FakeSelectElement {
  readonly tagName = "SELECT";
  readonly events: string[] = [];
  constructor(
    readonly options: { value: string; label: string; textContent: string; selected: boolean }[],
    readonly multiple = false,
  ) {}
  dispatchEvent(event: Event): boolean {
    this.events.push(event.type);
    return true;
  }
}

describe("R3-3 select --index picks the option at that position even when values repeat", () => {
  test("index 1 of two options that share a value selects the second option and fires input and change", async () => {
    const { ctx } = rig();
    const select = new FakeSelectElement([
      { value: "same", label: "First", textContent: "First", selected: true },
      { value: "same", label: "Second", textContent: "Second", selected: false },
      { value: "other", label: "Third", textContent: "Third", selected: false },
    ]);
    const globals = globalThis as unknown as Record<string, unknown>;
    globals["HTMLSelectElement"] = FakeSelectElement;
    globals["ardiaBrowse"] = {
      comboKind: (el: FakeSelectElement) => (el.tagName === "SELECT" ? "select" : null),
      selectOptions: (el: FakeSelectElement, values: string[]) => {
        const picked = values.map((value) => el.options.find((option) => option.value === value));
        for (const option of el.options) option.selected = picked.includes(option);
        el.dispatchEvent(new Event("input"));
        el.dispatchEvent(new Event("change"));
        return picked.map((option) => option?.value);
      },
    };
    const element = new Element("F", "OBJ-select", 50, "select");
    const fakePage = {
      targetId: "TARGET",
      focusElement: async () => {},
      call: async (declaration: string, args: unknown[]) => {
        const given = args.map((arg) => (arg === element ? select : arg));
        try {
          return (0, eval)(`(${declaration})`)(...given);
        } catch (error) {
          throw new BrowseError(String(error));
        }
      },
    } as unknown as Page;
    const spies = [
      spyOn(findAct, "resolveWithin").mockImplementation(async () => [fakePage, element]),
      spyOn(dialogs, "refuseIfDialogFor").mockImplementation(async () => {}),
      spyOn(drift, "guardDrift").mockImplementation(async () => {}),
      spyOn(pointer, "waitEnabled").mockImplementation(async () => {}),
      spyOn(observeModule, "observe").mockImplementation((async (_ctx: Ctx, _page: Page, run: () => Promise<unknown>) => [await run(), null]) as typeof observeModule.observe),
    ];
    try {
      await commandsIndex.dispatch(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, null, "select"), "select", ["#size", "--index", "1", "--within", "@e7"]);
      expect(select.options.map((option) => option.selected)).toEqual([false, true, false]);
      expect(select.events).toEqual(["input", "change"]);
      await expect(commandsIndex.dispatch(ctx, "select", ["#size", "M", "--index", "1"])).rejects.toThrow("not both");
    } finally {
      for (const spy of spies) spy.mockRestore();
      delete globals["HTMLSelectElement"];
      delete globals["ardiaBrowse"];
    }
  });
});

describe("R3-4 a hash route found through --links is reported as needing the browser", () => {
  test("a discovered #/ or #! link opens no tab, fetches nothing, and fails instead of returning the base page", async () => {
    const http: string[] = [];
    const tabs: string[] = [];
    readers.readHttpOne = async (url) => {
      http.push(url);
      return { url, finalUrl: url, source: "http", title: "Home", text: LONG };
    };
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "browser", title: "Inbox", text: LONG };
    };
    const listing = "http://93.184.216.34/list";
    const routes = ["http://93.184.216.34/#/inbox", "http://93.184.216.34/#!inbox"];
    const out = await readAuto(fakeReaderCtx(), routes, null, 5, {}, new Map(routes.map((url) => [url, listing])));
    expect(http).toEqual([]);
    expect(tabs).toEqual([]);
    for (const record of out) {
      expect(record["text"]).toBeUndefined();
      expect(String(record["error"])).toContain("hash route");
      expect(String(record["error"])).toContain(LINKED_PAGE_FALLBACK);
    }
    expect(resultFor(out, {}, {}).failed).toBe(true);
  });
});

describe("R3-5 an HTTP charset that doesn't fit the bytes falls back instead of passing or throwing", () => {
  test("UTF-8 bytes labelled windows-1252 and an unknown charset both end as http_incomplete; real windows-1252 still decodes", async () => {
    const tail = ` ${"menu ".repeat(40)}</p></main></body></html>`;
    const pages: Record<string, [Buffer, string]> = {
      "/mislabeled": [Buffer.from(`<html><head><title>Menu</title></head><body><main><p>Café${tail}`, "utf8"), "text/html; charset=windows-1252"],
      "/bogus": [Buffer.from(`<html><head><title>Menu</title></head><body><main><p>Cafe${tail}`, "utf8"), "text/html; charset=bogus-999"],
      "/latin": [Buffer.concat([Buffer.from("<html><head><title>Menu</title></head><body><main><p>caf"), Buffer.from([0xe9]), Buffer.from(tail)]), "text/html; charset=windows-1252"],
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const page = pages[new URL(req.url).pathname];
        return page ? new Response(page[0], { headers: { "content-type": page[1] } }) : new Response("nope", { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ["/mislabeled", "/bogus"]) {
        const failed = await fetchRun(`${base}${path}`, { speculative: true, http: true }, {}).catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(BrowseError);
        expect((failed as BrowseError).code).toBe("http_incomplete");
        const record = await origReadHttpOne(`${base}${path}`, { speculative: true, http: true });
        expect(record["text"]).toBeUndefined();
        expect(needsBrowserShell(record, `${base}${path}`)).toBe(true);
      }
      const latin = await fetchRun(`${base}/latin`, { speculative: true, http: true }, {});
      expect(String((latin.data as Record<string, unknown>)["content"])).toContain("café");
    } finally {
      server.stop(true);
    }
  });
});

describe("R3-6 releasing shared instant motion forgets the reduced-motion override", () => {
  test("after both sessions release, restoring the first session's tab sends no prefers-reduced-motion: reduce", async () => {
    const { a, b } = sharedSessions();
    const pageA = await a.page("TARGET");
    const pageB = await b.page("TARGET");
    await setInstantMotion(a, pageA, true);
    await setInstantMotion(b, pageB, true);
    expect(await setInstantMotion(a, pageA, false)).toEqual({ active: true });
    expect(await setInstantMotion(b, pageB, false)).toEqual({ active: false });
    expect(JSON.stringify(pageA.overrides.get("Emulation.setEmulatedMedia") ?? null)).not.toContain("reduce");
    const sentA = (a.browser as unknown as FakeBrowser).sent;
    const before = sentA.length;
    await pageA.restoreSetup();
    const media = sentA.slice(before).filter((entry) => entry.method === "Emulation.setEmulatedMedia");
    expect(JSON.stringify(media)).not.toContain("reduce");
  });
});

describe("R3-7 screenshot bytes need each format's whole signature", () => {
  test("PNG needs all 8 signature bytes, JPEG 3 and WebP 12", () => {
    expect(imageFormat(PNG)).toBe("png");
    expect(imageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]))).toBeNull();
    expect(imageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(imageFormat(Buffer.from([0xff, 0xd8, 0xff]))).toBe("jpeg");
    expect(imageFormat(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(imageFormat(WEBP)).toBe("webp");
    expect(imageFormat(WEBP.subarray(0, 11))).toBeNull();
    expect(imageFormat(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]))).toBeNull();
  });

  test("a capture whose PNG signature stops after 4 bytes is refused", async () => {
    const { ctx } = rig((method) => (method === "Page.captureScreenshot" ? { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04]).toString("base64") } : undefined));
    await expect(cmdScreenshot(ctx, ["cut.png"])).rejects.toThrow("aren't an image");
    expect(fs.existsSync(ctx.path("cut.png"))).toBe(false);
  });
});

describe("R3-8 the first page saves its chrome link destinations so the next arrival folds them", () => {
  async function arriveTwice(axUrls: boolean): Promise<{ firstReads: number; chromePrefix: number | undefined }> {
    let frameUrl = "https://shop.example/item-a";
    let loader = "loader-1";
    const names: Record<number, string> = { 10: "Home", 11: "Docs", 12: "Pricing" };
    const link = (nodeId: string, backend: number) => ({
      nodeId,
      parentId: "nav",
      role: { value: "link" },
      name: { value: names[backend] },
      childIds: [],
      backendDOMNodeId: backend,
      ...(axUrls ? { properties: [{ name: "url", value: { type: "string", value: `https://shop.example/${names[backend]}` } }] } : {}),
    });
    const tree = [
      { nodeId: "root", role: { value: "RootWebArea" }, childIds: ["nav", "main"], backendDOMNodeId: 1 },
      { nodeId: "nav", parentId: "root", role: { value: "navigation" }, childIds: ["h1", "h2", "h3"], backendDOMNodeId: 2 },
      link("h1", 10),
      link("h2", 11),
      link("h3", 12),
      { nodeId: "main", parentId: "root", role: { value: "main" }, childIds: ["b"], backendDOMNodeId: 4 },
      { nodeId: "b", parentId: "main", role: { value: "button" }, name: { value: "Buy" }, childIds: [], backendDOMNodeId: 14 },
    ];
    let reads = 0;
    const { ctx } = rig((method, params) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: frameUrl, securityOrigin: "https://shop.example", loaderId: loader }, childFrames: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: tree };
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params["backendNodeId"])}` } };
      if (method === "Runtime.callFunctionOn") {
        const args = (params["arguments"] as { objectId?: string }[] | undefined) ?? [];
        const backend = Number(String(args[0]?.objectId ?? "").replace("obj-", ""));
        if (String(params["functionDeclaration"]).includes("el.href") && names[backend] !== undefined) {
          reads += 1;
          return { result: { value: `https://shop.example/${names[backend]}` } };
        }
        return { result: { value: null } };
      }
      return undefined;
    });
    const page = await ctx.state.page();
    await arrival(ctx, page, "about:blank", null);
    const firstReads = reads;
    const saved = ctx.state.views.get(page.targetId) as View;
    expect(saved.url).toBe("https://shop.example/item-a");
    frameUrl = "https://shop.example/item-b";
    loader = "loader-2";
    page.framesChanged();
    const second = await arrival(ctx, page, saved.url, saved);
    return { firstReads, chromePrefix: second?.chromePrefix };
  }

  test("the second same-site page folds unchanged header links, read from the page when the tree has no url", async () => {
    expect(await arriveTwice(false)).toEqual({ firstReads: 3, chromePrefix: 3 });
  });

  test("links whose url the accessibility tree already gives fold with no extra page reads", async () => {
    expect(await arriveTwice(true)).toEqual({ firstReads: 0, chromePrefix: 3 });
  });
});
