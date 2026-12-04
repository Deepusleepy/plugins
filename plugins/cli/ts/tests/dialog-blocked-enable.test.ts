import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { reactionWaits } from "../src/browse/changes/observe.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { DIALOG_ENABLE_WAIT } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { cdpError, FakeBrowser, timeout, type Answer } from "./m3/core-helpers.ts";

const TARGET = "T-DIALOG";

class TimedBrowser extends FakeBrowser {
  readonly timeouts: { method: string; timeout: number | null | undefined }[] = [];

  override async send(method: string, params?: Record<string, unknown> | null, options: { session?: string | null; timeout?: number | null } = {}): Promise<Record<string, unknown>> {
    this.timeouts.push({ method, timeout: options.timeout });
    return super.send(method, params, options);
  }
}

function blockedRenderer(handle: (params: Record<string, unknown>) => Answer | undefined): TimedBrowser {
  return new TimedBrowser((method, params) => {
    if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
    if (method === "Page.enable") return () => new Promise((_, reject) => setTimeout(() => reject(timeout("Page.enable", DIALOG_ENABLE_WAIT)), 20));
    if (method.startsWith("Runtime.") || method === "Page.getFrameTree") return () => new Promise((_, reject) => setTimeout(() => reject(timeout(method, 3)), 20));
    if (method === "Page.handleJavaScriptDialog") return handle(params);
    return undefined;
  });
}

function stateWith(browser: FakeBrowser): State {
  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State(
    { session: "s-dialog", key: "k1", owner: "k1", browseFd: null, dataDir: "/tmp/ardia-dialog-test", dataRoot: null, noAutoDialog: true, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = "inst";
  state.current = TARGET;
  state.hadTab = true;
  state.targetInfos.set(TARGET, { targetId: TARGET, type: "page", url: "https://app.test/", title: "App" });
  return state;
}

async function run(state: State, argv: string[]) {
  return dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "dialog"), "dialog", argv);
}

function enableTimeouts(browser: TimedBrowser): (number | null | undefined)[] {
  return browser.timeouts.filter((entry) => entry.method === "Page.enable").map((entry) => entry.timeout);
}

describe("dialog commands never wait on a Page.enable a modal JavaScript dialog is blocking", () => {
  test("dialog status answers within the short enable wait and says the page isn't answering", async () => {
    const browser = blockedRenderer(() => ({}));
    const state = stateWith(browser);
    const started = performance.now();
    const result = await run(state, ["status"]);
    expect(performance.now() - started).toBeLessThan(DIALOG_ENABLE_WAIT * 1000);
    expect(result.data).toEqual({ hasDialog: null, unanswered: true });
    expect(enableTimeouts(browser)).toEqual([DIALOG_ENABLE_WAIT]);
    expect(browser.methods().filter((method) => method.startsWith("Runtime."))).toEqual([]);
    const page = state.pages.get(TARGET);
    expect(page?.sessionId).toBe("SESSION-1");
    expect(page?.needsEnable).toBe(true);
    expect(page?.dialogAttach).toBe(false);
  });

  test("dialog accept answers a dialog the browser still hands to this session even though Page.enable is blocked", async () => {
    const answered: Record<string, unknown>[] = [];
    const browser = blockedRenderer((params) => {
      answered.push(params);
      return {};
    });
    const state = stateWith(browser);
    const result = await run(state, ["accept", "yes", "please"]);
    expect(result.data).toEqual({ handled: "accept" });
    expect(answered).toEqual([{ accept: true, promptText: "yes please" }]);
    expect(enableTimeouts(browser)).toEqual([DIALOG_ENABLE_WAIT]);
  });

  test("dialog dismiss fails fast with dialog_blocked when the dialog opened before this session attached", async () => {
    const browser = blockedRenderer(() => cdpError("Page.handleJavaScriptDialog", "No dialog is showing"));
    const state = stateWith(browser);
    let caught: unknown = null;
    try {
      await run(state, ["dismiss"]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowseError);
    expect((caught as BrowseError).code).toBe("dialog_blocked");
    expect((caught as BrowseError).message).toContain("opened before this session attached");
    expect(browser.methods().filter((method) => method === "Page.handleJavaScriptDialog")).toHaveLength(1);
  });

  test("a dialog the session saw open is answered on a reattached tab without waiting on Page.enable", async () => {
    const answered: Record<string, unknown>[] = [];
    const browser = blockedRenderer((params) => {
      answered.push(params);
      return {};
    });
    const state = stateWith(browser);
    await run(state, ["status"]);
    const page = state.pages.get(TARGET);
    if (page === undefined) throw new Error("no page");
    page.dialog = { type: "confirm", message: "Delete it?", defaultPrompt: "" };
    const status = await run(state, ["status"]);
    expect(status.data).toEqual({ hasDialog: true, type: "confirm", message: "Delete it?", defaultPrompt: "" });
    const dismissed = await run(state, ["dismiss"]);
    expect(dismissed.data).toEqual({ handled: "dismiss" });
    expect(answered).toEqual([{ accept: false }]);
    expect(page.dialog).toBeNull();
    expect(enableTimeouts(browser).every((wait) => wait === DIALOG_ENABLE_WAIT)).toBe(true);
  });

  test("a stale dialog record on a page that answers is cleared and reported as no dialog", async () => {
    const browser = new TimedBrowser((method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      if (method === "Page.handleJavaScriptDialog") return cdpError(method, "No dialog is showing");
      return undefined;
    });
    const state = stateWith(browser);
    await run(state, ["status"]);
    const page = state.pages.get(TARGET);
    if (page === undefined) throw new Error("no page");
    expect(page.enableBlocked).toBe(false);
    expect(page.needsEnable).toBe(false);
    page.dialog = { type: "alert", message: "Saved" };
    await expect(run(state, ["accept"])).rejects.toThrow("No dialog is currently open");
    expect(page.dialog).toBeNull();
  });

  test("other commands keep the normal Page.enable wait", async () => {
    const browser = new TimedBrowser((method) => {
      if (method === "Target.getTargets") return { targetInfos: [{ targetId: TARGET, type: "page", url: "https://app.test/", title: "App" }] };
      return undefined;
    });
    const state = stateWith(browser);
    await state.page();
    expect(enableTimeouts(browser)).toEqual([30]);
    expect(state.pages.get(TARGET)?.dialogAttach).toBe(false);
  });

  test("a dialog command doesn't wait for the last action's reaction, which would call into the blocked page", () => {
    expect(reactionWaits("dialog", ["accept"])).toBe(false);
    expect(reactionWaits("dialog", ["status"])).toBe(false);
    expect(reactionWaits("click", ["@e1"])).toBe(true);
  });

  test("the usage error comes before any attach", async () => {
    const browser = blockedRenderer(() => ({}));
    const state = stateWith(browser);
    await expect(run(state, ["answer"])).rejects.toThrow("Usage: ardia browse dialog");
    expect(browser.methods()).toEqual([]);
  });
});
