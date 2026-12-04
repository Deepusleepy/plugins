import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Float, type Value } from "../../json.ts";
import { armWatchdog, disarmWatchdog, peerUid, removeDirAt, renameExclusiveAt } from "../../libc.ts";
import { ancestry, fromChain } from "../../caller.ts";
import { codeJsonAnswer, decorateFailure } from "../answer-codes.ts";
import { allowedFlags, commandName } from "../args.ts";
import { cleanMetrics, outputChars } from "../answer.ts";
import { AUTO_LOCK, AUTO_REGISTRY, EVICT_TOKEN, readRegistry, reservationHolds, withRegistry, writeRegistry } from "../session.ts";
import { codeOf, uid } from "../../paths.ts";
import { formatG, roundHalfEven } from "../../pylib/format.ts";
import { PyException } from "../../pylib/str.ts";
import { Cancelled, currentSignal, withSignal } from "../cdp/cancel.ts";
import { BrowseError, ConnectionLost, Unreachable } from "../daemon-errors.ts";
import { type Endpoint, EndpointError, resolve, resolveInstance } from "../endpoint.ts";
import { BEHIND_SCRIPT_WAIT, commandLimit, QUEUE_WAIT, queueWait } from "../limits.ts";
import { active, answerFields, begin, failedStep, flag, type Metrics } from "../metrics.ts";
import { browseDir, closeFd, listNames, openPrivateDirAt, PathError, sameSocket, type SocketId, socketIsOurs, takeLock, unlinkQuietly, writePrivateJson } from "../paths.ts";
import * as temptabs from "../state/temptabs.ts";
import { wallSeconds } from "../tokens.ts";
import { release as releaseClaims } from "./claims.ts";
import { type DaemonConfig } from "./config.ts";
import { type Grant, TabScheduler } from "./scheduler.ts";
import { laneOf, SESSION_LANE } from "./lanes.ts";
import { bindCommandLock } from "../capture/store.ts";
import { closeCaptures } from "../capture/close.ts";
import { type Caller, parseCaller } from "./announce.ts";
import { log } from "./log.ts";
import { canonical } from "./names.ts";
import { type Answer, encodeAnswer, joinedBatch, MAX_REQUEST, MAX_RESPONSE, type Options, pyValue, render, Result, timedOut } from "./render.ts";
import { redact } from "../../redact.ts";
import { parseText } from "../../json.ts";
import { dispatch, hooks } from "../commands/index.ts";
import { Ctx } from "../commands/ctx.ts";
import { warmSpare } from "../script/host.ts";
import { State } from "../state/state.ts";
import { appCall, appTabMap } from "../state/apptabs.ts";
import { heldAppTabs, recentlyUsed, shouldScan, TabHolds } from "./holds.ts";
import { Call, finishThin, reportException } from "../../telemetry.ts";
import { buildStamp, cliVersion, isDevBuild } from "../../version.ts";

let commandsReady: Promise<void> | null = null;
function ensureCommands(): Promise<void> {
  if (commandsReady === null) {
    commandsReady = import("../commands/all.ts")
      .then(() => undefined)
      .catch((error) => {
        commandsReady = null;
        throw error;
      });
  }
  return commandsReady;
}

export const CONNECTED_IDLE = 30.0;
export const DEFAULT_DAEMON_IDLE = 3600.0;
export const SETTLE_TIMEOUT = 5.0;
export const CLEANUP_TIMEOUT = 10.0;
export const WATCH_INTERVAL = 2.0;
export const EXIT_GRACE = 3.0;
export const READ_TIMEOUT = 30.0;
export const SHUTDOWN_EXIT = 1;

export function settledError(error: BrowseError, browser: { readonly alive: boolean; readonly closedByUs: boolean } | null): { error: BrowseError; lost: boolean } {
  if (error instanceof ConnectionLost) return { error, lost: true };
  if (browser === null || browser.alive || browser.closedByUs) return { error, lost: false };
  if (error.cause instanceof ConnectionLost) return { error, lost: true };
  return { error: new ConnectionLost(), lost: true };
}

type Request = Record<string, unknown>;
type Running = { name: string; since: number };

function monotonic(): number {
  return performance.now() / 1000;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function socketFd(socket: net.Socket): number | null {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } })._handle;
  return typeof handle?.fd === "number" ? handle.fd : null;
}

export class Gone extends Error {}

export class Daemon {
  readonly dirFd: number;
  readonly key: string;
  readonly sock: string;
  readonly lockFd: number | null;
  readonly state: State;
  readonly lock = new TabScheduler();
  pending = 0;
  last = monotonic();
  stopping = false;
  private holdsOf: TabHolds | null = null;
  private scannedAt = Number.NEGATIVE_INFINITY;
  closing = 0;
  running: Running | null = null;
  closeAfterBatch = false;
  readonly active = new Set<{ done: Promise<unknown>; stop: AbortController; startedAt: number }>();
  sockId: SocketId | null = null;
  readonly idleLimit: number;
  connectedIdle = CONNECTED_IDLE;
  settleTimeout = SETTLE_TIMEOUT;
  cleanupTimeout = CLEANUP_TIMEOUT;
  closeTimeout = CLEANUP_TIMEOUT;
  closeWait = BEHIND_SCRIPT_WAIT;
  watchdog: { arm(dir: number, name: string, dev: bigint, ino: bigint, ms: number, code: number): number; disarm(): number } = {
    arm: armWatchdog,
    disarm: disarmWatchdog,
  };
  exit: (code: number) => void = (code) => process.exit(code);
  private watchdogState: "idle" | "armed" | "failed" = "idle";
  private stopNow: () => void = () => {};
  private readonly stopped: Promise<void>;
  private server: net.Server | null = null;
  private readonly persistentSockets = new Set<{ stopAccepting: () => void; drain: () => Promise<void>; destroy: () => void }>();
  private readonly callerCache = new Map<string, Caller | null>();
  private readonly recordedThinIds = new Map<string, number>();
  private readonly outstandingThinIds = new Set<string>();
  private readonly cancelledThinIds = new Set<string>();
  private lastAutoTouchSec = -1;
  private lastAutoTouchStat = "";

  constructor(readonly config: DaemonConfig) {
    this.dirFd = browseDir(config.dataRoot);
    this.key = config.key;
    this.sock = `${this.key}.sock`;
    try {
      this.lockFd = takeLock(`${this.key}.lock`, this.dirFd);
    } catch (error) {
      closeFd(this.dirFd);
      throw error;
    }
    this.state = new State(
      { session: config.session, key: config.key, owner: config.owner, browseFd: this.dirFd, noAutoDialog: config.noAutoDialog, pinTab: config.pinTab, dataDir: config.dataDir, dataRoot: config.dataRoot },
      () => this.resolveEndpoint(),
    );
    bindCommandLock(this.state, this.lock);
    this.state.tabBusy = (targetId) => this.lock.holds(targetId);
    this.idleLimit = (config.idleTimeoutMs || DEFAULT_DAEMON_IDLE * 1000) / 1000;
    this.stopped = new Promise((resolve) => {
      this.stopNow = resolve;
    });
  }

  async resolveEndpoint(): Promise<Endpoint> {
    try {
      return await resolve({ ws: this.config.ws, port: this.config.port, data_dir: this.config.dataDir });
    } catch (error) {
      if (error instanceof EndpointError) throw new Unreachable(error.message);
      throw error;
    }
  }

  async resolveInstance(): Promise<string | null> {
    try {
      return await resolveInstance({ ws: this.config.ws, port: this.config.port, data_dir: this.config.dataDir });
    } catch (error) {
      if (error instanceof EndpointError) throw new Unreachable(error.message);
      throw error;
    }
  }

  leases(): Set<string> {
    return this.state.activeLeases();
  }

  private enterFolder(): void {
    process.chdir(path.join(this.config.dataRoot, "Browse"));
    const here = fs.statSync(".", { bigint: true });
    const held = fs.fstatSync(this.dirFd, { bigint: true });
    if (here.dev !== held.dev || here.ino !== held.ino) throw new PathError("the Browse folder changed while the daemon started");
  }

  private bindFolder(): number {
    const name = `.${this.key}.bind`;
    let stale: number | null = null;
    try {
      stale = openPrivateDirAt(this.dirFd, name, false);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
    }
    if (stale !== null) {
      try {
        for (const entry of listNames(stale)) unlinkQuietly(entry, stale);
      } finally {
        closeFd(stale);
      }
      removeDirAt(this.dirFd, name);
    }
    return openPrivateDirAt(this.dirFd, name, true);
  }

  private listen(): Promise<net.Server> {
    const folder = `.${this.key}.bind`;
    const bindFd = this.bindFolder();
    const previous = process.umask(0o177);
    return new Promise<net.Server>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        this.handle(socket).catch((error: unknown) => log.exception("request failed", error));
      });
      server.once("error", reject);
      server.listen(`${folder}/s`, () => {
        server.off("error", reject);
        try {
          const bound = socketIsOurs("s", bindFd);
          if (bound === null) throw new PathError("the daemon's socket vanished before it was published");
          try {
            renameExclusiveAt(bindFd, "s", this.dirFd, this.sock);
          } catch (error) {
            if (codeOf(error) === "EEXIST") throw new PathError(`${this.sock} appeared while the daemon started`);
            throw error;
          }
          if (!sameSocket(socketIsOurs(this.sock, this.dirFd), bound)) throw new PathError(`${this.sock} changed while the daemon published it`);
          this.sockId = bound;
        } catch (error) {
          server.close();
          reject(error);
          return;
        }
        resolve(server);
      });
    }).finally(() => {
      process.umask(previous);
      try {
        unlinkQuietly("s", bindFd);
      } catch {}
      closeFd(bindFd);
      try {
        removeDirAt(this.dirFd, folder);
      } catch {}
    });
  }

  private dropSocket(): void {
    try {
      if (this.sockId !== null && sameSocket(socketIsOurs(this.sock, this.dirFd), this.sockId)) unlinkQuietly(this.sock, this.dirFd);
    } catch {}
  }

  private enterStopping(): void {
    this.stopping = true;
    for (const entry of this.persistentSockets) entry.stopAccepting();
    if (this.watchdogState !== "idle") return;
    const id = this.sockId ?? { dev: 0n, ino: 0n };
    let result: number;
    try {
      result = this.watchdog.arm(this.dirFd, this.sock, id.dev, id.ino, (this.settleTimeout + this.cleanupTimeout) * 1000, SHUTDOWN_EXIT);
    } catch {
      result = -1;
    }
    if (result === 0) {
      this.watchdogState = "armed";
      return;
    }
    this.watchdogState = "failed";
    log.warning("the shutdown watchdog couldn't be armed; exiting now");
    this.dropSocket();
    this.exit(SHUTDOWN_EXIT);
  }

  async run(onReady?: () => void): Promise<number> {
    if (this.lockFd === null) return 0;
    this.enterFolder();
    if (socketIsOurs(this.sock, this.dirFd)) unlinkQuietly(this.sock, this.dirFd);
    this.server = await this.listen();
    writePrivateJson(
      `${this.key}.json`,
      this.dirFd,
      new Map<string, Value>([
        ["session", this.state.session],
        ["namespace", this.config.namespace],
        ["endpoint", this.config.endpointLabel],
        ["pid", BigInt(process.pid)],
        ["started", BigInt(Math.trunc(wallSeconds()))],
        ["build", buildStamp()],
      ]),
    );
    const onSignal = () => this.beginStop();
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, onSignal);
    let idle: ReturnType<typeof setInterval> | null = null;
    let watch: ReturnType<typeof setInterval> | null = null;
    try {
      onReady?.();
      if (!this.stopping) {
        void ensureCommands().catch((error: unknown) => log.exception("command preload failed", error));
        warmSpare();
      }
      idle = setInterval(() => this.idleTick().catch((error: unknown) => log.exception("idle check failed", error)), 1000);
      let watching = false;
      watch = setInterval(() => {
        if (watching) return;
        watching = true;
        this.watchTick()
          .catch((error: unknown) => log.exception("watch failed", error))
          .finally(() => {
            watching = false;
          });
      }, WATCH_INTERVAL * 1000);
      await this.stopped;
    } finally {
      this.enterStopping();
      this.server.close();
      if (idle !== null) clearInterval(idle);
      if (watch !== null) clearInterval(watch);
      for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.off(signal, onSignal);
    }
    if (this.watchdogState === "failed") return SHUTDOWN_EXIT;
    await this.settle();
    await this.cleanup();
    if (this.watchdogState === "armed" && this.watchdog.disarm() !== 0) {
      log.warning("the shutdown watchdog fired while cleanup finished; waiting for it to exit");
      await new Promise(() => {});
    }
    closeFd(this.lockFd);
    return 0;
  }

  beginStop(): void {
    if (this.server !== null) this.enterStopping();
    else this.stopping = true;
    this.stopNow();
  }

  async settle(): Promise<void> {
    const active = [...this.active];
    if (active.length === 0) return;
    let settled = false;
    await within(
      Promise.allSettled(active.map((task) => task.done)).then(() => {
        settled = true;
      }),
      this.settleTimeout,
    );
    if (settled) return;
    for (const task of active) task.stop.abort(new Cancelled());
    for (const entry of [...this.persistentSockets]) {
      entry.stopAccepting();
      entry.destroy();
    }
    await within(Promise.allSettled(active.map((task) => task.done)), this.cleanupTimeout);
  }

  refuseClosing(options: Options, name: string): Answer {
    return render(options, null, new BrowseError(`Session ${this.state.session} is closing; start a new command after it ends`, null, "session_closing"), name);
  }

  async cleanup(): Promise<void> {
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new Cancelled()), this.cleanupTimeout * 1000);
    try {
      await within(
        withSignal(budget.signal, () => this.cleanupInner()),
        this.cleanupTimeout,
      );
    } catch (error) {
      log.exception("cleanup failed", error);
    } finally {
      clearTimeout(timer);
    }
    this.dropSocket();
    try {
      unlinkQuietly(`${this.key}.json`, this.dirFd);
    } catch {}
    try {
      releaseClaims(this.dirFd, this.key);
    } catch {}
    try {
      this.state.registry.forget();
    } catch {}
  }

  private async cleanupInner(): Promise<void> {
    const entries = [...this.persistentSockets];
    for (const entry of entries) entry.stopAccepting();
    if (entries.length > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled(entries.map((entry) => entry.drain())),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    for (const entry of entries) entry.destroy();
    this.persistentSockets.clear();
    await this.holds.close();
    await temptabs.drain(this.state);
    if (this.state.connected) {
      for (const page of [...this.state.pages.values()]) if (page.sessionId && page.input.releaseAll) await page.input.releaseAll();
      await closeCaptures(this.state);
    }
    if (hooks.shutdown) await hooks.shutdown();
    await this.state.disconnect();
  }

  async idleTick(): Promise<void> {
    const now = monotonic();
    if (this.state.lost || this.state.restarted) {
      if (this.pending === 0 || now - this.last > EXIT_GRACE) this.stopNow();
      return;
    }
    if (this.state.connected) {
      if (this.pending === 0 && !this.lock.locked && this.leases().size === 0 && !this.state.holding() && now - this.last > this.connectedIdle) {
        await this.lock.acquire();
        try {
          if (this.pending === 0 && this.leases().size === 0 && !this.state.holding()) await this.state.disconnect();
        } finally {
          this.lock.release();
        }
      }
    } else if (this.pending === 0 && this.persistentSockets.size === 0 && now - this.last > this.idleLimit) this.stopNow();
  }

  async watchTick(): Promise<void> {
    const browser = this.state.browser;
    if (browser !== null && browser.link !== null && browser.link.lost && !browser.closedByUs) {
      this.state.lost = true;
      log.info("Ardia closed the connection; this daemon ends");
      return;
    }
    if (browser === null && this.state.instance !== null && this.pending === 0) {
      let instance: string | null;
      try {
        instance = await this.resolveInstance();
      } catch (error) {
        if (error instanceof BrowseError) {
          this.stopNow();
          return;
        }
        throw error;
      }
      if (instance !== this.state.instance) this.stopNow();
    }
    await this.renewHolds();
  }

  private get holds(): TabHolds {
    this.holdsOf ??= new TabHolds(
      this.key,
      (method, params) => appCall(this.state, method, params),
      (why) => log.warning(`Ardia refused to keep this session's tabs loaded (${why}); trying again in a minute`),
    );
    return this.holdsOf;
  }

  private async renewHolds(): Promise<void> {
    if (this.stopping) return;
    const now = monotonic();
    const recent = recentlyUsed(this.state.usedAt, now, [...this.active].map((task) => task.startedAt));
    for (const target of this.state.usedAt.keys()) if (!recent.includes(target)) this.state.usedAt.delete(target);
    const live = (target: string) => this.state.targetInfos.has(target);
    const unmapped = [...new Set([...recent.filter((target) => live(target) && !this.state.appTabs.has(target)), ...this.state.unrecordedCreated()])];
    if (this.state.connected && shouldScan(unmapped, this.state.usedAt, this.scannedAt, now)) {
      this.scannedAt = now;
      await appTabMap(this.state).catch(() => undefined);
    }
    await this.holds.tick(heldAppTabs(recent, live, (target) => this.state.appTabs.get(target)), now);
    const gone = new Set(this.holds.gone);
    for (const [target, app] of this.state.appTabs) if (gone.has(app)) this.state.usedAt.delete(target);
  }





  private resolveThinCaller(ppid: number): Caller | null {
    if (!Number.isSafeInteger(ppid) || ppid <= 1) return null;
    let cacheKey: string | null = null;
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${ppid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        if (close >= 0) {
          const fields = stat.slice(close + 2).split(" ");
          const parentPpid = fields[1];
          const started = fields[19];
          if (started && parentPpid) cacheKey = `${ppid}:${started}:${parentPpid}`;
        }
      } catch {}
    }
    if (cacheKey !== null && this.callerCache.has(cacheKey)) return this.callerCache.get(cacheKey) ?? null;
    let resolved: Caller | null = null;
    try {
      const found = fromChain(ancestry(ppid));
      resolved = parseCaller(found.app === undefined ? { name: found.name } : { name: found.name, app: found.app });
    } catch {}
    if (cacheKey !== null) {
      if (this.callerCache.size >= 16) {
        const oldest = this.callerCache.keys().next().value;
        if (oldest !== undefined) this.callerCache.delete(oldest);
      }
      this.callerCache.set(cacheKey, resolved);
    }
    return resolved;
  }

  private autoRegistryStat(): string {
    try {
      const st = fs.lstatSync(path.join(this.config.dataRoot, "Browse", AUTO_REGISTRY));
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return "";
    }
  }

  private noteBounded(set: Set<string>, id: string): void {
    set.add(id);
    if (set.size > 256) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private noteRecordedThinId(id: string): void {
    const now = Date.now();
    this.recordedThinIds.set(id, now + 60_000);
    if (this.recordedThinIds.size > 256) {
      for (const [key, expires] of this.recordedThinIds) {
        if (this.recordedThinIds.size <= 256) break;
        if (!this.outstandingThinIds.has(key) && expires <= now) this.recordedThinIds.delete(key);
      }
      if (this.recordedThinIds.size > 1024) {
        for (const key of this.recordedThinIds.keys()) {
          if (this.recordedThinIds.size <= 512) break;
          if (!this.outstandingThinIds.has(key)) this.recordedThinIds.delete(key);
        }
      }
    }
  }

  private async touchAutoSession(signal: AbortSignal): Promise<boolean> {
    const nowSec = Math.trunc(Date.now() / 1000);
    const statNow = this.autoRegistryStat();
    if (nowSec === this.lastAutoTouchSec && statNow !== "" && statNow === this.lastAutoTouchStat) return true;
    let lock: number | null = null;
    const deadline = Date.now() + 200;
    for (;;) {
      try {
        lock = takeLock(AUTO_LOCK, this.dirFd);
      } catch {
        return false;
      }
      if (lock !== null) break;
      if (signal.aborted || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, 10);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      const registry = readRegistry(this.dirFd);
      if (Object.hasOwn(registry.evicted, this.key)) return false;
      if (registry.reserved && Object.hasOwn(registry.reserved, this.key)) delete registry.reserved[this.key];
      registry.sessions[this.key] = nowSec;
      writeRegistry(this.dirFd, registry);
      this.lastAutoTouchSec = nowSec;
      this.lastAutoTouchStat = this.autoRegistryStat();
      return true;
    } catch {
      return false;
    } finally {
      closeFd(lock);
    }
  }

  private async encodeRequest(request: Request, stop: AbortController, reqId: number | null, socketClosed?: () => boolean): Promise<Buffer> {
    if (request["thin_auto"] === true && !(await this.touchAutoSession(stop.signal))) {
      const fields: [string, Value][] = [["busy_elsewhere", true], ["daemon", `ts/${cliVersion()}`]];
      if (reqId !== null) fields.push(["req_id", BigInt(reqId)]);
      return encodeAnswer(0, "", "", fields, MAX_RESPONSE, "", Boolean(record(request["options"])["json"]));
    }
    const isThin = request["thin_client"] === true;
    const thinReqId = typeof request["thin_req_id"] === "string" && request["thin_req_id"] !== "" ? request["thin_req_id"] : null;
    let thinCall: Call | null = null;
    if (isThin && !isDevBuild()) {
      const thinArgv = Array.isArray(request["thin_argv"]) ? request["thin_argv"].map(String) : [];
      thinCall = new Call(thinArgv);
      thinCall.command = "browse";
      const thinStartMs = typeof request["thin_start_ms"] === "number" && Number.isFinite(request["thin_start_ms"]) ? request["thin_start_ms"] : null;
      const thinDaemonMs =
        request["thin_daemon_spawned"] === true && typeof request["thin_daemon_start_ms"] === "number" && Number.isFinite(request["thin_daemon_start_ms"])
          ? Math.max(0, Math.min(3_600_000, request["thin_daemon_start_ms"]))
          : null;
      const rawStartupMs = thinStartMs !== null ? Math.max(0, Math.min(3_600_000, Date.now() - thinStartMs)) : 0;
      thinCall.thinStartupMs = thinDaemonMs !== null ? Math.max(0, rawStartupMs - thinDaemonMs) : rawStartupMs;
      if (request["thin_daemon_spawned"] === true) {
        thinCall.metrics.set("daemon_spawned", true);
        if (thinDaemonMs !== null) thinCall.metrics.set("daemon_start_ms", new Float(thinDaemonMs));
      }
    }
    let metrics: Metrics | undefined;
    const execute = withSignal(stop.signal, () =>
      begin(request as never, (current) => {
        metrics = current;
        return this.execute(request);
      }),
    );
    let [code, out, err, body] = await execute;
    const fields: [string, Value][] = [];
    if (body) fields.push(["body", Buffer.from(body).toString("base64")], ["body_bytes", BigInt(body.length)]);
    const extra = answerFields(metrics);
    const requestOptions = record(request["options"]);
    const asJson = Boolean(requestOptions["json"]);
    const rawCmd = Array.isArray(request["argv"]) && request["argv"].length > 0 ? String(request["argv"][0]) : "";
    const argv0 = rawCmd !== "" ? canonical(rawCmd) : "";
    if (isThin && !request["busy_elsewhere"]) {
      let showedRemedy = false;
      if (code !== 0) {
        const shaped = new Map<string, Value>([["exit", BigInt(code)], ["out", out], ["err", err]]);
        if (extra.code) shaped.set("code", extra.code);
        if (asJson) codeJsonAnswer(shaped, rawCmd);
        showedRemedy = decorateFailure(shaped, rawCmd);
        const nextOut = shaped.get("out");
        const nextErr = shaped.get("err");
        if (typeof nextOut === "string") out = nextOut;
        if (typeof nextErr === "string") err = nextErr;
      }
      const cancelledByThin = thinReqId !== null && this.cancelledThinIds.has(thinReqId);
      if (thinCall !== null && !cancelledByThin && !stop.signal.aborted && !(socketClosed?.() ?? false)) {
        const sub = rawCmd === "script" ? "script" : commandName([rawCmd]);
        thinCall.subcommand = sub;
        thinCall.allowedFlags = allowedFlags(sub);
        thinCall.noteErrorCode(extra.code);
        const metricMap = extra.metrics ? new Map<string, Value>([...extra.metrics].map(([k, v]): [string, Value] => [k, typeof v === "number" ? BigInt(v) : v])) : undefined;
        for (const [k, v] of cleanMetrics(metricMap)) thinCall.metrics.set(k, v);
        if (showedRemedy) thinCall.metrics.set("remedy_shown", true);
        if (request["thin_auto"] === true) thinCall.metrics.set("session_auto", true);
        thinCall.metrics.set("output_chars", outputChars(new Map<string, Value>([["out", out], ["err", err]])));
        const thinHome = typeof request["thin_home"] === "string" && request["thin_home"] !== "" ? request["thin_home"] : undefined;
        const thinXdg = typeof request["thin_xdg_data_home"] === "string" && request["thin_xdg_data_home"] !== "" ? request["thin_xdg_data_home"] : undefined;
        const thinDataRoot = typeof request["thin_data_root"] === "string" && request["thin_data_root"] !== "" ? request["thin_data_root"] : this.config.dataRoot;
        const thinInstalled = typeof request["thin_installed_root"] === "string" && request["thin_installed_root"] !== "" ? request["thin_installed_root"] : undefined;
        const thinTestEp = request["thin_test_endpoint"] === true;
        if (thinReqId !== null) this.noteRecordedThinId(thinReqId);
        if (finishThin(thinCall, code, {
          recordTelemetry: request["thin_telemetry"] === true,
          promptAllowed: request["thin_prompt"] === true,
          dataRoot: thinDataRoot,
          installedRoot: thinInstalled,
          testEndpoint: thinTestEp,
          home: thinHome,
          xdgDataHome: thinXdg,
        })) {
          fields.push(["star_prompt", true]);
        }
      }
    }
    if (extra.metrics) fields.push(["metrics", new Map([...extra.metrics].map(([key, value]): [string, Value] => [key, typeof value === "number" ? BigInt(value) : value]))]);
    if (extra.code) fields.push(["code", extra.code]);
    if (extra.failed_step_command) fields.push(["failed_step_command", extra.failed_step_command]);
    if (request["busy_elsewhere"]) fields.push(["busy_elsewhere", true]);
    if (metrics?.display && metrics.display.length > 0) fields.push(["display", pyValue(metrics.display)]);
    if (reqId !== null) fields.push(["req_id", BigInt(reqId)]);
    fields.push(["daemon", `ts/${cliVersion()}`]);
    return encodeAnswer(code, out, err, fields, MAX_RESPONSE, argv0, asJson);
  }

  private async handlePersistent(socket: net.Socket, first: Request, initialTail: Buffer): Promise<void> {
    const inFlight = new Map<number, AbortController>();
    const allStops = new Set<AbortController>();
    const tasks = new Set<Promise<void>>();
    let writeChain = Promise.resolve();
    let buffer = initialTail;
    let closed = false;
    let accepting = !this.stopping;
    let partialTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const clearPartialTimer = () => {
      if (partialTimer !== null) {
        clearTimeout(partialTimer);
        partialTimer = null;
      }
    };
    const MAX_PERSISTENT_OUT_BYTES = 8 * 1024 * 1024;
    const RESUME_PERSISTENT_OUT_BYTES = 2 * 1024 * 1024;
    const MAX_PERSISTENT_CONCURRENT = 4;
    let queuedWriteBytes = 0;
    let runningReadEncoders = 0;
    let runningOtherEncoders = 0;
    let readPaused = false;
    const producerWaiters = new Set<() => void>();
    const wakeProducers = () => {
      for (const wake of [...producerWaiters]) wake();
    };
    const isReadLaneRequest = (req: Request): boolean => {
      const argv = Array.isArray(req["argv"]) ? (req["argv"] as unknown[]) : [];
      const name = argv.length > 0 ? canonical(String(argv[0])) : "";
      if (name === "" || name === "close") return false;
      return laneOf(name, argv.slice(1).map(String), this.state).kind === "read";
    };
    const canStartProducer = (readLane: boolean): boolean => {
      if (queuedWriteBytes >= MAX_PERSISTENT_OUT_BYTES) return false;
      if (queuedWriteBytes > RESUME_PERSISTENT_OUT_BYTES) {
        return runningReadEncoders + runningOtherEncoders < 1;
      }
      return (readLane ? runningReadEncoders : runningOtherEncoders) < MAX_PERSISTENT_CONCURRENT;
    };
    const acquireProducerSlot = async (signal: AbortSignal, readLane: boolean): Promise<boolean> => {
      while (!closed && !signal.aborted && !canStartProducer(readLane)) {
        await new Promise<void>((resolve) => {
          const onWake = () => {
            producerWaiters.delete(onWake);
            signal.removeEventListener("abort", onWake);
            resolve();
          };
          producerWaiters.add(onWake);
          signal.addEventListener("abort", onWake, { once: true });
        });
      }
      if (closed || signal.aborted) return false;
      if (readLane) runningReadEncoders += 1;
      else runningOtherEncoders += 1;
      return true;
    };
    const releaseProducerSlot = (readLane: boolean) => {
      if (readLane) runningReadEncoders = Math.max(0, runningReadEncoders - 1);
      else runningOtherEncoders = Math.max(0, runningOtherEncoders - 1);
      wakeProducers();
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      accepting = false;
      clearPartialTimer();
      for (const stop of allStops) stop.abort(new Cancelled());
      wakeProducers();
      resolveDone();
    };
    const maybeEndDrained = () => {
      if (!accepting && !closed && tasks.size === 0) {
        void writeChain.finally(() => {
          if (!closed && tasks.size === 0) {
            finish();
            socket.end();
          }
        });
      }
    };
    const entry = {
      stopAccepting: () => {
        accepting = false;
        maybeEndDrained();
      },
      drain: async () => {
        await Promise.allSettled(tasks);
        await writeChain;
      },
      destroy: () => {
        finish();
        socket.destroy();
      },
    };
    this.persistentSockets.add(entry);
    const writeSerialized = (encoded: Buffer): Promise<void> => {
      if (closed) return Promise.resolve();
      queuedWriteBytes += encoded.length;
      if (!readPaused && queuedWriteBytes >= MAX_PERSISTENT_OUT_BYTES) {
        readPaused = true;
        socket.pause();
      }
      const writing = writeChain
        .then(() => (closed ? undefined : writeAnswer(socket, encoded)))
        .finally(() => {
          queuedWriteBytes = Math.max(0, queuedWriteBytes - encoded.length);
          if (!closed && queuedWriteBytes <= RESUME_PERSISTENT_OUT_BYTES) {
            wakeProducers();
            if (readPaused) {
              readPaused = false;
              socket.resume();
              drainBuffer();
            }
          }
        });
      writeChain = writing.catch(() => undefined);
      return writing;
    };
    const errorReply = (reqId: number | null, text: string, code: string): Buffer => {
      const fields: [string, Value][] = [["code", code], ["daemon", `ts/${cliVersion()}`]];
      if (reqId !== null) fields.push(["req_id", BigInt(reqId)]);
      return encodeAnswer(1, "", `✗ ${text}\n`, fields, MAX_RESPONSE);
    };
    const dispatchOne = (req: Request) => {
      if (closed) return;
      if (typeof req["cancel"] === "number" && Number.isSafeInteger(req["cancel"])) {
        inFlight.get(req["cancel"])?.abort(new Cancelled());
        return;
      }
      const rawId = req["req_id"];
      const reqId = typeof rawId === "number" && Number.isSafeInteger(rawId) ? rawId : null;
      if (reqId === null || inFlight.has(reqId)) {
        if (reqId !== null) void writeSerialized(errorReply(reqId, "duplicate request id", "usage"));
        else {
          finish();
          socket.destroy();
        }
        return;
      }
      if (!accepting) {
        void writeSerialized(errorReply(reqId, `Session ${this.state.session} is closing; start a new command after it ends`, "session_closing"));
        return;
      }
      if (tasks.size >= 64) {
        void writeSerialized(errorReply(reqId, "too many concurrent requests on this connection", "busy"));
        return;
      }
      const stop = new AbortController();
      inFlight.set(reqId, stop);
      allStops.add(stop);
      this.pending += 1;
      this.last = monotonic();
      const cancelledReply = (): Buffer =>
        encodeAnswer(130, "", "cancelled\n", [["code", "interrupted"], ["daemon", `ts/${cliVersion()}`], ["req_id", BigInt(reqId)]], MAX_RESPONSE);
      const readLane = isReadLaneRequest(req);
      const job = (async () => {
        try {
          if (!(await acquireProducerSlot(stop.signal, readLane))) {
            if (!closed && stop.signal.aborted) await writeSerialized(cancelledReply());
            return;
          }
          let writing: Promise<void> | null = null;
          try {
            if (closed) return;
            if (stop.signal.aborted) {
              writing = writeSerialized(cancelledReply());
            } else {
              let encoded: Buffer | null = null;
              try {
                encoded = await this.encodeRequest(req, stop, reqId);
              } catch (error) {
                if (error instanceof Gone) return;
                if (error instanceof Cancelled || stop.signal.aborted) {
                  if (!closed) writing = writeSerialized(cancelledReply());
                } else {
                  log.exception("request failed", error);
                  encoded = errorReply(reqId, error instanceof Error ? error.message : String(error), "internal_error");
                }
              }
              if (writing === null && encoded !== null && !closed) {
                writing = writeSerialized(stop.signal.aborted ? cancelledReply() : encoded);
              }
            }
          } finally {
            releaseProducerSlot(readLane);
          }
          if (writing !== null) await writing;
        } catch (error) {
          if (!(error instanceof Gone) && !(error instanceof Cancelled)) log.exception("request failed", error);
        } finally {
          if (inFlight.get(reqId) === stop) inFlight.delete(reqId);
          allStops.delete(stop);
          this.pending -= 1;
          this.last = monotonic();
        }
      })();
      const activeTask = { done: job.catch(() => undefined), stop, startedAt: monotonic() };
      this.active.add(activeTask);
      tasks.add(job);
      void job.finally(() => {
        this.active.delete(activeTask);
        tasks.delete(job);
        maybeEndDrained();
      });
    };
    const drainBuffer = () => {
      while (!closed && !readPaused) {
        const nl = buffer.indexOf(0x0a);
        if (nl < 0) {
          if (buffer.length >= MAX_REQUEST) {
            finish();
            socket.destroy();
            return;
          }
          if (buffer.length > 0 && partialTimer === null) {
            partialTimer = setTimeout(() => {
              finish();
              socket.destroy();
            }, READ_TIMEOUT * 1000);
          } else if (buffer.length === 0) {
            clearPartialTimer();
          }
          return;
        }
        clearPartialTimer();
        if (nl + 1 > MAX_REQUEST) {
          finish();
          socket.destroy();
          return;
        }
        const raw = buffer.subarray(0, nl + 1);
        buffer = buffer.subarray(nl + 1);
        const parsed = parseRequest(raw);
        if (parsed === null) {
          finish();
          socket.destroy();
          return;
        }
        dispatchOne(parsed);
      }
    };
    const endInput = () => {
      if (closed) return;
      accepting = false;
      clearPartialTimer();
      maybeEndDrained();
    };
    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      drainBuffer();
    });
    socket.on("end", endInput);
    socket.on("close", finish);
    socket.on("error", finish);
    socket.resume();
    dispatchOne(first);
    drainBuffer();
    if (socket.destroyed) finish();
    else if (socket.readableEnded) endInput();
    await done;
    await Promise.allSettled(tasks);
    await writeChain;
    this.persistentSockets.delete(entry);
    socket.destroy();
  }

  async handle(socket: net.Socket): Promise<void> {
    const fd = socketFd(socket);
    let peer: number | null = null;
    try {
      peer = fd === null ? null : peerUid(fd);
    } catch {}
    if (peer !== uid()) {
      socket.destroy();
      return;
    }
    this.pending += 1;
    this.last = monotonic();
    let handedOff = false;
    try {
      const reading = readFirstLine(socket);
      const { line, tail } = await reading.first;
      if (line.length === 0) return;
      const request = parseRequest(line);
      if (request === null) return;
      if (typeof request["thin_check_recorded"] === "string") {
        const id = request["thin_check_recorded"];
        const recorded = this.recordedThinIds.has(id);
        if (!recorded) this.noteBounded(this.cancelledThinIds, id);
        await writeAnswer(socket, Buffer.from(`${JSON.stringify({ recorded })}\n`, "utf8"));
        return;
      }
      if (request["keep_alive"] === true) {
        handedOff = true;
        this.pending -= 1;
        this.last = monotonic();
        const extra = reading.detach();
        const combined = extra.length > 0 ? Buffer.concat([tail, extra]) : tail;
        await this.handlePersistent(socket, request, combined);
        return;
      }
      if (tail.length > 0) return;
      socket.resume();
      const thinReqId = typeof request["thin_req_id"] === "string" && request["thin_req_id"] !== "" ? request["thin_req_id"] : null;
      if (thinReqId !== null) {
        this.outstandingThinIds.add(thinReqId);
        socket.once("close", () => this.outstandingThinIds.delete(thinReqId));
      }
      const stop = new AbortController();
      const execute = this.encodeRequest(request, stop, null, () => socket.destroyed || socket.writableEnded);
      const task = { done: execute.catch(() => undefined), stop, startedAt: monotonic() };
      this.active.add(task);
      task.done.finally(() => this.active.delete(task));
      const outcome = await Promise.race([execute.then((encoded) => ({ encoded }), (error: unknown) => ({ error })), reading.gone.then(() => ({ gone: true }))]);
      if ("gone" in outcome) {
        stop.abort(new Cancelled());
        await task.done;
        return;
      }
      if ("error" in outcome) throw outcome.error;
      await writeAnswer(socket, outcome.encoded);
    } catch (error) {
      if (!(error instanceof Gone) && !(error instanceof Cancelled)) log.exception("request failed", error);
    } finally {
      if (!handedOff) {
        this.pending -= 1;
        this.last = monotonic();
        socket.destroy();
      }
    }
  }

  async execute(request: Request): Promise<Answer> {
    const argv = Array.isArray(request["argv"]) ? (request["argv"] as unknown[]) : [];
    const options = record(request["options"]);
    const name = argv.length > 0 ? canonical(String(argv[0])) : "";
    const cwd = typeof request["cwd"] === "string" && request["cwd"] ? request["cwd"] : (process.env["HOME"] ?? "/");
    const ctx = new Ctx(this.state, options, cwd, record(request["env"]), typeof request["stdin"] === "string" ? request["stdin"] : null, name);
    if (options["no_auto_dialog"]) this.state.autoDialog = false;
    if (options["pin_tab"] !== undefined && options["pin_tab"] !== null) this.state.pinTab = Boolean(options["pin_tab"]);
    if (this.stopping) return this.refuseClosing(options, name);
    const words = argv.slice(1).map(String);
    if (name !== "close" && request["beside_if_busy"] && (this.lock.exclusive || this.lock.holds(SESSION_LANE))) {
      request["busy_elsewhere"] = true;
      return render(options, null, this.busyError(false), name);
    }
    const caller = parseCaller(request["caller"]) ?? (typeof request["thin_ppid"] === "number" ? this.resolveThinCaller(request["thin_ppid"]) : null);
    if (name === "close") return this.close(ctx, caller);
    const lane = laneOf(name, words, this.state);
    if (lane.kind === "read") return this.executeRead(ctx, name, words, options);
    let patience = queueWait(name, words, QUEUE_WAIT, name === "read" && Boolean(request["patient_queue"]));
    if (this.lock.locked && this.running?.name === "script" && patience < BEHIND_SCRIPT_WAIT) {
      patience = BEHIND_SCRIPT_WAIT;
      flag("queued_behind_script", true);
    } else if (patience > QUEUE_WAIT && this.lock.locked) {
      flag(request["patient_queue"] ? "read_queued_beside" : "script_queued_behind_busy", true);
    }
    const signal = currentSignal();
    let grant: Grant | null;
    if (lane.kind === "exclusive") grant = (await this.lock.acquire(patience, signal)) ? { release: () => this.lock.release(), parallel: false } : null;
    else grant = await this.lock.enter(lane.keys, patience, signal);
    if (grant === null) return render(options, null, this.busyError(patience), name);
    if (grant.parallel) flag("scheduler_parallel", true);
    if (lane.kind === "tab" && !lane.primary) ctx.boundTarget = lane.bound();
    const primary = lane.kind === "exclusive" || lane.primary;
    if (primary) this.state.caller = caller ?? this.state.caller;
    let answer: Answer;
    let closeAfter = false;
    try {
      if (this.stopping || this.closing) return this.refuseClosing(options, name);
      if (this.state.lost) return render(options, null, new ConnectionLost(), name);
      const limit = commandLimit(name, words, ctx.timeout);
      if (!primary) return await this.withinLimit(limit, options, name, () => this.answer(ctx, name, words, options));
      this.state.notice = null;
      if (this.state.connected) await this.state.announceCaller(this.state.endpoint);
      this.closeAfterBatch = false;
      this.state.topCommand = name;
      this.running = { name, since: monotonic() };
      answer = await this.withinLimit(limit, options, name, () => this.answer(ctx, name, words, options));
      if (hooks.afterCommand) await hooks.afterCommand(this.state);
      const notice = this.state.notice;
      this.state.notice = null;
      answer = [answer[0], answer[1], (notice ? `${redact(notice)}\n` : "") + answer[2], ...(answer[3] ? [answer[3]] : [])] as Answer;
      const batchClose = hooks.closeAfterBatch ? hooks.closeAfterBatch(this.state) : false;
      closeAfter = (this.closeAfterBatch || batchClose) && name === "batch" && answer[0] === 0;
      this.closeAfterBatch = false;
    } finally {
      if (primary) this.running = null;
      grant.release();
    }
    if (closeAfter) {
      const steps = active()?.values.get("batch_steps");
      const [closedCode, closedOut, closedErr] = await this.close(ctx, null);
      if (closedCode !== 0) failedStep(typeof steps === "number" ? steps : 0, "close", active()?.errorCode);
      return [Math.max(answer[0], closedCode), joinedBatch(answer[1], closedOut, options), answer[2] + closedErr];
    }
    return answer;
  }

  private async executeRead(ctx: Ctx, name: string, words: string[], options: Options): Promise<Answer> {
    flag("scheduler_read_lane", true);
    if (this.stopping || this.closing) return this.refuseClosing(options, name);
    if (this.state.lost) return render(options, null, new ConnectionLost(), name);
    const limit = commandLimit(name, words, ctx.timeout);
    return this.lock.read(() => this.withinLimit(limit, options, name, () => this.answer(ctx, name, words, options)));
  }

  private async withinLimit(limit: number, options: Options, name: string, run: () => Promise<Answer>): Promise<Answer> {
    const outer = currentSignal();
    const inner = new AbortController();
    const forward = () => inner.abort(new Cancelled());
    outer?.addEventListener("abort", forward, { once: true });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      inner.abort(new Cancelled());
    }, limit * 1000);
    try {
      return await withSignal(inner.signal, run);
    } catch (error) {
      if (expired && error instanceof Cancelled && !outer?.aborted) return render(options, null, timedOut(name, limit), name);
      throw error;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", forward);
    }
  }

  busyError(waited: number | boolean = true): BrowseError {
    const running = this.running;
    const age = running?.since ? ` for ${roundHalfEven(monotonic() - running.since)} s` : "";
    let what = running?.name ? `\`${running.name}\`` : "another command";
    const seconds = waited === true ? QUEUE_WAIT : waited;
    const waiting = waited ? `this command waited ${formatG(Number(seconds))} s for it and gave up without running` : "this command didn't run";
    const stuck = [...this.state.pages.values()]
      .filter((page) => page.unansweredAt && monotonic() - page.unansweredAt < 120)
      .map((page) => this.state.tabId(page.targetId));
    if (stuck.length > 0) {
      flag("session_busy_on_stuck_tab", true);
      what += `, which is waiting on [${stuck[0]}], a tab whose page isn't answering (its own scripts keep it busy)`;
    }
    return new BrowseError(
      `This session is still running ${what}${age}; ${waiting}. A session runs one command at a time: wait for it ` +
        "(a long `script` returns when done), or run independent work with `--session <name>`, which gets its own tab",
      null,
      "session_busy",
    );
  }

  async answer(ctx: Ctx, name: string, argv: string[], options: Options): Promise<Answer> {
    let result: Result;
    try {
      result = await this.dispatch(ctx, name, argv);
    } catch (thrown) {
      if (thrown instanceof Cancelled) throw thrown;
      if (thrown instanceof BrowseError) {
        const { error, lost } = settledError(thrown, this.state.browser);
        if (lost) this.state.lost = true;
        if (error instanceof Unreachable && this.state.instance === null) this.state.restarted = true;
        return render(options, null, error, name);
      }
      log.exception(`command ${name} crashed`, thrown);
      reportException(thrown, "browse_daemon", { dataRoot: this.config.dataRoot, testEndpoint: Boolean(this.config.ws || this.config.port) });
      const type = thrown instanceof PyException ? thrown.type : thrown instanceof Error ? thrown.name : "Error";
      const said = thrown instanceof Error ? thrown.message : String(thrown);
      return render(options, null, new BrowseError(`${name} failed: ${type}: ${said}`), name);
    }
    if (result.lost !== null) this.state.lost = true;
    return render(options, result, null, name);
  }

  async dispatch(ctx: Ctx, name: string, argv: string[]): Promise<Result> {
    await ensureCommands();
    return dispatch(ctx, name, argv);
  }

  private async lockForClose(): Promise<boolean> {
    this.closing += 1;
    try {
      return await this.lock.acquire(this.closeWait, currentSignal());
    } finally {
      this.closing -= 1;
    }
  }

  evictionStillReserved(token: unknown): boolean {
    try {
      return withRegistry({ fd: this.dirFd }, (registry) => ({ registry: null, value: reservationHolds(registry, this.key, token) }));
    } catch {
      return false;
    }
  }

  async close(ctx: Ctx, caller: Caller | null): Promise<Answer> {
    const state = this.state;
    const tally = { closed: 0, kept: [] as string[] };
    if (!(await this.lockForClose())) return render(ctx.options, null, this.busyError(this.closeWait), "close");
    state.caller = caller ?? state.caller;
    try {
      if (this.stopping) return this.refuseClosing(ctx.options, "close");
      const evicting = Object.hasOwn(ctx.options, EVICT_TOKEN);
      const outer = evicting ? currentSignal() : null;
      if (evicting && (outer?.aborted || !this.evictionStillReserved(ctx.options[EVICT_TOKEN]))) {
        return render(
          ctx.options,
          null,
          new BrowseError(`Session ${state.session} was used again, so it wasn't closed to make room`, null, "session_busy"),
          "close",
        );
      }
      this.enterStopping();
      if (this.watchdogState === "failed") return this.refuseClosing(ctx.options, "close");
      const deadline = new AbortController();
      const forward = () => deadline.abort(new Cancelled());
      if (outer !== null) {
        if (outer.aborted) deadline.abort(new Cancelled());
        else outer.addEventListener("abort", forward, { once: true });
      }
      const timer = setTimeout(() => deadline.abort(new Cancelled()), this.closeTimeout * 1000);
      try {
        await within(
          withSignal(deadline.signal, () => this.closeTabs(tally, evicting)),
          this.closeTimeout,
        );
      } catch (error) {
        if (!(error instanceof Cancelled)) log.exception("closing the session's tabs failed", error);
      } finally {
        clearTimeout(timer);
        outer?.removeEventListener("abort", forward);
      }
    } finally {
      this.lock.release();
      if (this.stopping) this.stopNow();
    }
    let text = `✓ Session ${state.session} closed (${tally.closed} tab${tally.closed !== 1 ? "s" : ""} it opened)`;
    if (tally.kept.length > 0) text += `; left open: ${tally.kept.join("; ")}`;
    return render(ctx.options, new Result({ closed: true, tabs: tally.closed, keptOpen: tally.kept }, text), null, "close");
  }

  private async closeTabs(tally: { closed: number; kept: string[] }, cancellable = false): Promise<void> {
    if (currentSignal()?.aborted) return;
    const state = this.state;
    state.adoptHandedOffTabs(true);
    const leftovers = state.instance !== null && state.registry.temporaries(state.instance).length > 0;
    if ((state.opened.size === 0 && !leftovers && !state.ownsSessionTabs()) || state.lost) return;
    try {
      await state.connect(cancellable);
      if (currentSignal()?.aborted) return;
      await state.refreshTargets();
      if (currentSignal()?.aborted) return;
      await state.pairBeforeClosing();
      if (currentSignal()?.aborted) return;
      await temptabs.sweep(state, cancellable);
      const registry = state.registry;
      const instance = state.instance;
      for (const targetId of [...state.opened]) {
        if (currentSignal()?.aborted) return;
        if (!state.targetInfos.has(targetId)) {
          state.forgetTarget(targetId);
          continue;
        }
        const outcome = registry.reserveCloseOrHandoff(instance, targetId);
        if (!outcome.reserved) {
          const users = outcome.users.length > 0 ? outcome.users : (registry.others(instance)[1].get(targetId) ?? ["another session"]);
          tally.kept.push(`[${state.tabId(targetId)}], which session ${users.join(", ")} uses`);
          state.dropRecorded(state.appTabs.get(targetId));
          state.forgetTarget(targetId);
          continue;
        }
        const app = state.appTabs.get(targetId);
        try {
          await state.browser?.send("Target.closeTarget", { targetId });
          tally.closed += 1;
          state.dropRecorded(app);
        } finally {
          registry.finishClose(instance, targetId);
        }
        state.forgetTarget(targetId);
      }
    } catch (error) {
      if (!(error instanceof BrowseError)) throw error;
    }
  }
}

function within<T>(work: Promise<T>, seconds: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), seconds * 1000);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function plainOf(value: Value): unknown {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, item]) => [key, plainOf(item)]));
  if (Array.isArray(value)) return value.map(plainOf);
  if (value !== null && typeof value === "object") return value.value;
  return value;
}

export function parseRequest(line: Buffer): Request | null {
  let parsed: Value | undefined;
  try {
    parsed = parseText(new TextDecoder("utf-8", { fatal: true }).decode(line));
  } catch (error) {
    log.exception("request failed", error);
    return null;
  }
  if (!(parsed instanceof Map)) {
    log.exception("request failed", new TypeError(parsed === undefined ? "the request isn't JSON" : "the request isn't a JSON object"));
    return null;
  }
  return plainOf(parsed) as Request;
}

function readFirstLine(socket: net.Socket): { first: Promise<{ line: Buffer; tail: Buffer }>; gone: Promise<void>; detach: () => Buffer } {
  const chunks: Buffer[] = [];
  const bufferedExtra: Buffer[] = [];
  let size = 0;
  let lineDone = false;
  let detached = false;
  let resolveFirst: (value: { line: Buffer; tail: Buffer }) => void = () => {};
  let rejectFirst: (error: unknown) => void = () => {};
  let resolveGone: () => void = () => {};
  const first = new Promise<{ line: Buffer; tail: Buffer }>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  const gone = new Promise<void>((resolve) => {
    resolveGone = resolve;
  });
  const timer = setTimeout(() => {
    if (!lineDone) {
      lineDone = true;
      rejectFirst(new Error("the request didn't arrive within 30 s"));
    }
  }, READ_TIMEOUT * 1000);
  const finishLine = (data: Buffer, tail: Buffer) => {
    lineDone = true;
    clearTimeout(timer);
    socket.pause();
    resolveFirst({ line: data, tail });
  };
  const onData = (chunk: Buffer) => {
    if (detached) return;
    if (lineDone) {
      bufferedExtra.push(chunk);
      resolveGone();
      return;
    }
    const newline = chunk.indexOf(0x0a);
    if (newline >= 0) {
      chunks.push(chunk.subarray(0, newline + 1));
      size += newline + 1;
      if (size > MAX_REQUEST) {
        lineDone = true;
        clearTimeout(timer);
        rejectFirst(new Error("the request is over the 16 MB limit"));
        return;
      }
      const tail = newline + 1 < chunk.length ? chunk.subarray(newline + 1) : Buffer.alloc(0);
      finishLine(Buffer.concat(chunks), tail);
      return;
    }
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_REQUEST) {
      lineDone = true;
      clearTimeout(timer);
      rejectFirst(new Error("the request is over the 16 MB limit"));
    }
  };
  const ended = () => {
    if (detached) return;
    if (!lineDone) finishLine(Buffer.concat(chunks), Buffer.alloc(0));
    resolveGone();
  };
  socket.on("data", onData);
  socket.on("end", ended);
  socket.on("close", ended);
  socket.on("error", ended);
  const detach = (): Buffer => {
    detached = true;
    clearTimeout(timer);
    socket.off("data", onData);
    socket.off("end", ended);
    socket.off("close", ended);
    socket.off("error", ended);
    return bufferedExtra.length > 0 ? Buffer.concat(bufferedExtra) : Buffer.alloc(0);
  };
  return { first, gone, detach };
}

function writeAnswer(socket: net.Socket, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Gone());
      return;
    }
    let finished = false;
    const done = (error?: Error | null) => {
      if (finished) return;
      finished = true;
      socket.off("close", onGone);
      socket.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onGone = () => done(new Gone());
    const onError = (error: Error) => done(error);
    socket.once("close", onGone);
    socket.once("error", onError);
    socket.write(data, (error) => done(error));
  });
}
