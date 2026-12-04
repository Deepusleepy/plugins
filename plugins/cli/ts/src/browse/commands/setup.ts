import fs from "node:fs";
import { PyException, reprText } from "../../pylib/str.ts";
import { shield } from "../cdp/cancel.ts";
import { BrowseError, CdpError } from "../daemon-errors.ts";
import { REACT_HOOK } from "../js/index.ts";
import { flag } from "../metrics.ts";
import { controlSocket, socketProblem } from "../state/apptabs.ts";
import type { Page } from "../state/page.ts";
import type { State } from "../state/state.ts";
import type { Ctx } from "./ctx.ts";
import { startConsole } from "../capture/console.ts";
import { addInitScript } from "./pagejs.ts";

export const INSTANT_MOTION_RATE = 1000;

export function syncLeanLease(state: State): void {
  const active = [...state.pages.values()].some((other) => other.overrides.has("Ardia.setLeanMode"));
  if (active) state.leases.add("lean");
  else state.leases.delete("lean");
}

export function syncMotionLease(state: State): void {
  const active = [...state.pages.values()].some((other) => other.overrides.has("Animation.setPlaybackRate"));
  if (active) state.leases.add("motion");
  else state.leases.delete("motion");
}

export function effectiveMediaFeatures(page: Page, instantMotion: boolean): Record<string, string>[] | null {
  if (!instantMotion) return page.userMediaFeatures === null ? null : page.userMediaFeatures.map((item) => ({ ...item }));
  const base = (page.userMediaFeatures ?? []).filter((item) => item["name"] !== "prefers-reduced-motion").map((item) => ({ ...item }));
  base.push({ name: "prefers-reduced-motion", value: "reduce" });
  return base;
}

export type LeanModeResult = { mode: "engine" | "unsupported"; active: boolean };

export const LEAN_UNSUPPORTED =
  "this browser has no engine filter for lean mode, and blocking image, font and media URLs by name would also block the page's own fetches, so nothing is blocked";

export async function setLeanMode(state: State, page: Page, enabled: boolean): Promise<LeanModeResult> {
  const sock = controlSocket(state);
  if (sock !== null && socketProblem(sock) === null) {
    try {
      const reply = await page.send("Ardia.setLeanMode", { enabled });
      const active = typeof reply["enabled"] === "boolean" ? reply["enabled"] : enabled;
      if (enabled) {
        page.overrides.set("Ardia.setLeanMode", { enabled: true });
        flag("lean_mode", true);
      } else page.overrides.delete("Ardia.setLeanMode");
      syncLeanLease(state);
      return { mode: "engine", active };
    } catch (error) {
      if (!(error instanceof CdpError) || error.cdpCode !== -32601) throw error;
    }
  }
  page.overrides.delete("Ardia.setLeanMode");
  syncLeanLease(state);
  return { mode: "unsupported", active: false };
}

export type MotionResult = { active: boolean };

const motionQueues = new Map<string, Promise<unknown>>();
const MOTION_RATE_TRIES = 3;

function inMotionOrder<T>(target: string, work: () => Promise<T>): Promise<T> {
  const queued = (motionQueues.get(target) ?? Promise.resolve()).then(work, work);
  const settled = queued.then(
    () => {},
    () => {},
  );
  motionQueues.set(target, settled);
  void settled.then(() => {
    if (motionQueues.get(target) === settled) motionQueues.delete(target);
  });
  return queued;
}

function wantedRate(state: State, page: Page): number {
  return page.overrides.has("Animation.setPlaybackRate") || state.registry.motionClaim(page.targetId, "peek") > 0 ? INSTANT_MOTION_RATE : 1;
}

async function applyMotionRate(state: State, page: Page): Promise<void> {
  for (let tries = 0; tries < MOTION_RATE_TRIES; tries += 1) {
    const rate = wantedRate(state, page);
    await page.send("Animation.setPlaybackRate", { playbackRate: rate });
    if (wantedRate(state, page) === rate) return;
  }
}

export function setInstantMotion(state: State, page: Page, enabled: boolean): Promise<MotionResult> {
  return inMotionOrder(page.targetId, () => (enabled ? holdInstantMotion(state, page) : releaseInstantMotion(state, page)));
}

async function holdInstantMotion(state: State, page: Page): Promise<MotionResult> {
  const wasInstant = page.overrides.has("Animation.setPlaybackRate");
  const params = { playbackRate: INSTANT_MOTION_RATE };
  const letGo = (): void => {
    if (wasInstant) return;
    page.overrides.delete("Animation.setPlaybackRate");
    state.registry.motionClaim(page.targetId, "release");
  };
  await page.send("Animation.enable");
  page.overrides.set("Animation.setPlaybackRate", params);
  state.registry.motionClaim(page.targetId, "hold");
  try {
    await applyMotionRate(state, page);
  } catch (error) {
    letGo();
    syncMotionLease(state);
    throw error;
  }
  const features = effectiveMediaFeatures(page, true) as Record<string, string>[];
  try {
    await page.send("Emulation.setEmulatedMedia", { features });
  } catch (error) {
    letGo();
    try {
      await shield(() => applyMotionRate(state, page));
    } catch {
      page.overrides.set("Animation.setPlaybackRate", params);
    }
    syncMotionLease(state);
    throw error;
  }
  page.overrides.set("Emulation.setEmulatedMedia", { features });
  syncMotionLease(state);
  flag("instant_motion", true);
  return { active: true };
}

async function releaseInstantMotion(state: State, page: Page): Promise<MotionResult> {
  const wasInstant = page.overrides.has("Animation.setPlaybackRate");
  const others = state.registry.motionClaim(page.targetId, "release");
  page.overrides.delete("Animation.setPlaybackRate");
  if (others > 0) {
    saveUserMedia(page, effectiveMediaFeatures(page, false));
    syncMotionLease(state);
    return { active: true };
  }
  const restore = (): void => {
    if (!wasInstant) return;
    page.overrides.set("Animation.setPlaybackRate", { playbackRate: INSTANT_MOTION_RATE });
    state.registry.motionClaim(page.targetId, "hold");
  };
  try {
    await page.send("Animation.enable");
    await applyMotionRate(state, page);
  } catch (error) {
    restore();
    syncMotionLease(state);
    throw error;
  }
  const restored = effectiveMediaFeatures(page, false);
  if (page.overrides.has("Emulation.setEmulatedMedia") || restored !== null) {
    try {
      await page.send("Emulation.setEmulatedMedia", { features: restored ?? [] });
    } catch (error) {
      if (wasInstant) {
        restore();
        try {
          await shield(() => applyMotionRate(state, page));
        } catch {
          page.overrides.delete("Animation.setPlaybackRate");
          state.registry.motionClaim(page.targetId, "release");
        }
      }
      syncMotionLease(state);
      throw error;
    }
  }
  saveUserMedia(page, restored);
  syncMotionLease(state);
  return { active: wantedRate(state, page) === INSTANT_MOTION_RATE };
}

function saveUserMedia(page: Page, features: Record<string, string>[] | null): void {
  if (features !== null) page.overrides.set("Emulation.setEmulatedMedia", { features });
  else page.overrides.delete("Emulation.setEmulatedMedia");
}

export type ConsoleStarter = (ctx: Ctx, page: Page) => Promise<void>;
export const setupHooks: { startConsole: ConsoleStarter } = { startConsole: (ctx, page) => startConsole(ctx, page) };

const PY_ERRORS: Readonly<Record<string, [string, number]>> = {
  ENOENT: ["FileNotFoundError", 2],
  EACCES: ["PermissionError", 13],
  EPERM: ["PermissionError", 1],
  EISDIR: ["IsADirectoryError", 21],
  ENOTDIR: ["NotADirectoryError", 20],
  ELOOP: ["OSError", 62],
};

export const MAX_INIT_SCRIPT = 4 * 1024 * 1024;

function osError(error: unknown, file: string): PyException {
  const code = String((error as { code?: unknown }).code ?? "");
  const [type, errno] = PY_ERRORS[code] ?? ["OSError", Number((error as { errno?: unknown }).errno ?? 5)];
  const why = (error as Error).message.replace(/^[A-Z]+: /u, "").split(",")[0] ?? "error";
  const said = code === "ENOENT" ? "No such file or directory" : code === "EACCES" || code === "EPERM" ? "Permission denied" : code === "EISDIR" ? "Is a directory" : why;
  return new PyException(type, `[Errno ${Math.abs(errno)}] ${said}: ${reprText(file)}`);
}

export function decodeScript(bytes: Uint8Array, file: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new PyException("UnicodeDecodeError", `'utf-8' codec can't decode the file ${reprText(file)}: invalid UTF-8`);
  }
  return text.replace(/\r\n?/gu, "\n");
}

type Readable = { read(buffer: Buffer, offset: number, length: number, position: null): Promise<{ bytesRead: number }> };

function overCap(file: string): BrowseError {
  return new BrowseError(`--init-script ${file} is over ${MAX_INIT_SCRIPT / (1024 * 1024)} MB`, null, "bad_init_script");
}

export async function readCapped(handle: Readable, file: string): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const room = MAX_INIT_SCRIPT + 1 - total;
    const chunk = Buffer.alloc(Math.min(room, 256 * 1024));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > MAX_INIT_SCRIPT) throw overCap(file);
  }
  return decodeScript(Buffer.concat(chunks, total), file);
}

export async function readScript(file: string): Promise<string> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    throw osError(error, file);
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw new PyException("IsADirectoryError", `[Errno 21] Is a directory: ${reprText(file)}`);
    if (!info.isFile()) throw new BrowseError(`--init-script ${file} isn't a regular file (a pipe, socket or device can't be read as a script)`, null, "bad_init_script");
    return await readCapped(handle, file);
  } finally {
    await handle.close();
  }
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

export function takeOpenOptions(ctx: Ctx, options: Record<string, unknown>): void {
  const enable = list(ctx.options["enable"]);
  for (const value of list(options["enable"])) enable.push(...value.split(","));
  ctx.options["enable"] = enable;
  ctx.options["init_scripts"] = [...list(ctx.options["init_scripts"]), ...list(options["init_script"])];
  if (options["capture_console"]) ctx.options["capture_console"] = true;
  if (options["lean"]) ctx.options["lean"] = true;
  if (options["instant_motion"]) ctx.options["instant_motion"] = true;
}

export type PageModes = { lean: boolean; motion: boolean };

export function pageModes(page: Page): PageModes {
  const overrides = page.overrides;
  return { lean: overrides?.has("Ardia.setLeanMode") ?? false, motion: overrides?.has("Animation.setPlaybackRate") ?? false };
}

export async function withOpenModes<T>(ctx: Ctx, page: Page, work: () => Promise<T>, before: PageModes = pageModes(page)): Promise<T> {
  try {
    return await work();
  } catch (error) {
    await shield(async () => {
      const after = pageModes(page);
      if (after.motion && !before.motion) await setInstantMotion(ctx.state, page, false).catch(() => ({ active: true }));
      if (after.lean && !before.lean) await setLeanMode(ctx.state, page, false).catch(() => ({ mode: "unsupported", active: true }));
    });
    throw error;
  }
}

export async function applyOpenOptions(ctx: Ctx, page: Page): Promise<void> {
  for (const feature of list(ctx.options["enable"])) {
    if (feature !== "react-devtools") throw new BrowseError(`Unknown --enable feature: ${feature} (react-devtools)`);
    if (![...page.initScripts.values()].includes("react")) await addInitScript(ctx.state, page, REACT_HOOK, "react");
  }
  for (const file of list(ctx.options["init_scripts"])) await addInitScript(ctx.state, page, await readScript(ctx.path(file)), null);
  if (ctx.options["capture_console"]) {
    await setupHooks.startConsole(ctx, page);
  }
  if (ctx.options["lean"]) {
    await setLeanMode(ctx.state, page, true);
  }
  if (ctx.options["instant_motion"]) {
    await setInstantMotion(ctx.state, page, true);
  }
}
