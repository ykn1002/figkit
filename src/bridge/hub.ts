/**
 * The local bridge between MCP processes and the Figma plugin.
 *
 * The plugin connects to one fixed port. The first Figkit process to bind it
 * becomes the hub; any later process (a second Claude session, another
 * editor) connects to the hub as a peer and has its requests forwarded. If the
 * hub exits, peers race to take over the port and the plugin reconnects on
 * its own, so sessions can come and go in any order.
 *
 * Security: the socket only listens on loopback. Browser pages can still
 * reach loopback, so a connection that carries an Origin header must come
 * from Figma (the plugin iframe has origin `null` on desktop, figma.com on
 * web) and may only register as a plugin; connections without an Origin
 * (Node processes) may only register as peers. Reads are open; `apply` needs the
 * hub's write token (written to the user's config dir, 0600) and a write-capable plugin.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import pkg from "../../package.json";
import { configDir } from "../config";
import {
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  type AnyMsg,
  type HelloPeer,
  type HelloPlugin,
  type Method,
  type MethodMap,
  type PluginInfo,
  type RequestMsg,
  type ResponseMsg,
} from "../shared/protocol";

export const SERVER_VERSION: string = pkg.version;

const TIMEOUTS: Partial<Record<Method, number>> = { snapshot: 180_000, export: 90_000, find: 120_000, tokens: 60_000, apply: 300_000 };
const DEFAULT_TIMEOUT = 60_000;

export const WRITE_TOKEN_ERROR =
  "Writing needs the Figkit write token, which the hub keeps at ~/.config/figkit/write-token-<port>. If the file is missing, restart the hub (close any running figkit serve / MCP server) and retry.";

/** Where the hub writes its per-port write token ($FIGKIT_TOKEN_DIR overrides; tests use it). */
export function writeTokenFile(port: number, env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.FIGKIT_TOKEN_DIR || path.join(configDir(env), "figkit");
  return path.join(dir, `write-token-${port}`);
}

/** The current write token for a port, if the hub wrote one. Never logged. */
export function readWriteToken(port: number, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const token = readFileSync(writeTokenFile(port, env), "utf8").trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/** Raster exports need Figma's renderer, which stops while its window or tab is hidden. */
function renders(method: string, params: unknown): boolean {
  return method === "export" && (params as { format?: string } | undefined)?.format !== "SVG";
}
export const HIDDEN_ERROR =
  "Figma's window or tab is in the background, and Figma does not render images until it is visible. Bring Figma to the front (it can stay behind other windows on most systems, but not minimized or in a background tab) and retry.";

/** Figma did not answer in time (as opposed to answering with an error). */
export class RequestTimeout extends Error {}
const MAX_PAYLOAD = 512 * 1024 * 1024;

export function allowedOrigin(origin: string | undefined): "plugin" | "peer" | false {
  if (origin === undefined) return "peer";
  if (origin === "null") return "plugin";
  try {
    const u = new URL(origin);
    if (u.protocol === "https:" && (u.hostname === "figma.com" || u.hostname.endsWith(".figma.com"))) return "plugin";
  } catch {
    /* malformed */
  }
  return false;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Hub: the plugin connection the request went to. */
  conn?: string;
}

interface PluginConn {
  ws: WebSocket;
  info: PluginInfo;
  alive: boolean;
}

export interface BridgeOptions {
  port?: number;
  host?: string;
  log?: (msg: string) => void;
  /** auto (default): become the hub if the port is free, else a peer. hub/peer: only that role, one attempt. */
  role?: "auto" | "hub" | "peer";
  /** Hub: called when a peer asks it to stop (a newer Figkit replacing it). Without it the hub ignores the request. */
  onStopRequest?: () => void;
  /** The version this process reports (tests). */
  version?: string;
  /** Peer: how long to wait for the hub's welcome (default 2000 ms). */
  connectTimeoutMs?: number;
  /** Peer: connect only to query the hub's plugin list; the hub does not count it as a peer. */
  probe?: boolean;
}

export class Bridge {
  readonly port: number;
  private readonly host: string;
  private readonly log: (msg: string) => void;
  private role: "hub" | "peer" | "starting" = "starting";
  private wss?: WebSocketServer;
  private hubSocket?: WebSocket;
  private readonly plugins = new Map<string, PluginConn>();
  private readonly peers = new Set<WebSocket>();
  private readonly probes = new Set<WebSocket>();
  private peerPlugins: PluginInfo[] = [];
  private readonly pending = new Map<string, Pending>();
  /** Hub: forwarded request id → the peer socket and its own id. */
  private readonly forwarded = new Map<string, { ws: WebSocket; id: string; conn: string; method: string; at: number }>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private closed = false;
  private starting?: Promise<void>;
  private readonly waiters = new Set<() => void>();
  private readonly pluginWaiters = new Set<() => void>();
  private pluginsLoaded = false;
  private readonly want: "auto" | "hub" | "peer";
  private activeAt = Date.now();
  private readonly onStopRequest?: () => void;
  readonly version: string;
  private readonly connectTimeoutMs: number;
  private readonly probe: boolean;
  /** Peer: the hub's version and whether it stops on request. */
  hubVersion?: string;
  hubCanStop = false;
  /** Peer: the hub declared write support (`welcome.write`). */
  private hubWriteFlag = false;
  /** Hub: the write token for this hub's lifetime (also in the token file). */
  private writeToken?: string;
  private tokenFilePath?: string;

  constructor(opts: BridgeOptions = {}) {
    this.port = opts.port ?? Number(process.env.FIGKIT_PORT ?? DEFAULT_PORT);
    this.host = opts.host ?? "127.0.0.1";
    this.log = opts.log ?? (() => {});
    this.want = opts.role ?? "auto";
    this.onStopRequest = opts.onStopRequest;
    this.version = opts.version ?? SERVER_VERSION;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 2_000;
    this.probe = opts.probe === true;
  }

  /** Peer: ask the hub to stop. Only `figkit serve` hubs (hubCanStop) do. */
  askHubToStop(): void {
    if (this.hubSocket?.readyState === WebSocket.OPEN) this.hubSocket.send(JSON.stringify({ t: "stop" }));
  }

  /** Milliseconds since this process last handled or forwarded a request. */
  get idleMs(): number {
    return Date.now() - this.activeAt;
  }

  get mode(): "hub" | "peer" | "starting" {
    return this.role;
  }

  /** Whether the hub (this process or the one we joined) validates writes. */
  get hubWrite(): boolean {
    return this.role === "hub" ? true : this.hubWriteFlag;
  }

  /** Become the hub or a peer. Idempotent while connected. */
  start(): Promise<void> {
    if (this.role === "hub" || (this.role === "peer" && this.hubSocket?.readyState === WebSocket.OPEN)) return Promise.resolve();
    this.starting ??= this.elect().finally(() => (this.starting = undefined));
    return this.starting;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.clearWriteToken();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Figkit is shutting down"));
    }
    this.pending.clear();
    this.hubSocket?.close();
    for (const c of this.plugins.values()) c.ws.terminate();
    for (const p of this.peers) p.terminate();
    for (const p of this.probes) p.terminate();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
  }

  /** Connected plugins (one per open Figma file), most recently active first. */
  list(): PluginInfo[] {
    const all = this.role === "hub" ? [...this.plugins.values()].map((p) => p.info) : this.peerPlugins;
    return [...all].sort((a, b) => b.activeAt - a.activeAt);
  }

  /** Wait until at least one plugin is connected (or the timeout passes). */
  async waitForPlugin(ms: number): Promise<boolean> {
    if (this.list().length) return true;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve(this.list().length > 0);
      };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  /** Peer: wait until the hub's initial plugin list arrives (even if it is empty). */
  async waitForPlugins(ms = 1_000): Promise<void> {
    if (this.pluginsLoaded) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.pluginWaiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.pluginWaiters.add(done);
    });
  }

  /** Pick the plugin for a request: explicit file key/name/conn, else the most recently active. */
  pick(target?: string): PluginInfo {
    const list = this.list();
    if (!list.length) {
      throw new Error(
        "No Figma file is connected. Open the file in the Figma desktop app and run Plugins → Development → Figkit; keep its window open. Run figkit doctor to diagnose the connection.",
      );
    }
    if (!target) return list[0]!;
    const t = target.toLowerCase();
    const hit =
      list.find((p) => p.conn === target || p.fileKey === target) ??
      list.find((p) => p.fileName.toLowerCase() === t) ??
      list.find((p) => p.fileName.toLowerCase().includes(t));
    if (hit) return hit;
    // The plugin cannot always see its file key; with a single file open, use it.
    if (list.length === 1 && !list[0]!.fileKey) return list[0]!;
    throw new Error(`No connected Figma file matches "${target}". Connected: ${list.map((p) => `"${p.fileName}"`).join(", ")}`);
  }

  /** `timeoutMs` shortens the wait for this call; a late answer is then dropped. */
  async request<M extends Method>(
    method: M,
    params: MethodMap[M]["params"],
    target?: string,
    opts: { timeoutMs?: number; token?: string } = {},
  ): Promise<MethodMap[M]["result"]> {
    if (this.role === "starting") await this.start();
    this.activeAt = Date.now();
    const timeout = opts.timeoutMs ?? TIMEOUTS[method] ?? DEFAULT_TIMEOUT;
    if (this.role === "hub") {
      let plugin: PluginInfo;
      if (method === "apply") {
        if (!this.tokenOk(opts.token)) throw new Error(WRITE_TOKEN_ERROR);
        plugin = this.writePlugin(target);
      } else {
        plugin = this.pick(target);
      }
      if (plugin.hidden && renders(method, params)) throw new Error(HIDDEN_ERROR);
      const conn = this.plugins.get(plugin.conn);
      if (!conn) throw new Error("The Figma plugin disconnected; run it again.");
      return (await this.send(conn.ws, { t: "req", id: randomUUID(), method, params }, timeout, plugin.conn)) as MethodMap[M]["result"];
    }
    if (!this.hubSocket || this.hubSocket.readyState !== WebSocket.OPEN) {
      await this.start();
      // start() may have made this process the hub (the old hub exited).
      if (this.mode === "hub") return this.request(method, params, target, opts);
    }
    if (method === "apply") {
      if (!this.hubWriteFlag) {
        throw new Error(
          `The running Figkit hub (${this.hubVersion ?? "unknown version"}) does not support writing. Restart the hub (close any running figkit serve or MCP server) and retry.`,
        );
      }
      if (!opts.token) throw new Error(WRITE_TOKEN_ERROR);
    }
    const ws = this.hubSocket!;
    // The hub keeps its own timeout; wait a little longer for its answer unless told otherwise.
    const msg: RequestMsg = {
      t: "req",
      id: randomUUID(),
      method,
      params,
      target,
      ...(method === "apply" ? { token: opts.token } : {}),
    };
    return (await this.send(ws, msg, opts.timeoutMs ?? timeout + 5_000)) as MethodMap[M]["result"];
  }

  /** Constant-time comparison of a peer's write token with this hub's token. */
  private tokenOk(token: unknown): boolean {
    if (!this.writeToken || typeof token !== "string") return false;
    const a = Buffer.from(token);
    const b = Buffer.from(this.writeToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** The plugin an `apply` may write to: one explicit file when several are open, and a write-capable plugin. */
  private writePlugin(target: string | undefined): PluginInfo {
    const list = this.list();
    if (!list.length) {
      // pick() produces the standard "No Figma file is connected" guidance.
      this.pick(target);
    }
    if (!target && list.length > 1) {
      throw new Error(
        `Multiple Figma files are connected (${list.map((p) => `"${p.fileName}"`).join(", ")}). Pass --file NAME|KEY to choose which file to write to.`,
      );
    }
    let plugin: PluginInfo | undefined;
    if (!target) {
      plugin = list[0]!;
    } else {
      // Stricter than pick(): a write must never fall back to a single unnamed file when --file does not match,
      // and an ambiguous match must fail instead of picking whichever file was active most recently.
      const t = target.toLowerCase();
      const tiers = [
        list.filter((p) => p.conn === target || p.fileKey === target),
        list.filter((p) => p.fileName.toLowerCase() === t),
        list.filter((p) => p.fileName.toLowerCase().includes(t)),
      ];
      const hits = tiers.find((c) => c.length > 0) ?? [];
      if (hits.length === 1) plugin = hits[0]!;
      else if (hits.length > 1) {
        throw new Error(`Multiple connected Figma files match "${target}" (${hits.map((p) => `"${p.fileName}"`).join(", ")}). Use the full file name or key.`);
      } else {
        throw new Error(`No connected Figma file matches "${target}". Connected: ${list.map((p) => `"${p.fileName}"`).join(", ")}`);
      }
    }
    if (!plugin.write) {
      throw new Error(
        `The Figkit plugin in "${plugin.fileName}" (plugin ${plugin.pluginVersion}) cannot write. Close the plugin in Figma and run it again after updating Figkit to 0.4.0 or newer.`,
      );
    }
    return plugin;
  }

  private clearWriteToken(): void {
    if (!this.tokenFilePath) return;
    try {
      if (readFileSync(this.tokenFilePath, "utf8").trim() === this.writeToken) rmSync(this.tokenFilePath, { force: true });
    } catch {
      /* already gone or not ours */
    }
    this.tokenFilePath = undefined;
    this.writeToken = undefined;
  }

  /* ---------------------------------------------------------------- */

  private send(ws: WebSocket, msg: RequestMsg, timeout: number, conn?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msg.id);
        const why = renders(msg.method, msg.params)
          ? "If Figma's window was minimized or in a background tab, bring it to the front and retry; otherwise try a smaller frame or scale."
          : "Large selections take longer; try a smaller frame or a lower depth.";
        reject(new RequestTimeout(`Figma did not answer "${msg.method}" within ${Math.round(timeout / 1000)}s. ${why}`));
      }, timeout);
      this.pending.set(msg.id, { resolve, reject, timer, conn });
      ws.send(JSON.stringify(msg), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(msg.id);
          reject(err);
        }
      });
    });
  }

  private settle(res: ResponseMsg): void {
    const p = this.pending.get(res.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(res.id);
    if (res.ok) p.resolve(res.result);
    else p.reject(new Error(res.error ?? "Figma request failed"));
  }

  private async elect(): Promise<void> {
    if (this.want === "hub" && !(await this.tryListen())) throw new Error(`Port ${this.port} is in use (another Figkit hub is probably running).`);
    if (this.want === "peer" && !(await this.tryConnect())) throw new Error(`No Figkit hub is running on port ${this.port}.`);
    if (this.want !== "auto") return;
    for (let attempt = 0; attempt < 20 && !this.closed; attempt++) {
      if (await this.tryListen()) return;
      if (await this.tryConnect()) return;
      await new Promise((r) => setTimeout(r, 150 + Math.random() * 350));
    }
    throw new Error(`Figkit could not bind or reach port ${this.port}. Is another program using it? Set FIGKIT_PORT to change it (and the plugin's port).`);
  }

  private tryListen(): Promise<boolean> {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({ host: this.host, port: this.port, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
      const onError = (err: NodeJS.ErrnoException) => {
        wss.close();
        if (err.code !== "EADDRINUSE") this.log(`listen failed: ${err.message}`);
        resolve(false);
      };
      wss.once("error", onError);
      wss.once("listening", () => {
        wss.off("error", onError);
        wss.on("error", (e) => this.log(`hub error: ${e.message}`));
        this.wss = wss;
        this.role = "hub";
        this.peerPlugins = [];
        this.writeToken = randomBytes(32).toString("hex");
        this.tokenFilePath = writeTokenFile(this.port);
        try {
          mkdirSync(path.dirname(this.tokenFilePath), { recursive: true });
          writeFileSync(this.tokenFilePath, `${this.writeToken}\n`, { mode: 0o600 });
          chmodSync(this.tokenFilePath, 0o600);
          this.log(`write token written to ${this.tokenFilePath}`);
        } catch (e) {
          this.log(`could not write the write-token file: ${(e as Error).message}`);
        }
        wss.on("connection", (ws, req) => this.onConnection(ws, req));
        this.heartbeat = setInterval(() => this.ping(), 15_000);
        this.log(`hub listening on ${this.host}:${this.port}`);
        resolve(true);
      });
    });
  }

  private tryConnect(): Promise<boolean> {
    return new Promise((resolve) => {
      this.pluginsLoaded = false;
      const ws = new WebSocket(`ws://${this.host}:${this.port}`, { maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        resolve(ok);
      };
      const t = setTimeout(() => {
        ws.terminate();
        finish(false);
      }, this.connectTimeoutMs);
      ws.on("open", () =>
        ws.send(JSON.stringify({ t: "hello", role: "peer", protocol: PROTOCOL_VERSION, version: this.version, ...(this.probe ? { probe: true } : {}) })),
      );
      ws.on("message", (data) => {
        let msg: AnyMsg;
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        if (msg.t === "welcome") {
          this.hubSocket = ws;
          this.hubVersion = msg.serverVersion;
          this.hubCanStop = msg.canStop === true;
          this.hubWriteFlag = msg.write === true;
          this.role = "peer";
          this.log("connected to hub as peer");
          finish(true);
        } else if (msg.t === "plugins") {
          this.peerPlugins = msg.plugins;
          this.pluginsLoaded = true;
          for (const w of [...this.pluginWaiters]) w();
          if (msg.plugins.length) this.wake();
        } else if (msg.t === "res") {
          this.settle(msg);
        }
      });
      ws.on("error", () => finish(false));
      ws.on("close", () => {
        finish(false);
        if (this.hubSocket !== ws) return;
        this.hubSocket = undefined;
        this.hubWriteFlag = false;
        this.peerPlugins = [];
        this.pluginsLoaded = false;
        for (const w of [...this.pluginWaiters]) w();
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("Lost the connection to the Figkit hub; retry the call."));
          this.pending.delete(id);
        }
        if (!this.closed) {
          this.role = "starting";
          this.start().catch((e) => this.log(`re-election failed: ${e.message}`));
        }
      });
    });
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const allowed = allowedOrigin(req.headers.origin);
    if (!allowed) {
      this.log(`rejected connection from origin ${req.headers.origin}`);
      ws.close(1008, "origin not allowed");
      return;
    }
    let registered: "plugin" | "peer" | "probe" | undefined;
    let conn: string | undefined;
    const helloTimer = setTimeout(() => {
      if (!registered) ws.close(1008, "hello expected");
    }, 10_000);

    ws.on("message", (data) => {
      let msg: AnyMsg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!registered) {
        if (msg.t !== "hello" || msg.role !== allowed) {
          ws.close(1008, "unexpected hello");
          return;
        }
        clearTimeout(helloTimer);
        const probe = msg.role === "peer" && (msg as HelloPeer).probe === true;
        registered = probe ? "probe" : msg.role;
        conn = randomUUID().slice(0, 8);
        if (msg.role === "plugin") {
          const h = msg as HelloPlugin;
          if (h.protocol !== PROTOCOL_VERSION) this.log(`plugin protocol ${h.protocol} ≠ server ${PROTOCOL_VERSION}`);
          const info: PluginInfo = {
            conn,
            fileName: h.fileName,
            fileKey: h.fileKey,
            pageId: h.pageId,
            pageName: h.pageName,
            editorType: h.editorType,
            user: h.user,
            pluginVersion: h.pluginVersion,
            protocol: h.protocol,
            selection: h.selection ?? [],
            activeAt: Date.now(),
            hidden: h.hidden === true,
            frozen: h.frozen === true,
            write: h.write === true,
          };
          this.plugins.set(conn, { ws, info, alive: true });
          ws.on("pong", () => {
            const c = this.plugins.get(conn!);
            if (c) c.alive = true;
          });
          this.log(`plugin connected: ${h.fileName}`);
          this.broadcast();
          this.wake();
        } else if (probe) {
          /* query-only: answer with the plugin list without counting it as a peer */
          this.probes.add(ws);
        } else {
          this.peers.add(ws);
          this.broadcastPeers();
        }
        ws.send(
          JSON.stringify({
            t: "welcome",
            role: msg.role,
            conn,
            serverVersion: this.version,
            canStop: !!this.onStopRequest,
            peers: this.peers.size,
            write: true,
          }),
        );
        if (msg.role === "peer") ws.send(JSON.stringify({ t: "plugins", plugins: this.list() }));
        return;
      }

      if (registered === "plugin") {
        if (msg.t === "res") {
          const fwd = this.forwarded.get(msg.id);
          if (fwd) {
            this.forwarded.delete(msg.id);
            this.log(`← ${fwd.method} ${msg.ok ? "ok" : `failed: ${msg.error}`} in ${Date.now() - fwd.at} ms`);
            if (fwd.ws.readyState === WebSocket.OPEN) fwd.ws.send(JSON.stringify({ ...msg, id: fwd.id }));
          } else this.settle(msg);
        } else if (msg.t === "state") {
          const c = this.plugins.get(conn!);
          if (c) {
            Object.assign(c.info, {
              pageId: msg.pageId,
              pageName: msg.pageName,
              fileName: msg.fileName,
              selection: msg.selection ?? [],
              activeAt: Date.now(),
              ...(msg.fileKey !== undefined ? { fileKey: msg.fileKey } : {}),
            });
            this.broadcast();
          }
        } else if (msg.t === "visibility") {
          const c = this.plugins.get(conn!);
          const frozen = msg.frozen === true;
          if (c && (c.info.hidden !== msg.hidden || c.info.frozen !== frozen)) {
            c.info.hidden = msg.hidden;
            c.info.frozen = frozen;
            this.log(`"${c.info.fileName}" is ${msg.hidden ? "hidden" : frozen ? "not drawing (covered)" : "visible"}`);
            this.broadcast();
          }
        }
        return;
      }

      // Probe connections only query the plugin list at hello; they may not drive the hub.
      if (registered === "probe") return;

      // Peer.
      if (msg.t === "stop") {
        this.log(this.onStopRequest ? "a newer Figkit asked this hub to stop" : "ignored a stop request (not a figkit serve hub)");
        this.onStopRequest?.();
      } else if (msg.t === "list") {
        ws.send(JSON.stringify({ t: "plugins", plugins: this.list() }));
      } else if (msg.t === "req") {
        let target: PluginConn | undefined;
        if (msg.method === "apply") {
          if (!this.tokenOk(msg.token)) {
            this.log("rejected apply from a peer: bad or missing write token");
            ws.send(JSON.stringify({ t: "res", id: msg.id, ok: false, error: WRITE_TOKEN_ERROR }));
            return;
          }
          try {
            target = this.plugins.get(this.writePlugin(msg.target).conn);
          } catch (e) {
            ws.send(JSON.stringify({ t: "res", id: msg.id, ok: false, error: (e as Error).message }));
            return;
          }
        } else {
          try {
            target = this.plugins.get(this.pick(msg.target).conn);
          } catch (e) {
            ws.send(JSON.stringify({ t: "res", id: msg.id, ok: false, error: (e as Error).message }));
            return;
          }
        }
        if (!target) {
          ws.send(JSON.stringify({ t: "res", id: msg.id, ok: false, error: "plugin disconnected" }));
          return;
        }
        if (target.info.hidden && renders(msg.method, msg.params)) {
          ws.send(JSON.stringify({ t: "res", id: msg.id, ok: false, error: HIDDEN_ERROR }));
          return;
        }
        const id = randomUUID();
        this.activeAt = Date.now();
        this.forwarded.set(id, { ws, id: msg.id, conn: target.info.conn, method: msg.method, at: Date.now() });
        this.log(`→ ${msg.method} (peer) to "${target.info.fileName}"`);
        // Never forward the write token to the plugin.
        target.ws.send(JSON.stringify({ t: "req", id, method: msg.method, params: msg.params }));
      }
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (registered === "plugin" && conn) {
        this.plugins.delete(conn);
        this.log("plugin disconnected");
        // Fail the requests that were waiting on this plugin.
        for (const [id, fwd] of this.forwarded) {
          if (fwd.conn !== conn) continue;
          if (fwd.ws.readyState === WebSocket.OPEN) {
            fwd.ws.send(JSON.stringify({ t: "res", id: fwd.id, ok: false, error: "The Figma plugin disconnected; run it again." }));
          }
          this.forwarded.delete(id);
        }
        for (const [id, p] of this.pending) {
          if (p.conn !== conn) continue;
          clearTimeout(p.timer);
          p.reject(new Error("The Figma plugin disconnected; run it again."));
          this.pending.delete(id);
        }
        this.broadcast();
      } else if (registered === "peer") {
        this.peers.delete(ws);
        for (const [id, fwd] of this.forwarded) if (fwd.ws === ws) this.forwarded.delete(id);
        this.broadcastPeers();
      } else if (registered === "probe") {
        this.probes.delete(ws);
      }
    });
    ws.on("error", () => ws.terminate());
  }

  private broadcast(): void {
    const msg = JSON.stringify({ t: "plugins", plugins: this.list() });
    for (const p of this.peers) if (p.readyState === WebSocket.OPEN) p.send(msg);
  }

  private broadcastPeers(): void {
    const msg = JSON.stringify({ t: "peers", count: this.peers.size });
    for (const c of this.plugins.values()) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(msg);
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  private ping(): void {
    for (const [conn, c] of this.plugins) {
      if (!c.alive) {
        c.ws.terminate();
        this.plugins.delete(conn);
        this.broadcast();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }
}
