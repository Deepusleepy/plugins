import { describe, expect, test } from "bun:test";
import { fill, trimAutofillSuffix } from "../src/browse/act/fields.ts";
import { Input } from "../src/browse/input/input.ts";
import { Element, type Page } from "../src/browse/state/page.ts";

type FakeInputEl = {
  isConnected: boolean;
  tagName: string;
  type: string;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  events: string[];
  throwSelectionRange?: boolean;
  autofilled?: boolean;
  matches(selector: string): boolean;
  setSelectionRange(start: number, end: number): void;
  dispatchEvent(event: Event): boolean;
};

function makeFakeInput(initial: Partial<FakeInputEl>): FakeInputEl {
  const el: FakeInputEl = {
    isConnected: true,
    tagName: "INPUT",
    type: "text",
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    events: [],
    matches(selector: string) {
      return Boolean(this.autofilled) && (selector === ":autofill" || selector === ":-webkit-autofill");
    },
    setSelectionRange(start: number, end: number) {
      if (this.throwSelectionRange) throw new Error("InvalidStateError");
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    dispatchEvent(event: Event) {
      this.events.push(event.type);
      return true;
    },
    ...initial,
  };
  return el;
}

function makeFakePage(
  el: FakeInputEl,
  onBackspace: (el: FakeInputEl) => void,
  combo: string | null = null,
): { page: Page; backspaces: number[] } {
  const backspaces: number[] = [];
  const state = {
    secrets: new Map(),
    frames: new Map(),
  };
  const page = {
    mainFrame: "MAIN",
    state,
    frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
    loader: () => "L1",
    async refreshFrames() {},
    async requireVisible() {},
    async focusElement() {},
    async call(fn: string, args: unknown[] = []) {
      if (fn.includes("HOLDS_FOCUS") || fn.includes("holdsFocus")) return true;
      if (fn.includes("el.isConnected") && fn.includes("selectionStart")) {
        const exec = new Function("globalThis", "ardiaBrowse", `return (${fn});`);
        const runner = exec({ ardiaBrowse: { comboKind: () => combo } }, { comboKind: () => combo }) as (target: FakeInputEl, expected: string) => unknown;
        return runner(el, String(args[1] ?? ""));
      }
      if (fn.includes("HTMLInputElement.prototype")) {
        const exec = new Function(
          "HTMLInputElement",
          "HTMLTextAreaElement",
          "Event",
          `return (${fn});`,
        );
        const runner = exec({ prototype: {} }, { prototype: {} }, Event) as (target: FakeInputEl, expected: string) => unknown;
        return runner(el, String(args[1] ?? ""));
      }
      return null;
    },
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === "Input.dispatchKeyEvent" && params["key"] === "Backspace" && params["type"] === "rawKeyDown") {
        backspaces.push(1);
        onBackspace(el);
      }
      return {};
    },
  } as unknown as Page;
  bindInput(page);
  return { page, backspaces };
}

function bindInput(page: Page): void {
  const input = new Input(page);
  input.bind(null);
  (page as unknown as { input: Input }).input = input;
}

const field = new Element("MAIN", "OBJ-1", 1, 'input "Name"');

async function fillText(text: string, completion: string | null) {
    const el = makeFakeInput({ value: "", selectionStart: 0, selectionEnd: 0 });
    const counts = { beforeinput: 0, input: 0, keydown: 0, keyup: 0 };
    const calls: string[] = [];
    const typed = (text: string) => {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      el.value = el.value.slice(0, start) + text + el.value.slice(end);
      el.selectionStart = el.value.length;
      el.selectionEnd = el.value.length;
      if (completion !== null && completion.startsWith(el.value) && el.value.length < completion.length) {
        el.selectionStart = el.value.length;
        el.value = completion;
        el.selectionEnd = completion.length;
      }
    };
    const page = {
      mainFrame: "MAIN",
      state: { secrets: new Map(), frames: new Map() },
      frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
      loader: () => "L1",
      async refreshFrames() {},
      async requireVisible() {},
      async focusElement() {},
      async hidden() {
        return false;
      },
      async call(fn: string, args: unknown[] = []) {
        calls.push(fn);
        if (fn.includes("ardiaBrowse.info")) return { tag: "input", type: "text", editable: true, disabled: false, value: el.value, focused: true };
        if (fn.includes("ardiaBrowseInputWatch")) return { ...counts };
        if (fn.includes("HTMLInputElement.prototype")) {
          const exec = new Function("HTMLInputElement", "HTMLTextAreaElement", "Event", `return (${fn});`);
          return (exec({ prototype: {} }, { prototype: {} }, Event) as (target: FakeInputEl, expected: string) => unknown)(el, String(args[1] ?? ""));
        }
        if (fn.includes("el.isConnected") && fn.includes("selectionStart")) {
          const exec = new Function(`return (${fn});`);
          return (exec() as (target: FakeInputEl, expected: string) => unknown)(el, String(args[1] ?? ""));
        }
        if (fn.includes("el.isConnected")) return true;
        if (fn.includes("maxLength")) return { tag: "input", type: "text", value: el.value, length: el.value.length, secret: false, maxLength: -1, autocomplete: "", hint: "", combo: null };
        if (fn.includes("document.activeElement") || fn.includes("activeElement")) return true;
        return null;
      },
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === "Input.insertText") {
          counts.beforeinput += 1;
          counts.input += 1;
          typed(String(params["text"] ?? ""));
        }
        if (method === "Input.dispatchKeyEvent") {
          if (params["type"] === "rawKeyDown" || params["type"] === "keyDown") {
            counts.keydown += 1;
            if (params["key"] === "Backspace" && el.selectionStart !== null && el.selectionEnd !== null && el.selectionEnd > el.selectionStart) {
              el.value = el.value.slice(0, el.selectionStart) + el.value.slice(el.selectionEnd);
              el.selectionEnd = el.selectionStart;
            } else if (typeof params["text"] === "string") {
              counts.input += 1;
              typed(params["text"]);
            }
          }
          if (params["type"] === "keyUp") counts.keyup += 1;
        }
        return {};
      },
    } as unknown as Page;
    bindInput(page);
    const [, , readback] = await fill(page, field, text, false);
    return { el, readback, calls };
}

describe("fill trims inline browser autofill suffixes", () => {
  test("deletes a selected inline autofill suffix with Backspace and leaves the exact intended value", async () => {
    const el = makeFakeInput({ value: "alice@example.com", selectionStart: 5, selectionEnd: 17 });
    const { page, backspaces } = makeFakePage(el, (target) => {
      if (target.selectionStart !== null && target.selectionEnd !== null && target.selectionEnd > target.selectionStart) {
        target.value = target.value.slice(0, target.selectionStart) + target.value.slice(target.selectionEnd);
        target.selectionEnd = target.selectionStart;
      }
    });
    const trimmed = await trimAutofillSuffix(page, field, "alice");
    expect(trimmed).toBe(true);
    expect(backspaces).toHaveLength(1);
    expect(el.value).toBe("alice");
  });

  test("selects and deletes an unselected suffix on a field the browser marks as autofilled", async () => {
    const el = makeFakeInput({ value: "alice@example.com", selectionStart: 17, selectionEnd: 17, autofilled: true });
    const { page, backspaces } = makeFakePage(el, (target) => {
      if (target.selectionStart !== null && target.selectionEnd !== null && target.selectionEnd > target.selectionStart) {
        target.value = target.value.slice(0, target.selectionStart) + target.value.slice(target.selectionEnd);
        target.selectionEnd = target.selectionStart;
      }
    });
    const trimmed = await trimAutofillSuffix(page, field, "alice");
    expect(trimmed).toBe(true);
    expect(backspaces).toHaveLength(1);
    expect(el.value).toBe("alice");
  });

  test("falls back to direct value setting with input and change events on email inputs where setSelectionRange throws", async () => {
    const el = makeFakeInput({ type: "email", value: "alice@example.com", selectionStart: null, selectionEnd: null, throwSelectionRange: true, autofilled: true });
    const { page, backspaces } = makeFakePage(el, () => {});
    const trimmed = await trimAutofillSuffix(page, field, "alice");
    expect(trimmed).toBe(true);
    expect(backspaces).toHaveLength(0);
    expect(el.value).toBe("alice");
    expect(el.events).toEqual(["input", "change"]);
  });

  test("enforces exact intended value if Backspace did not clear a sticky autofill suffix", async () => {
    const el = makeFakeInput({ value: "alice@example.com", selectionStart: 5, selectionEnd: 17 });
    const { page, backspaces } = makeFakePage(el, () => {});
    const trimmed = await trimAutofillSuffix(page, field, "alice");
    expect(trimmed).toBe(true);
    expect(backspaces).toHaveLength(1);
    expect(el.value).toBe("alice");
    expect(el.events).toEqual(["input", "change"]);
  });

  test("does nothing when the input already holds the exact intended value or a formatted phone number", async () => {
    const exact = makeFakeInput({ value: "alice", selectionStart: 5, selectionEnd: 5 });
    const { page: exactPage, backspaces: exactBs } = makeFakePage(exact, () => {});
    expect(await trimAutofillSuffix(exactPage, field, "alice")).toBe(false);
    expect(exactBs).toHaveLength(0);

    const formatted = makeFakeInput({ value: "(555) 123-4567", selectionStart: 14, selectionEnd: 14 });
    const { page: fmtPage, backspaces: fmtBs } = makeFakePage(formatted, () => {});
    expect(await trimAutofillSuffix(fmtPage, field, "5551234567")).toBe(false);
    expect(fmtBs).toHaveLength(0);
    expect(formatted.value).toBe("(555) 123-4567");
  });

  test("leaves a longer value alone when nothing is selected and the browser did not autofill it", async () => {
    const el = makeFakeInput({ value: "alice.smith", selectionStart: 11, selectionEnd: 11 });
    const { page, backspaces } = makeFakePage(el, () => {});
    expect(await trimAutofillSuffix(page, field, "alice")).toBe(false);
    expect(backspaces).toHaveLength(0);
    expect(el.value).toBe("alice.smith");
    expect(el.events).toEqual([]);
  });

  test("replaces a case-changed selected completion without Backspace", async () => {
    const el = makeFakeInput({ value: "Alice@example.com", selectionStart: 5, selectionEnd: 17 });
    const { page, backspaces } = makeFakePage(el, () => {});
    expect(await trimAutofillSuffix(page, field, "alice")).toBe(true);
    expect(backspaces).toHaveLength(0);
    expect(el.value).toBe("alice");
    expect(el.events).toEqual(["input", "change"]);
  });

  test("fill on an empty text input ends with the typed text when the browser completes it inline", async () => {
    const { el, readback, calls } = await fillText("alice", "alice@example.com");
    expect(el.value).toBe("alice");
    expect(readback?.status).toBe("ok");
    expect(calls.filter((fn) => fn.includes("maxLength"))).toHaveLength(2);
  });

  test("a fill the browser doesn't complete reads the field once and makes no autofill call", async () => {
    const { el, readback, calls } = await fillText("alice", null);
    expect(el.value).toBe("alice");
    expect(readback?.status).toBe("ok");
    expect(calls.filter((fn) => fn.includes(":autofill"))).toEqual([]);
    expect(calls.filter((fn) => fn.includes("maxLength"))).toHaveLength(1);
  });

  test("does not run autofill trimming on secret password fields during fill", async () => {
    const called: string[] = [];
    const counts = { beforeinput: 0, input: 0, keydown: 0, keyup: 0 };
    const page = {
      mainFrame: "MAIN",
      state: { secrets: new Map(), frames: new Map() },
      frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
      loader: () => "L1",
      async refreshFrames() {},
      async requireVisible() {},
      async focusElement() {},
      async hidden() {
        return false;
      },
      async call(fn: string) {
        called.push(fn);
        if (fn.includes("ardiaBrowse.info")) return { tag: "input", type: "password", editable: true, disabled: false, value: "", focused: true };
        if (fn.includes("el.isConnected") && !fn.includes("selectionStart")) return true;
        if (fn.includes("HOLDS_FOCUS") || fn.includes("holdsFocus")) return true;
        if (fn.includes("ardiaBrowseInputWatch")) return { ...counts };
        if (fn.includes("READ_FIELD") || fn.includes("maxLength")) return { tag: "input", type: "password", value: null, length: 3, secret: true, maxLength: -1, autocomplete: "", hint: "", combo: null };
        return null;
      },
      async send(method: string, params: Record<string, unknown> = {}) {
        if (method === "Input.dispatchKeyEvent") {
          if (params["type"] === "rawKeyDown" || params["type"] === "keyDown") counts.keydown += 1;
          if (params["type"] === "keyUp") counts.keyup += 1;
        }
        return {};
      },
    } as unknown as Page;
    bindInput(page);
    await fill(page, field, "abc", false);
    expect(called.some((fn) => fn.includes(":autofill"))).toBe(false);
  });
});
