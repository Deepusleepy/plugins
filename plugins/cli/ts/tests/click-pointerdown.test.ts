import { describe, expect, test } from "bun:test";
import { clickStateChanged, expectInput } from "../src/browse/act/common.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import type { Element, Page } from "../src/browse/state/page.ts";

function fakePage(
  readCounts: () => Record<string, number>,
  readState: () => Record<string, unknown> | null,
  connected = () => true,
): Page {
  return {
    mainFrame: "MAIN",
    frames: new Map([["MAIN", { id: "MAIN", loader: "L1", parent: null, url: "https://app.test/", name: "", origin: "https://app.test" }]]),
    loader: () => "L1",
    async refreshFrames() {},
    async call(fn: string) {
      if (fn.includes("ardiaBrowseInputWatch")) return readCounts();
      if (fn.includes("aria-expanded")) return readState();
      if (fn.includes("el.isConnected")) return connected();
      return null;
    },
  } as unknown as Page;
}

const trigger: Element = { backendId: 1, frame: "MAIN", label: 'combobox "Country"', ref: "e4" } as unknown as Element;

describe("click confirmation for Radix pointerdown-only triggers", () => {
  test("confirms when pointerdown fires and aria-expanded/data-state flips even without mouseup/pointerup", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    let expanded = "false";
    let dataState = "closed";
    const page = fakePage(
      () => ({ ...counts }),
      () => ({ expanded, pressed: null, selected: null, ariaChecked: null, dataState, open: false, checked: null, controls: "radix-1" }),
    );
    await expectInput(
      page,
      "MAIN",
      async () => {
        counts.pointerdown += 1;
        expanded = "true";
        dataState = "open";
      },
      { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
      "The click",
      trigger,
      null,
      clickStateChanged(page, trigger),
    );
  });

  test("confirms immediately when pointerdown and pointercancel fire with zero mouse events", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    const page = fakePage(
      () => ({ ...counts }),
      () => ({ expanded: "false", pressed: null, selected: null, ariaChecked: null, dataState: "closed", open: false, checked: null, controls: null }),
    );
    await expectInput(
      page,
      "MAIN",
      async () => {
        counts.pointerdown += 1;
        counts.pointercancel += 1;
      },
      { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
      "The click",
      trigger,
      null,
      clickStateChanged(page, trigger),
    );
  });

  test("confirms when capture stopImmediatePropagation hides all events yet aria-expanded changes", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    let expanded = "false";
    const page = fakePage(
      () => ({ ...counts }),
      () => ({ expanded, pressed: null, selected: null, ariaChecked: null, dataState: null, open: false, checked: null, controls: null }),
    );
    await expectInput(
      page,
      "MAIN",
      async () => {
        expanded = "true";
      },
      { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
      "The click",
      trigger,
      null,
      clickStateChanged(page, trigger),
    );
  });

  test("confirms when pointerdown unmounts the clicked control before pointerup", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    let mounted = true;
    const page = fakePage(
      () => ({ ...counts }),
      () => (mounted ? { expanded: "false", pressed: null, selected: null, ariaChecked: null, dataState: "closed", open: false, checked: null, controls: null } : null),
      () => mounted,
    );
    await expectInput(
      page,
      "MAIN",
      async () => {
        counts.pointerdown += 1;
        mounted = false;
      },
      { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
      "The click",
      trigger,
      null,
      clickStateChanged(page, trigger),
    );
  });

  test("still reports input_not_delivered when zero events arrive and target state is unchanged", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    const page = fakePage(
      () => ({ ...counts }),
      () => ({ expanded: "false", pressed: null, selected: null, ariaChecked: null, dataState: "closed", open: false, checked: null, controls: null }),
    );
    let caught: unknown;
    try {
      await expectInput(
        page,
        "MAIN",
        async () => {},
        { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
        "The click",
        trigger,
        null,
        clickStateChanged(page, trigger),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowseError);
    expect((caught as BrowseError).code).toBe("input_not_delivered");
  });

  test("still reports target_replaced when zero events arrive and element detached before click", async () => {
    const counts = { mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, pointercancel: 0 };
    let mounted = true;
    const page = fakePage(
      () => ({ ...counts }),
      () => (mounted ? { expanded: "false", pressed: null, selected: null, ariaChecked: null, dataState: "closed", open: false, checked: null, controls: null } : null),
      () => mounted,
    );
    let caught: unknown;
    try {
      await expectInput(
        page,
        "MAIN",
        async () => {
          mounted = false;
        },
        { "mousedown|pointerdown": 1, "mouseup|pointerup|pointercancel": 1 },
        "The click",
        trigger,
        null,
        clickStateChanged(page, trigger),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrowseError);
    expect((caught as BrowseError).code).toBe("target_replaced");
  });
});
