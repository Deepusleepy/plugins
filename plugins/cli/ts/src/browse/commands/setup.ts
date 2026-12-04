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

export const LEAN_BLOCKED_EXTENSIONS: readonly string[] = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "avif",
  "gif",
  "ico",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "mp4",
  "webm",
  "m4v",
  "mov",
  "mp3",
  "m4a",
  "ogg",
  "wav",
];
export const LEAN_BLOCKED_PATTERNS: readonly { urlPattern: string; block: true }[] = LEAN_BLOCKED_EXTENSIONS.flatMap((ext) => [
  { urlPattern: `http{s}?://*:*/*.${ext}`, block: true as const },
  { urlPattern: `http{s}?://*:*/*.${ext.toUpperCase()}`, block: true as const },
]);
export const INSTANT_MOTION_RATE = 1000;

export function syncLeanLease(state: State): void {
  const active = [...state.pages.values()].some((other) => other.overrides.has("Ardia.setLeanMode") || other.overrides.has("Network.setBlockedURLs"));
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

export type LeanModeResult = { mode: "engine" | "network"; active: boolean };

export async function setLeanMode(state: State, page: Page, enabled: boolean): Promise<LeanModeResult> {
  const sock = controlSocket(state);
  if (sock !== null && socketProblem(sock) === null) {
    try {
      const reply = await page.send("Ardia.setLeanMode", { enabled });
      const active = typeof reply["enabled"] === "boolean" ? reply["enabled"] : enabled;
      if (enabled) {
        page.overrides.set("Ardia.setLeanMode", { enabled: true });
        if (page.overrides.has("Network.setBlockedURLs")) {
          await page.enableNetwork();
          await page.send("Network.setBlockedURLs", { urlPatterns: [] });
          page.overrides.delete("Network.setBlockedURLs");
        }
        flag("lean_mode", true);
      } else {
        page.overrides.delete("Ardia.setLeanMode");
        if (page.overrides.has("Network.setBlockedURLs")) {
          await page.enableNetwork();
          await page.send("Network.setBlockedURLs", { urlPatterns: [] });
          page.overrides.delete("Network.setBlockedURLs");
        }
      }
      syncLeanLease(state);
      return { mode: "engine", active };
    } catch (error) {
      if (!(error instanceof CdpError) || error.cdpCode !== -32601) throw error;
    }
  }
  if (enabled) {
    await page.enableNetwork();
    const params = { urlPatterns: LEAN_BLOCKED_PATTERNS.map((item) => ({ ...item })) };
    await page.send("Network.setBlockedURLs", params);
    page.overrides.set("Network.setBlockedURLs", params);
    page.overrides.delete("Ardia.setLeanMode");
    flag("lean_mode", true);
  } else {
    if (page.overrides.has("Network.setBlockedURLs")) {
      await page.enableNetwork();
      await page.send("Network.setBlockedURLs", { urlPatterns: [] });
      page.overrides.delete("Network.setBlockedURLs");
    }
    page.overrides.delete("Ardia.setLeanMode");
  }
  syncLeanLease(state);
  return { mode: "network", active: enabled };
}

export async function setInstantMotion(state: State, page: Page, enabled: boolean): Promise<void> {
  const wasInstant = page.overrides.has("Animation.setPlaybackRate");
  if (enabled) {
    await page.send("Animation.enable");
    const params = { playbackRate: INSTANT_MOTION_RATE };
    await page.send("Animation.setPlaybackRate", params);
    const features = effectiveMediaFeatures(page, true) as Record<string, string>[];
    try {
      await page.send("Emulation.setEmulatedMedia", { features });
    } catch (error) {
      let rolledBack = false;
      try {
        await shield(() => page.send("Animation.setPlaybackRate", { playbackRate: wasInstant ? INSTANT_MOTION_RATE : 1 }));
        rolledBack = true;
      } catch {}
      if (!rolledBack) {
        page.overrides.set("Animation.setPlaybackRate", params);
        syncMotionLease(state);
      }
      throw error;
    }
    page.overrides.set("Animation.setPlaybackRate", params);
    page.overrides.set("Emulation.setEmulatedMedia", { features });
    syncMotionLease(state);
    flag("instant_motion", true);
  } else {
    await page.send("Animation.enable");
    await page.send("Animation.setPlaybackRate", { playbackRate: 1 });
    const restored = effectiveMediaFeatures(page, false);
    if (page.overrides.has("Emulation.setEmulatedMedia") || restored !== null) {
      try {
        await page.send("Emulation.setEmulatedMedia", { features: restored ?? [] });
      } catch (error) {
        if (wasInstant) {
          let rolledBack = false;
          try {
            await shield(() => page.send("Animation.setPlaybackRate", { playbackRate: INSTANT_MOTION_RATE }));
            rolledBack = true;
          } catch {}
          if (!rolledBack) {
            page.overrides.delete("Animation.setPlaybackRate");
            syncMotionLease(state);
          }
        }
        throw error;
      }
    }
    page.overrides.delete("Animation.setPlaybackRate");
    if (restored !== null) page.overrides.set("Emulation.setEmulatedMedia", { features: restored });
    else page.overrides.delete("Emulation.setEmulatedMedia");
    syncMotionLease(state);
  }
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
