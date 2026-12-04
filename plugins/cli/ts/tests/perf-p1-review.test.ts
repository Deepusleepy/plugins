import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import "../src/browse/commands/all.ts";
import { fillFormBatch } from "../src/browse/commands/act.ts";
import { dispatch } from "../src/browse/commands/index.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError, Usage } from "../src/browse/daemon-errors.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Input } from "../src/browse/input/input.ts";
import { rememberShotBytes, shotBytesOf } from "../src/browse/capture/store.ts";
import { collect, sameIdentity } from "../src/browse/snapshot/collect.ts";
import { worktreeRoot } from "../src/browse/session.ts";
import { Element } from "../src/browse/state/page.ts";
import { dumps } from "../src/json.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

describe("P1 review fixes", () => {
  test("fillFormBatch refuses repair when matching rows lack a unique id or name", async () => {
    let locateCalls = 0;
    let typedIntoSecondRow = false;
    let objSeq = 0;
    let value = "";
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("uniqueId")) {
          return {
            result: {
              value: {
                tag: "input",
                type: "text",
                editable: true,
                disabled: false,
                value: locateCalls >= 2 ? "" : value,
                focused: true,
                connected: true,
                kind: null,
                shown: true,
                filter: false,
                ident: {
                  id: "",
                  name: "row[]",
                  placeholder: "Item",
                  ariaLabel: "",
                  title: "",
                  uniqueId: false,
                  uniqueName: false,
                  rootId: "doc",
                },
              },
            },
          };
        }
        if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: false } };
        if (fn.includes("overlay: true")) {
          return {
            result: {
              value: {
                connected: true,
                overlay: false,
                holdsFocus: true,
                secret: false,
                hasValue: Boolean(value),
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("if (holdsFocus && lastText)")) {
          return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
        }
        if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
        if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) {
          return { result: { value: true } };
        }
        return { result: { value: { value, text: value, secret: false, editable: true } } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${++objSeq}` } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: locateCalls >= 2 ? 202 : 101 } };
      if (method === "Input.insertText") {
        if (locateCalls >= 2) typedIntoSecondRow = true;
        value += String(params["text"] ?? "");
        counts.beforeinput += 1;
        counts.input += 1;
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        const type = String(params["type"] ?? "");
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
        return {};
      }
      if (method === "DOM.focus") return {};
      return undefined;
    });
    const prevLocate = ctx.state.locate.bind(ctx.state);
    ctx.options["no_changes"] = false;
    ctx.options["settle_only"] = true;
    const activePage = await ctx.state.page();
    (activePage as unknown as { input: Input }).input = new Input(activePage);
    activePage.requireVisible = async () => {};
    ctx.state.locate = async (sel, pg) => {
      locateCalls += 1;
      const page = pg ?? activePage;
      const backendId = locateCalls >= 2 ? 202 : 101;
      return [page, new Element(page.mainFrame as string, `obj-${backendId}`, backendId, sel)];
    };
    try {
      let caught: unknown = null;
      try {
        await fillFormBatch(ctx, [["input[name='row[]']", "first-row-value"]]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("element_replaced");
      expect(typedIntoSecondRow).toBe(false);
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("overlapping collect calls preserve independent document identities", async () => {
    let axCalls = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { ctx } = rig((method) => {
      if (method === "Accessibility.getFullAXTree") {
        axCalls += 1;
        return {
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
            { nodeId: "2", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 50 },
          ],
        };
      }
      if (method === "Runtime.callFunctionOn" || method === "Runtime.evaluate") {
        return { result: { value: [] } };
      }
      return undefined;
    });
    try {
      const page = await ctx.state.page();
      const origSend = page.send.bind(page);
      page.send = async (method, params, opts) => {
        if (method === "Accessibility.getFullAXTree") {
          const callNum = axCalls + 1;
          const res = await origSend(method, params, opts);
          if (callNum === 1) await firstBlocked;
          return res;
        }
        return origSend(method, params, opts);
      };
      const firstPromise = collect(ctx.state, page, null, false);
      await new Promise((r) => setTimeout(r, 15));
      const secondNodes = await collect(ctx.state, page, null, false);
      releaseFirst();
      const firstNodes = await firstPromise;
      const frame = page.mainFrame as string;
      const currentInfo = page.frames.get(frame);
      if (currentInfo) page.frames.set(frame, { ...currentInfo, loader: "loader-navigated" });
      expect(() => sameIdentity(page, firstNodes)).toThrow(BrowseError);
      expect(() => sameIdentity(page, secondNodes)).toThrow(BrowseError);
    } finally {
      cleanup();
    }
  });

  test("withinLimit refuses to start a command when outer signal is already aborted", async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-p1-abort-")));
    const browse = path.join(tmp, "Browse");
    fs.mkdirSync(browse, { recursive: true, mode: 0o700 });
    fs.chmodSync(tmp, 0o700);
    const key = "fedcba9876543210fedcba98";
    const cfg = new Map<string, unknown>([
      ["session", "p1-abort"],
      ["namespace", "default"],
      ["key", key],
      ["data_root", tmp],
      ["ws", null],
      ["port", null],
      ["data_dir", null],
      ["endpoint_label", "test"],
      ["idle_timeout_ms", 60000n],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", false],
      ["owner", key],
    ]);
    const daemon = new Daemon(parseConfig(dumps(cfg as never, "spaced")));
    try {
      const stop = new AbortController();
      stop.abort(new Cancelled());
      let ran = false;
      const run = (daemon as unknown as {
        withinLimit: (limit: number, options: Record<string, unknown>, name: string, fn: () => Promise<unknown>) => Promise<unknown>;
      }).withinLimit.bind(daemon);
      await expect(
        withSignal(stop.signal, () =>
          run(5, {}, "click", async () => {
            ran = true;
            return [0, "", ""];
          }),
        ),
      ).rejects.toBeInstanceOf(Cancelled);
      expect(ran).toBe(false);
    } finally {
      if (daemon.lockFd !== null) fs.closeSync(daemon.lockFd);
      fs.closeSync(daemon.dirFd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("batch --parallel rejects overlapping --out ancestor paths and --show", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-batch-"));
    const { ctx } = rig(() => undefined);
    try {
      const c1 = new Ctx(ctx.state, {}, tmp, {}, null, "batch");
      await expect(dispatch(c1, "batch", ["--parallel", "get title --out out", "get url --out out/child"])).rejects.toBeInstanceOf(Usage);
      const c2 = new Ctx(ctx.state, { show: true }, tmp, {}, null, "batch");
      await expect(dispatch(c2, "batch", ["--parallel", "get title"])).rejects.toBeInstanceOf(Usage);
      const c3 = new Ctx(ctx.state, {}, tmp, {}, null, "batch");
      await expect(dispatch(c3, "batch", ["--parallel", "--show read-urls https://example.com"])).rejects.toBeInstanceOf(Usage);
      const c4 = new Ctx(ctx.state, {}, tmp, { AGENT_BROWSER_SHOW_TAB: "1" }, null, "batch");
      await expect(dispatch(c4, "batch", ["--parallel", "read-urls https://example.com"])).rejects.toBeInstanceOf(Usage);
    } finally {
      cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("fillFormBatch refuses repair across different shadow roots even with locally unique id", async () => {
    let locateCalls = 0;
    let typedIntoSecondRoot = false;
    let objSeq = 0;
    let value = "";
    const counts = { input: 0, beforeinput: 0, keydown: 0, keyup: 0 };
    const { ctx } = rig((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params["functionDeclaration"] ?? "");
        if (fn.includes("uniqueId")) {
          return {
            result: {
              value: {
                tag: "input",
                type: "email",
                editable: true,
                disabled: false,
                value: locateCalls >= 2 ? "" : value,
                focused: true,
                connected: true,
                kind: null,
                shown: true,
                filter: false,
                ident: {
                  id: "email",
                  name: "email",
                  placeholder: "Email",
                  ariaLabel: "",
                  title: "",
                  uniqueId: true,
                  uniqueName: true,
                  rootId: locateCalls >= 2 ? "r2" : "r1",
                },
              },
            },
          };
        }
        if (fn === "(el) => Boolean(el && el.isConnected)") return { result: { value: false } };
        if (fn.includes("overlay: true")) {
          return {
            result: {
              value: {
                connected: true,
                overlay: false,
                holdsFocus: true,
                secret: false,
                hasValue: Boolean(value),
                counts: { ...counts },
                textReady: true,
              },
            },
          };
        }
        if (fn.includes("if (holdsFocus && lastText)")) {
          return { result: { value: { holdsFocus: true, counts: { ...counts }, textReady: true } } };
        }
        if (fn.includes("ardiaBrowseInputWatch")) return { result: { value: { ...counts } } };
        if (fn.includes("visibilityState") || fn.includes("document.hasFocus()") || fn.includes("activeElement")) {
          return { result: { value: true } };
        }
        return { result: { value: { value, text: value, secret: false, editable: true } } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${++objSeq}` } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: locateCalls >= 2 ? 202 : 101 } };
      if (method === "Input.insertText") {
        if (locateCalls >= 2) typedIntoSecondRoot = true;
        value += String(params["text"] ?? "");
        counts.beforeinput += 1;
        counts.input += 1;
        return {};
      }
      if (method === "Input.dispatchKeyEvent") {
        const type = String(params["type"] ?? "");
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
        return {};
      }
      if (method === "DOM.focus") return {};
      return undefined;
    });
    const prevLocate = ctx.state.locate.bind(ctx.state);
    ctx.options["no_changes"] = false;
    ctx.options["settle_only"] = true;
    const activePage = await ctx.state.page();
    (activePage as unknown as { input: Input }).input = new Input(activePage);
    activePage.requireVisible = async () => {};
    ctx.state.locate = async (sel, pg) => {
      locateCalls += 1;
      const page = pg ?? activePage;
      const backendId = locateCalls >= 2 ? 202 : 101;
      return [page, new Element(page.mainFrame as string, `obj-${backendId}`, backendId, sel)];
    };
    try {
      let caught: unknown = null;
      try {
        await fillFormBatch(ctx, [["#email", "user@example.com"]]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BrowseError);
      expect((caught as BrowseError).code).toBe("element_replaced");
      expect(typedIntoSecondRoot).toBe(false);
    } finally {
      ctx.state.locate = prevLocate;
      cleanup();
    }
  });

  test("worktreeRoot handles standard bare = false repos without spawning git and rejects malformed gitdir markers", () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-git-")));
    const prevPath = process.env["PATH"];
    try {
      const repo = path.join(tmp, "repo");
      const sub = path.join(repo, "sub");
      const gitDir = path.join(repo, ".git");
      fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
      fs.mkdirSync(path.join(gitDir, "refs"), { recursive: true });
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
      process.env["PATH"] = "";
      expect(worktreeRoot(sub)).toBe(repo);

      const bad = path.join(tmp, "bad-gitfile");
      const realGit = path.join(tmp, "real-git");
      fs.mkdirSync(path.join(realGit, "objects"), { recursive: true });
      fs.mkdirSync(path.join(realGit, "refs"), { recursive: true });
      fs.writeFileSync(path.join(realGit, "HEAD"), "ref: refs/heads/main\n");
      fs.mkdirSync(bad, { recursive: true });
      fs.writeFileSync(path.join(bad, ".git"), `gitdir:${realGit}\nextra-junk\n`);
      process.env["PATH"] = prevPath;
      expect(worktreeRoot(bad)).toBe(bad);

      const tabBad = path.join(tmp, "tab-gitfile");
      const tabSub = path.join(tabBad, "sub");
      fs.mkdirSync(tabSub, { recursive: true });
      fs.writeFileSync(path.join(tabBad, ".git"), `gitdir:\t${realGit}\n`);
      expect(worktreeRoot(tabSub)).toBe(tabSub);

      const spaceBad = path.join(tmp, "space-gitfile");
      const spaceSub = path.join(spaceBad, "sub");
      fs.mkdirSync(spaceSub, { recursive: true });
      fs.writeFileSync(path.join(spaceBad, ".git"), `gitdir:  ${realGit}\n`);
      expect(worktreeRoot(spaceSub)).toBe(spaceSub);

      const wtRepo = path.join(tmp, "wt-cfg");
      const wtGit = path.join(wtRepo, ".git");
      const altTree = path.join(tmp, "alt-tree");
      fs.mkdirSync(path.join(wtGit, "objects"), { recursive: true });
      fs.mkdirSync(path.join(wtGit, "refs"), { recursive: true });
      fs.mkdirSync(altTree, { recursive: true });
      fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/main\n");
      fs.writeFileSync(path.join(wtGit, "config"), "[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tworktreeConfig = true\n");
      fs.writeFileSync(path.join(wtGit, "config.worktree"), `[core]\n\tworktree = ${altTree}\n`);
      expect(worktreeRoot(wtRepo)).toBe(altTree);
    } finally {
      process.env["PATH"] = prevPath;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rememberShotBytes requires an existing stat and does not emit webp in P1", () => {
    const { ctx } = rig(() => undefined);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-p1-shot-"));
    try {
      const missing = path.join(tmp, "missing.png");
      rememberShotBytes(ctx.state, missing, new Uint8Array([1, 2, 3, 4]), "png");
      expect(shotBytesOf(ctx.state, missing)).toBeNull();

      const present = path.join(tmp, "real.png");
      fs.writeFileSync(present, new Uint8Array([1, 2, 3, 4]));
      rememberShotBytes(ctx.state, present, new Uint8Array([1, 2, 3, 4]), "png");
      const entry = shotBytesOf(ctx.state, present);
      expect(entry?.mimeType).toBe("image/png");
      fs.unlinkSync(present);
      expect(shotBytesOf(ctx.state, present)).toBeNull();
    } finally {
      cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
