/** `figkit doctor`: diagnose the CLI → hub → Figma plugin connection. */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { Bridge, SERVER_VERSION } from "../bridge/hub";
import { packageRoot } from "../install";
import { logFile } from "../log";
import { PROTOCOL_VERSION, type PluginInfo } from "../shared/protocol";
import { figmaConfigFile, figmaTokenStatus, type TokenStatus } from "./comments";

const execFileAsync = promisify(execFile);

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  node: string;
  platform: string;
  port: number;
  hub: {
    running: boolean;
    version?: string;
    portInUse: boolean;
    logFile: string;
    logTail?: string[];
  };
  figma: { running?: boolean };
  plugin: {
    manifest: string;
    built: boolean;
    connected: PluginInfo[];
    warnings: string[];
  };
  comments: { token: TokenStatus };
  checks: DoctorCheck[];
  nextSteps: string[];
}

export interface DoctorOptions {
  port: number;
  /** Use this bridge instead of probing the port (tests, or an already joined CLI). */
  bridge?: Bridge;
  /** Override the Figma desktop process check (tests). */
  detectFigma?: () => boolean | undefined | Promise<boolean | undefined>;
  /** Override the package root whose plugin manifest/dist are checked (tests). */
  root?: string;
}

/** Plugins whose code is from another Figkit version: Figma keeps running the old code until the plugin is restarted. */
export function pluginWarnings(plugins: PluginInfo[]): string[] {
  return plugins
    .filter((p) => p.pluginVersion && p.pluginVersion !== SERVER_VERSION)
    .map(
      (p) =>
        `the Figkit plugin in "${p.fileName}" is version ${p.pluginVersion}, figkit is ${SERVER_VERSION}. Close the plugin in Figma and run it again. ` +
        "If it keeps the old version, Figma loads it from an old folder: run figkit setup and import the manifest it shows.",
    );
}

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

/** Best effort: whether the Figma desktop app is running. Undefined when it cannot be checked. */
export async function detectFigma(): Promise<boolean | undefined> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq Figma.exe", "/NH"], {
        encoding: "utf8",
        timeout: 2_500,
        windowsHide: true,
      });
      return /Figma\.exe/i.test(stdout);
    }
    const pattern = process.platform === "darwin" ? "Figma.*\\.app/Contents/MacOS/Figma" : "figma";
    const { stdout } = await execFileAsync("pgrep", ["-f", pattern], { encoding: "utf8", timeout: 2_500 });
    // pgrep -f matches this Node process too when Figkit's install path contains "figma".
    return stdout.split(/\s+/).some((pid) => pid !== "" && pid !== String(process.pid));
  } catch (e) {
    if ((e as { code?: unknown }).code === 1) return false; // pgrep: no match
    return undefined;
  }
}

function readLogTail(file: string, lines = 8): string[] {
  try {
    // An old log from a previous hub is noise, not a clue.
    if (Date.now() - statSync(file).mtimeMs > 10 * 60_000) return [];
    return readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

async function probeHub(port: number, existing?: Bridge): Promise<{ running: boolean; version?: string; plugins: PluginInfo[]; portInUse: boolean }> {
  if (existing) {
    await existing.start().catch(() => {});
    const running = existing.mode === "hub" || existing.mode === "peer";
    return {
      running,
      version: existing.mode === "hub" ? existing.version : existing.hubVersion,
      plugins: existing.list(),
      portInUse: running,
    };
  }
  const probe = new Bridge({ port, role: "peer", connectTimeoutMs: 800, probe: true });
  try {
    await probe.start();
    await probe.waitForPlugins(1_000);
    const result = { running: true, version: probe.hubVersion, plugins: probe.list(), portInUse: true };
    await probe.close();
    return result;
  } catch {
    await probe.close().catch(() => {});
  }
  return { running: false, plugins: [], portInUse: await portInUse(port) };
}

export async function doctor(opts: DoctorOptions): Promise<DoctorReport> {
  const port = opts.bridge?.port ?? opts.port;
  const root = opts.root ?? packageRoot();
  const manifest = path.join(root, "plugin", "manifest.json");
  const built = existsSync(manifest) && existsSync(path.join(root, "plugin", "dist", "code.js")) && existsSync(path.join(root, "plugin", "dist", "ui.html"));
  const [hub, figma] = await Promise.all([probeHub(port, opts.bridge), Promise.resolve((opts.detectFigma ?? detectFigma)())]);
  const warnings = pluginWarnings(hub.plugins);
  for (const p of hub.plugins) {
    if (p.protocol !== PROTOCOL_VERSION) {
      warnings.push(`the Figkit plugin in "${p.fileName}" speaks protocol ${p.protocol}, figkit expects ${PROTOCOL_VERSION}. Close the plugin and run it again, or re-import the plugin manifest.`);
    }
  }
  const log = logFile();
  const tail = !hub.running ? readLogTail(log) : [];
  const checks: DoctorCheck[] = [];
  const nextSteps: string[] = [];

  checks.push({
    id: "CLI",
    status: "ok",
    detail: `Figkit ${SERVER_VERSION} on Node ${process.version} (${process.platform} ${process.arch})`,
  });

  if (hub.running) {
    const versionNote = hub.version && hub.version !== SERVER_VERSION ? ` (CLI is ${SERVER_VERSION})` : "";
    checks.push({
      id: "Hub",
      status: hub.version && hub.version !== SERVER_VERSION ? "warn" : "ok",
      detail: `running on 127.0.0.1:${port}${hub.version ? ` (Figkit ${hub.version}${versionNote})` : ""}`,
      ...(hub.version && hub.version !== SERVER_VERSION
        ? { hint: "A hub from another Figkit version is running. Run figkit update, then run any figkit command to replace it (or restart the MCP server)." }
        : {}),
    });
    if (hub.version && hub.version !== SERVER_VERSION) {
      nextSteps.push("Restart the running Figkit hub (run any figkit command, or restart the MCP server) so it matches the CLI.");
    }
  } else if (hub.portInUse) {
    checks.push({
      id: "Hub",
      status: "fail",
      detail: `port ${port} is in use, but it is not a reachable Figkit hub`,
      hint: "Another program (or an incompatible Figkit) is using the port. Stop it, or set FIGKIT_PORT and update the plugin port (plugin/src/ui.html, plugin/manifest.json) and rebuild.",
    });
    nextSteps.push(
      `Port ${port} is used by another program. Stop it, or set FIGKIT_PORT to a free port and update the plugin port (plugin/src/ui.html, plugin/manifest.json), then rebuild.`,
    );
  } else {
    checks.push({
      id: "Hub",
      status: "fail",
      detail: `no Figkit hub is running on 127.0.0.1:${port}`,
      hint: "Run any figkit command, e.g. figkit status (or figkit serve), to start it.",
    });
    nextSteps.push("Start the hub: run figkit status (or figkit serve) in a terminal.");
  }

  if (figma === true) {
    checks.push({ id: "Figma desktop", status: "ok", detail: "process is running" });
  } else if (figma === false) {
    checks.push({
      id: "Figma desktop",
      status: "warn",
      detail: "process was not found",
      hint: "Open the Figma desktop app; imported development plugins do not run in a browser.",
    });
    nextSteps.push("Open the Figma desktop app.");
  } else {
    checks.push({ id: "Figma desktop", status: "info", detail: "could not check whether it is running" });
  }

  if (built) {
    checks.push({ id: "Plugin manifest", status: "ok", detail: manifest });
  } else {
    checks.push({
      id: "Plugin manifest",
      status: "fail",
      detail: `${manifest} or plugin/dist is missing`,
      hint: `Run npm run build in ${root}.`,
    });
    nextSteps.push(`Build the plugin: run npm run build in ${root}.`);
  }

  if (!hub.plugins.length) {
    checks.push({
      id: "Plugin",
      status: "fail",
      detail: "no Figma file is connected",
      hint: `In Figma desktop: open the file and run Plugins → Development → Figkit. If Figkit is not in that menu, choose Import plugin from manifest… and pick ${manifest}. Keep the plugin window open.`,
    });
    nextSteps.push(
      `In Figma desktop, open the file and run Plugins → Development → Figkit. If Figkit is not in that menu, choose Import plugin from manifest… and pick ${manifest}. Keep the plugin window open.`,
    );
  } else {
    const lines = hub.plugins.map((p) => {
      const key = p.fileKey ? `key ${p.fileKey}` : "file key not reported";
      const state = p.hidden ? " · window hidden" : p.frozen ? " · not drawing" : "";
      return `"${p.fileName}" (${key}) · page "${p.pageName}" · plugin ${p.pluginVersion} · protocol ${p.protocol}${state}`;
    });
    const noKey = hub.plugins.every((p) => !p.fileKey);
    const hint = warnings.length
      ? "Close the Figkit plugin in Figma and run it again; if it keeps the old version, re-import the manifest."
      : noKey
        ? "The plugin did not report its file key; links still match by file name and node ids. Use a private plugin manifest with enablePrivatePluginApi to report it."
        : undefined;
    checks.push({
      id: "Plugin",
      status: warnings.length ? "warn" : "ok",
      detail: lines.join("\n"),
      ...(hint ? { hint } : {}),
    });
    if (warnings.length) nextSteps.push(`Close the Figkit plugin in Figma and run it again; if it keeps the old version, re-import ${manifest}.`);
  }

  const token = figmaTokenStatus();
  if (token.found) {
    if (token.source === "file") {
      const mode = token.mode ?? 0;
      const posix = process.platform !== "win32";
      if (posix && mode & 0o077) {
        checks.push({
          id: "Comments token",
          status: "warn",
          detail: `found in ${token.path}, but permissions are ${mode.toString(8)} (group/other can read it)`,
          hint: `Run chmod 600 ${token.path}.`,
        });
        nextSteps.push(`Restrict the token file permissions: chmod 600 ${token.path}.`);
      } else {
        checks.push({
          id: "Comments token",
          status: "ok",
          detail: `found in ${token.path}${posix ? ` (mode ${mode.toString(8)})` : ""}${token.oauth ? " (OAuth)" : ""}`,
        });
      }
    } else {
      checks.push({ id: "Comments token", status: "ok", detail: `found in environment variable ${token.name}${token.oauth ? " (OAuth)" : ""}` });
    }
  } else {
    checks.push({
      id: "Comments token",
      status: "info",
      detail: "no Figma REST token found",
      hint: `figkit comments needs one: put FIGMA_ACCESS_TOKEN=... (or FIGMA_OAUTH_TOKEN=... for an OAuth token) in ${figmaConfigFile()} (chmod 600), or set FIGMA_ACCESS_TOKEN / FIGMA_OAUTH_TOKEN.`,
    });
  }

  const ok =
    hub.running &&
    built &&
    hub.plugins.length > 0 &&
    warnings.length === 0 &&
    (!hub.version || hub.version === SERVER_VERSION);

  return {
    ok,
    version: SERVER_VERSION,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    port,
    hub: {
      running: hub.running,
      ...(hub.version ? { version: hub.version } : {}),
      portInUse: hub.portInUse,
      logFile: log,
      ...(tail.length ? { logTail: tail } : {}),
    },
    figma: { ...(figma !== undefined ? { running: figma } : {}) },
    plugin: { manifest, built, connected: hub.plugins, warnings },
    comments: { token },
    checks,
    nextSteps,
  };
}

const SYMBOL: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function formatDoctor(r: DoctorReport): string {
  const lines = [`Figkit doctor — Figkit ${r.version} · Node ${r.node} · ${r.platform}`, ""];
  for (const c of r.checks) {
    const [first, ...rest] = c.detail.split("\n");
    lines.push(`${SYMBOL[c.status]} ${c.id}: ${first}`);
    for (const line of rest) lines.push(`    ${line}`);
    if (c.hint) lines.push(`    → ${c.hint}`);
  }
  if (r.hub.logTail?.length) {
    lines.push("", `Recent hub log (${r.hub.logFile}):`, ...r.hub.logTail.map((l) => `  ${l}`));
  }
  if (r.nextSteps.length) {
    lines.push("", "Next steps:");
    r.nextSteps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  } else {
    lines.push("", "Everything is connected.");
  }
  return lines.join("\n");
}
