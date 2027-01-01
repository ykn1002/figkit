/**
 * The `figkit` command line: the same read operations as the MCP server plus
 * declarative writes (`figkit apply`), for agents that have a shell. Text goes to stdout; images are written to
 * files whose paths are printed, so the agent opens only what it needs.
 *
 * The Figma plugin needs a long-lived process to stay connected to, so the
 * first command starts a background hub (`figkit serve`) and every command
 * joins it as a peer. The hub exits after an idle period.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Bridge, SERVER_VERSION } from "./bridge/hub";
import { compareVersions, refreshUpdateInfo, setup, update, updateNotice } from "./install";
import { log, logFile, setLogErrorSink } from "./log";
import { FORMAT_LEGEND } from "./shared/legend";
import { DEFAULT_PORT, type ApplyOp } from "./shared/protocol";
import { checkBrowser } from "./tools/browser";
import { DEFAULT_BASELINE } from "./tools/baseline";
import { ApplyError, ApplyValidationError, formatApplyResult, prepareApply } from "./tools/apply";
import { doctor, formatDoctor, pluginWarnings } from "./tools/doctor";
import { formatDiff } from "./tools/format";
import type { Visual } from "./tools/media";
import { Figkit, type ComponentsMode, type DesignOptions } from "./tools/ops";
import { parseTarget } from "./tools/target";

export { pluginWarnings };

export const USAGE = `figkit — read and write Figma designs for faithful implementation

Usage: figkit <command> [target] [options]
target: a Figma URL (quote it), node ids like 12:34 (several allowed),
        or nothing = the current selection in Figma.

Read
  design [target]       Compact, exact description of the layers (start here)
      --budget N          approximate output tokens (default 8000)
      --components MODE   auto | inline | names (default auto)
      --depth N  --hidden  --vectors
      -d DIR              also write the icons and images there; layers name their file
      --current-color     with -d: monochrome icons use currentColor
      --project DIR       codebase whose colour/font variables, icons and components
                          to point at (default: current folder; none: off)
      --screenshot        also render a PNG of the target and print its path
      --mode COLLECTION=MODE  resolve bound variables for this variable mode (repeatable)
      --save [FILE]       also save the snapshot as a baseline for figkit diff
                          (default ${DEFAULT_BASELINE})
      --all-components    with --save: include components not used in the target (for diff)
      --json              JSON result: { text, stats, assets?, screenshot?, saved? }
  screenshot [target]   Render to PNG(s) sized for vision; prints the file paths
      -o PATH  --scale N  --full PATH (also save the full-resolution PNG)  --json
  assets [target]       Write the icons (SVG), images and pattern tiles to a folder
      -d DIR (default figma-assets)  --as auto|svg|png  --scale N  --current-color
      --skip-images       only export SVG graphics (auto mode)
      --prefix NAME       prefix generated file names (e.g. icon-star.svg)
      --project DIR       codebase whose icons to reuse (default: current folder; none: off)
      --json              JSON result: { dir, files, failures, ... }
  comments [target]     File comments via the Figma REST API (needs FIGMA_ACCESS_TOKEN or FIGMA_OAUTH_TOKEN)
      --unresolved  --node ID  --cache-ttl SEC  --json
  tokens                Variables and styles   --format list|css|json  --filter TEXT  --json
  css <target>          Figma's own Dev Mode CSS for those layers  --json
  outline               Pages and top-level frames   --page NAME|*  --depth N  --json
  find <query>          Search layers   --text  --type TYPE (repeatable)  --page NAME  --within ID  --limit N  --json
  diff [target]         What changed since a saved baseline (see design --save)
      --base FILE         baseline file (default ${DEFAULT_BASELINE})
      --update            refresh the baseline with the current snapshot after diffing
      --all-components    compare all components in the file (baseline must be saved with it)  --json
  status                Connected Figma files and their selections  --json  --verbose (same as doctor)
  doctor                Diagnose the CLI, hub, Figma and plugin connection  --json

Write
  apply <FILE|->        Apply a JSON list of edit ops to the open Figma file (needs edit access)
      --dry-run           validate and resolve only; write nothing
      --continue          keep going after a failed op (default: stop at the first)
      --json              JSON result: { ok, dryRun, applied, results, warnings, preflight? }

Verify
  compare [target]      Pixel-diff your implementation against Figma; lists the differing
                        layers and writes a design | implementation | diff image
      --url URL [--selector CSS] [--wait-for CSS]   render your running page (or a file:// page, served locally) at the design's width
      --image PNG                                   or use a screenshot you took
      --threshold N (0–1, default 0.1)  -o PATH  --json

Install
  setup                 Link the Figkit skill, show where the Figma plugin is, check the browser
      --skills-dir DIR    skills folder (default: $FIGKIT_SKILLS_DIR, then $CLAUDE_CONFIG_DIR/skills;
                          when none is set, setup prints the skill path without writing)
  update                Install the latest Figkit from npm

Other
  format                Legend for the design output
  serve [--idle MIN]    Run the hub in the foreground (otherwise started automatically;
                        exits after MIN idle minutes, default 60, 0 = never)
  mcp                   Run as an MCP server over stdio

Global: --file NAME|KEY  pick the Figma file when several are open
        --port N         default ${DEFAULT_PORT} (or FIGKIT_PORT)`;

type OptionSpec = Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }>;
type Values = Record<string, string | boolean | string[] | undefined>;

const GLOBAL: OptionSpec = { file: { type: "string" }, port: { type: "string" }, help: { type: "boolean", short: "h" } };

const SPECS: Record<string, OptionSpec> = {
  design: {
    budget: { type: "string" },
    components: { type: "string" },
    depth: { type: "string" },
    hidden: { type: "boolean" },
    vectors: { type: "boolean" },
    dir: { type: "string", short: "d" },
    "current-color": { type: "boolean" },
    project: { type: "string" },
    screenshot: { type: "boolean" },
    mode: { type: "string", multiple: true },
    save: { type: "string" },
    "all-components": { type: "boolean" },
    json: { type: "boolean" },
  },
  screenshot: { out: { type: "string", short: "o" }, scale: { type: "string" }, full: { type: "string" }, json: { type: "boolean" } },
  assets: {
    dir: { type: "string", short: "d" },
    as: { type: "string" },
    scale: { type: "string" },
    "current-color": { type: "boolean" },
    "skip-images": { type: "boolean" },
    prefix: { type: "string" },
    project: { type: "string" },
    json: { type: "boolean" },
  },
  comments: { unresolved: { type: "boolean" }, node: { type: "string" }, "cache-ttl": { type: "string" }, json: { type: "boolean" } },
  tokens: { format: { type: "string" }, filter: { type: "string" }, json: { type: "boolean" } },
  css: { json: { type: "boolean" } },
  outline: { page: { type: "string" }, depth: { type: "string" }, json: { type: "boolean" } },
  find: { text: { type: "boolean" }, type: { type: "string", multiple: true }, page: { type: "string" }, within: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" } },
  apply: { "dry-run": { type: "boolean" }, continue: { type: "boolean" }, json: { type: "boolean" } },
  status: { verbose: { type: "boolean" }, json: { type: "boolean" } },
  doctor: { json: { type: "boolean" } },
  diff: { base: { type: "string" }, update: { type: "boolean" }, "all-components": { type: "boolean" }, json: { type: "boolean" } },
  compare: {
    url: { type: "string" },
    selector: { type: "string" },
    "wait-for": { type: "string" },
    image: { type: "string" },
    threshold: { type: "string" },
    out: { type: "string", short: "o" },
    json: { type: "boolean" },
  },
  format: {},
  setup: { "skills-dir": { type: "string" } },
  update: {},
  serve: { idle: { type: "string" } },
  mcp: {},
};

export class UsageError extends Error {}

/** Whether `arg` looks like a Figma target (URL or node id) rather than a baseline file path. */
function isTargetArg(arg: string): boolean {
  if (!arg.trim()) return false;
  try {
    const t = parseTarget(arg);
    return t.ids.length > 0 || !!t.fileKey;
  } catch {
    return false;
  }
}

/** Whether a `design` option token takes a following value argument. */
function flagTakesValue(token: string): boolean {
  if (!token.startsWith("-") || token === "-" || token === "--") return false;
  const specs = { ...GLOBAL, ...SPECS.design };
  if (token.startsWith("--")) {
    const name = token.slice(2);
    if (name.includes("=")) return false;
    return specs[name]?.type === "string";
  }
  const short = token.slice(1);
  if (short.length !== 1) return false;
  return Object.values(specs).some((s) => s.short === short && s.type === "string");
}

/** A trailing argument that looks like a baseline file path, not a bare word that could be a mistyped target. */
function isPathLike(arg: string): boolean {
  if (!arg || arg.startsWith("-")) return false;
  if (arg.includes("/") || arg.includes("\\") || arg.startsWith(".")) return true;
  return arg.lastIndexOf(".") > 0;
}

/** Whether `arg` was meant as a target even if parseTarget rejects it (malformed URL / node id). */
function looksLikeTarget(arg: string): boolean {
  return isTargetArg(arg) || /^https?:\/\//i.test(arg) || /figma\.com(?:\/|$|\?)/i.test(arg) || /^#?I?\d+[:;-]/.test(arg);
}

/**
 * Bare `--save` (no value, followed by another flag, or followed by a target) uses the default baseline path.
 * A target-shaped next argument that is an existing file is treated as the file; `--save <target> <file>`
 * reads a trailing path-like argument after the target run as the file.
 */
export function withDefaultSave(args: string[], exists: (p: string) => boolean = existsSync): string[] {
  const out = [...args];
  let i = 0;
  while (i < out.length) {
    const tok = out[i]!;
    if (tok === "--") break;
    if (tok !== "--save") {
      if (tok.startsWith("-") && tok !== "-" && flagTakesValue(tok)) i++;
      i++;
      continue;
    }
    const next = out[i + 1];
    if (next === undefined || next.startsWith("-")) {
      out[i] = `--save=${DEFAULT_BASELINE}`;
      i++;
      continue;
    }
    if (isTargetArg(next) && exists(next)) {
      // an existing file whose name looks like a target: leave `--save FILE` for parseArgs
      i++;
      continue;
    }
    if (isTargetArg(next)) {
      out[i] = `--save=${DEFAULT_BASELINE}`;
      // Collect positionals after `--save` to spot `--save <target> <file>`.
      const pos: number[] = [];
      let k = i + 1;
      while (k < out.length) {
        const t = out[k]!;
        if (t === "--") {
          k++;
          while (k < out.length) pos.push(k++);
          break;
        }
        if (t.startsWith("-") && t !== "-") {
          k++;
          if (flagTakesValue(t) && k < out.length) k++;
          continue;
        }
        pos.push(k++);
      }
      let p = 0;
      while (p < pos.length && isTargetArg(out[pos[p]!]!)) p++;
      if (p < pos.length && p === pos.length - 1 && isPathLike(out[pos[p]!]!)) {
        const file = out[pos[p]!]!;
        out[i] = `--save=${file}`;
        out.splice(pos[p]!, 1);
      }
      i++;
      continue;
    }
    if (looksLikeTarget(next)) {
      // Malformed target: leave it positional so parseTarget reports the real error.
      out[i] = `--save=${DEFAULT_BASELINE}`;
      i++;
      continue;
    }
    // next is the baseline FILE: leave `--save FILE` for parseArgs
    i++;
  }
  return out;
}

function num(v: Values, key: string, min: number, max: number): number | undefined {
  const raw = v[key];
  if (raw === undefined) return undefined;
  const x = Number(raw);
  if (!Number.isFinite(x) || x < min || x > max) throw new UsageError(`--${key} must be a number between ${min} and ${max}`);
  return x;
}

function oneOf<T extends string>(v: Values, key: string, allowed: readonly T[]): T | undefined {
  const raw = v[key];
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw as T)) throw new UsageError(`--${key} must be one of: ${allowed.join(", ")}`);
  return raw as T;
}

const str = (v: Values, key: string) => v[key] as string | undefined;

/** `--mode Collection=Mode` (repeatable) → [{ collection, mode }]. */
function modesOf(v: Values): { collection: string; mode: string }[] | undefined {
  const raw = v.mode as string[] | undefined;
  if (!raw?.length) return undefined;
  return raw.map((s) => {
    const i = s.indexOf("=");
    if (i <= 0 || i === s.length - 1) throw new UsageError(`--mode must be COLLECTION=MODE (got "${s}")`);
    const collection = s.slice(0, i).trim();
    const mode = s.slice(i + 1).trim();
    if (!collection || !mode) throw new UsageError(`--mode must be COLLECTION=MODE (got "${s}")`);
    return { collection, mode };
  });
}

/** Where images go when -o is not given. */
export function imageDir(): string {
  return path.join(os.tmpdir(), "figkit");
}

const FILE_KEY = /^[A-Za-z0-9]{10,}$/;

/** Whether a running hub has an open file matching `file` (name, conn or key); never starts a hub. */
async function hubHasFile(port: number, file: string): Promise<boolean> {
  const probe = new Bridge({ port, role: "peer", connectTimeoutMs: 500, probe: true });
  try {
    await probe.start();
    await probe.waitForPlugins(1_000);
    const lower = file.toLowerCase();
    const hit = probe.list().some((p) => p.conn === file || p.fileKey === file || p.fileName.toLowerCase() === lower || p.fileName.toLowerCase().includes(lower));
    log.debug("comments hub probe", { port, file, hit });
    return hit;
  } catch {
    return false;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

async function commentsNeedsHub(port: number, values: Values, positionals: string[]): Promise<boolean> {
  const target = positionals.length ? positionals.join(" ") : undefined;
  if (target) {
    try {
      if (parseTarget(target).fileKey) return false;
    } catch {
      return false; // let the command report the bad target without starting a hub
    }
  }
  const file = str(values, "file");
  // --file NAME|KEY: a key-shaped value is either the REST key of a file no plugin has open,
  // or the name of an open file. Ask a running hub first, and only treat it as a key when it doesn't match.
  if (file && FILE_KEY.test(file) && !file.includes(" ")) return hubHasFile(port, file);
  return true;
}

function jsonOut(x: unknown): string {
  return JSON.stringify(x, null, 2);
}

/** Write a visual result's images and return the text plus the saved paths. */
function deliver(v: Visual, out: string | undefined, kind: string): { text: string; images: string[] } {
  if (!v.images.length) return { text: v.text, images: [] };
  const base = out ?? path.join(imageDir(), `${kind}-${Date.now().toString(36)}.png`);
  mkdirSync(path.dirname(path.resolve(base)), { recursive: true });
  const ext = path.extname(base) || ".png";
  const stem = base.slice(0, base.length - path.extname(base).length);
  const files = v.images.map((png, i) => {
    const f = path.resolve(i === 0 ? `${stem}${ext}` : `${stem}-${i + 1}${ext}`);
    writeFileSync(f, png);
    return f;
  });
  return { text: v.text, images: files };
}

function renderDelivered(d: { text: string; images: string[] }, json: boolean): string {
  if (json) return jsonOut({ text: d.text, images: d.images });
  return [d.text, ...d.images.map((f) => `image: ${f}`)].join("\n");
}

async function run(cmd: string, v: Values, pos: string[], figkit: Figkit, ctx: { noHub?: boolean; apply?: ApplyOp[] } = {}): Promise<string> {
  const target = pos.length ? pos.join(" ") : undefined;
  const file = str(v, "file");
  const json = v.json === true;
  switch (cmd) {
    case "status":
      return json ? jsonOut(await figkit.statusInfo()) : figkit.status();
    case "design": {
      const projectArg = str(v, "project");
      const opts: DesignOptions = {
        target,
        file,
        budget: num(v, "budget", 500, 100_000),
        components: oneOf<ComponentsMode>(v, "components", ["auto", "inline", "names"]),
        depth: num(v, "depth", 0, 1000),
        includeHidden: v.hidden === true,
        expandVectors: v.vectors === true,
        assetsDir: str(v, "dir"),
        currentColor: v["current-color"] === true,
        project: projectArg === "none" ? false : projectArg,
        hints: "cli",
        modes: modesOf(v),
        save: str(v, "save"),
        allComponents: v["all-components"] === true,
      };
      const wantShot = v.screenshot === true;
      const res = await figkit.designResult({ ...opts, screenshot: wantShot });
      if (!wantShot) return json ? jsonOut(res) : res.text;
      const { screenshot: shot, ...rest } = res;
      const delivered = deliver(shot!, undefined, "screenshot");
      if (json) return jsonOut({ ...rest, screenshot: { text: delivered.text, images: delivered.images } });
      return `${rest.text}\n\n## screenshot\n${renderDelivered(delivered, false)}`;
    }
    case "screenshot":
      return renderDelivered(
        deliver(await figkit.screenshot({ target, file, scale: num(v, "scale", 0.1, 4), saveTo: str(v, "full") }), str(v, "out"), "screenshot"),
        json,
      );
    case "assets": {
      const projectArg = str(v, "project");
      const res = await figkit.assetsResult({
        target,
        file,
        dir: str(v, "dir"),
        as: oneOf(v, "as", ["auto", "svg", "png"] as const),
        scale: num(v, "scale", 0.5, 4),
        currentColor: v["current-color"] === true,
        skipImages: v["skip-images"] === true,
        prefix: str(v, "prefix"),
        project: projectArg === "none" ? false : projectArg,
      });
      return json ? jsonOut(res.data) : res.text;
    }
    case "comments": {
      const opts = {
        target,
        file,
        unresolved: v.unresolved === true,
        node: str(v, "node"),
        cacheTtl: num(v, "cache-ttl", 0, 7 * 24 * 3600),
        fileIsKey: ctx.noHub === true,
      };
      return json ? jsonOut(await figkit.commentsData(opts)) : figkit.comments(opts);
    }
    case "diff": {
      const base = str(v, "base") ?? DEFAULT_BASELINE;
      const data = await figkit.diffData({
        target,
        file,
        base,
        update: v.update === true,
        allComponents: v["all-components"] === true,
      });
      return json ? jsonOut(data) : formatDiff(data);
    }
    case "tokens":
      return figkit.tokens({
        file,
        format: json ? "json" : oneOf(v, "format", ["list", "css", "json"] as const),
        filter: str(v, "filter"),
      });
    case "css":
      if (!target) throw new UsageError("css needs a target (node id or URL)");
      return json ? jsonOut(await figkit.cssData({ target, file })) : figkit.css({ target, file });
    case "outline": {
      const opts = { file, page: str(v, "page"), depth: num(v, "depth", 1, 4) };
      return json ? jsonOut(await figkit.outlineData(opts)) : figkit.outline(opts);
    }
    case "apply": {
      if (!ctx.apply) throw new UsageError("apply needs a JSON file (or - for stdin)");
      const res = await figkit.applyData({
        ops: ctx.apply,
        dryRun: v["dry-run"] === true,
        continueOnError: v.continue === true,
        file,
      });
      const output = json ? jsonOut(res) : formatApplyResult(res, file, ctx.apply.length);
      if (!res.ok) {
        const first = res.preflight?.[0]?.error ?? res.results.find((r) => !r.ok)?.error ?? "apply failed";
        throw new ApplyError(first, output);
      }
      return output;
    }
    case "find": {
      if (!target) throw new UsageError("find needs a query");
      const opts = {
        query: target,
        file,
        text: v.text === true,
        types: (v.type as string[] | undefined)?.map((t) => t.toUpperCase()),
        page: str(v, "page"),
        within: str(v, "within"),
        limit: num(v, "limit", 1, 200),
      };
      return json ? jsonOut(await figkit.findData(opts)) : figkit.find(opts);
    }
    case "compare": {
      if (!v.url === !v.image) throw new UsageError("compare needs --url (your running page) or --image (a PNG screenshot)");
      const res = await figkit.compare({
        target,
        file,
        url: str(v, "url"),
        selector: str(v, "selector"),
        waitFor: str(v, "wait-for"),
        image: str(v, "image"),
        threshold: num(v, "threshold", 0, 1),
      });
      return renderDelivered(deliver(res, str(v, "out"), "compare"), json);
    }
    default:
      throw new UsageError(`Unknown command "${cmd}". Run figkit help.`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Start `figkit serve` detached; it outlives this command so the plugin stays connected. */
function spawnHub(port: number): string {
  const logPath = logFile();
  mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  const entry = fileURLToPath(import.meta.url);
  spawn(process.execPath, [...process.execArgv, entry, "serve", "--port", String(port)], {
    detached: true,
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  }).unref();
  return logPath;
}

/** Something accepts TCP connections on the port. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

/** The hub is a `figkit serve` from an older Figkit, which stops when asked. */
function outdatedHub(bridge: Bridge): boolean {
  return bridge.hubCanStop && !!bridge.hubVersion && compareVersions(bridge.hubVersion, SERVER_VERSION) < 0;
}

/** Ask the hub to stop and wait until its port is free (up to 3 s). */
async function stopHub(bridge: Bridge, port: number): Promise<void> {
  bridge.askHubToStop();
  await bridge.close();
  for (const until = Date.now() + 3_000; Date.now() < until && (await portInUse(port)); ) await sleep(100);
}

/**
 * Join the running hub as a peer, starting one first if needed. A hub left
 * running by an older Figkit is replaced by this version's.
 */
async function joinHub(port: number, say: (m: string) => void): Promise<{ bridge: Bridge; fresh: boolean }> {
  let bridge = new Bridge({ port, role: "peer", log: say });
  try {
    await bridge.start();
    if (!outdatedHub(bridge)) return { bridge, fresh: false };
    say(`replacing the hub of Figkit ${bridge.hubVersion}`);
    await stopHub(bridge, port);
    bridge = new Bridge({ port, role: "peer", log: say });
    await bridge.start(); // it did not stop in time: use it anyway
    return { bridge, fresh: false };
  } catch {
    /* no hub (any more) */
  }
  const logPath = spawnHub(port);
  for (const until = Date.now() + 6_000; Date.now() < until; ) {
    await sleep(150);
    try {
      await bridge.start();
      return { bridge, fresh: true };
    } catch {
      /* still starting */
    }
  }
  throw new Error(`Could not start the Figkit hub on port ${port} (is another program using it? set FIGKIT_PORT). Log: ${logPath}`);
}

async function serve(port: number, idleMin: number, say: (m: string) => void): Promise<void> {
  const bridge: Bridge = new Bridge({ port, role: "hub", log: say, onStopRequest: () => stop("a newer Figkit replaces this hub") });
  try {
    await bridge.start();
  } catch (e) {
    say((e as Error).message);
    return;
  }
  function stop(why: string) {
    say(`stopping: ${why}`);
    bridge.close().finally(() => process.exit(0));
  }
  // Commands mention a newer release; the check runs here so that they never wait on the network.
  const check = () => refreshUpdateInfo().catch(() => {});
  void check();
  setInterval(check, 6 * 60 * 60 * 1000);
  if (idleMin > 0) {
    setInterval(() => {
      if (bridge.idleMs > idleMin * 60_000) stop(`idle for ${idleMin} min`);
    }, Math.min(30_000, idleMin * 30_000));
  }
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  await new Promise(() => {}); // until stopped
}

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Use this bridge instead of joining or starting a hub (tests). */
  bridge?: Bridge;
  /** stdin content for `figkit apply -` (tests). */
  stdin?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks).toString("utf8");
}

/** Run one command. Returns the exit code. */
export async function runCli(argv: string[], io: CliIO = { out: (t) => process.stdout.write(`${t}\n`), err: (t) => process.stderr.write(`${t}\n`) }): Promise<number> {
  setLogErrorSink((line) => io.err(line));
  const [cmd = "help", ...restArgs] = argv;
  let rest = restArgs;
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    io.out(SERVER_VERSION);
    return 0;
  }
  const spec = SPECS[cmd];
  if (!spec) {
    io.err(`Unknown command "${cmd}".\n\n${USAGE}`);
    return 2;
  }
  if (cmd === "design") rest = withDefaultSave(rest);
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: rest, options: { ...GLOBAL, ...spec }, allowPositionals: true, strict: true }) as {
      values: Values;
      positionals: string[];
    });
  } catch (e) {
    io.err(`${(e as Error).message}\nRun figkit help.`);
    return 2;
  }
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (cmd === "format") {
    io.out(FORMAT_LEGEND);
    return 0;
  }
  if (cmd === "setup") {
    io.out(await setup({ skillsDir: str(values, "skills-dir"), checkBrowser }));
    return 0;
  }
  if (cmd === "update") {
    const r = await update();
    (r.code ? io.err : io.out)(r.text);
    return r.code;
  }

  let port: number;
  let idle: number;
  try {
    port = num(values, "port", 1, 65535) ?? Number(process.env.FIGKIT_PORT ?? DEFAULT_PORT);
    idle = num(values, "idle", 0, 7 * 24 * 60) ?? 60;
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }

  // Local validation before any hub/plugin work: bad JSON exits 2 and sends nothing.
  let preparedApply: ApplyOp[] | undefined;
  if (cmd === "apply") {
    try {
      const input = positionals[0];
      if (!input) throw new ApplyValidationError("apply needs a JSON file (or - for stdin)");
      if (positionals.length > 1) throw new ApplyValidationError("apply takes one JSON file");
      let raw: string;
      if (input === "-") {
        raw = io.stdin !== undefined ? io.stdin : await readStdin();
      } else {
        try {
          raw = readFileSync(input, "utf8");
        } catch (e) {
          throw new ApplyValidationError(`Cannot read ${input}: ${(e as Error).message}`);
        }
      }
      preparedApply = prepareApply(raw);
    } catch (e) {
      io.err(`Error: ${(e as Error).message}`);
      return 2;
    }
  }

  // `comments` with a URL or file key only calls the REST API; don't start/join a hub just for that.
  if (cmd === "comments" && !(await commentsNeedsHub(port, values, positionals))) {
    const bridge = io.bridge ?? new Bridge({ port, role: "peer" });
    const figkit = new Figkit(bridge);
    try {
      io.out(await run(cmd, values, positionals, figkit, { noHub: true }));
      return 0;
    } catch (e) {
      io.err(`Error: ${(e as Error).message}`);
      return e instanceof UsageError ? 2 : 1;
    } finally {
      if (!io.bridge) await bridge.close();
    }
  }
  if (cmd === "doctor" || (cmd === "status" && values.verbose === true)) {
    const report = await doctor({ port, bridge: io.bridge });
    io.out(values.json === true ? jsonOut(report) : formatDoctor(report));
    return cmd === "doctor" && !report.ok ? 1 : 0;
  }
  if (cmd === "serve") {
    await serve(port, idle, (m) => io.err(`[figkit ${new Date().toISOString()}] ${m}`));
    return 0;
  }
  if (cmd === "mcp") {
    process.env.FIGKIT_PORT = String(port);
    const { main } = await import("./server");
    await main();
    await new Promise(() => {}); // the MCP server exits the process itself
  }

  let bridge = io.bridge;
  let fresh = false;
  try {
    if (!bridge) ({ bridge, fresh } = await joinHub(port, (m) => log.debug("bridge", { message: m })));
    const figkit = new Figkit(bridge);
    // A hub that just started has to wait for the plugin's reconnect backoff.
    if (fresh) figkit.pluginWaitMs = 8_000;
    io.out(await run(cmd, values, positionals, figkit, { apply: preparedApply }));
    for (const line of [...pluginWarnings(bridge.list()), updateNotice()]) if (line) io.err(`figkit: ${line}`);
    return 0;
  } catch (e) {
    if (e instanceof ApplyError) {
      if (e.output) io.out(e.output);
      io.err(`Error: ${e.message}`);
      return 1;
    }
    io.err(`Error: ${(e as Error).message}`);
    return e instanceof UsageError ? 2 : 1;
  } finally {
    if (bridge && !io.bridge) await bridge.close();
  }
}
