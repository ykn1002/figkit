/**
 * Process-wide logger for Figkit commands.
 *
 * Levels: debug < info < warn < error. By default every line at or above info
 * is appended to the log file ($TMPDIR/figkit/hub.log, or FIGKIT_LOG_FILE) for
 * after-the-fact diagnosis, while only warnings and errors reach stderr (so the
 * agent sees them). FIGKIT_LOG_LEVEL=debug|info|warn|error|silent sets the level
 * for both; FIGKIT_DEBUG=1 keeps the old debug-on-stderr switch. Secrets (tokens,
 * auth headers) must never be passed here.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";
const PRIORITY: Record<LogLevel, number> = { silent: 99, error: 40, warn: 30, info: 20, debug: 10 };
const MAX_LOG_BYTES = 5 * 1024 * 1024;

let errorSink: ((line: string) => void) | undefined;

/** Route warn/error lines somewhere else (the CLI sends them through CliIO.err, tests capture them). */
export function setLogErrorSink(fn: ((line: string) => void) | undefined): void {
  errorSink = fn;
}

export function logFile(): string {
  return process.env.FIGKIT_LOG_FILE || path.join(os.tmpdir(), "figkit", "hub.log");
}

function envLevel(): LogLevel | undefined {
  const raw = process.env.FIGKIT_LOG_LEVEL?.trim().toLowerCase();
  return raw && raw in PRIORITY ? (raw as LogLevel) : undefined;
}

/** What the log file records (default info; FIGKIT_DEBUG or FIGKIT_LOG_LEVEL raises/lowers it). */
export function logLevel(): LogLevel {
  return envLevel() ?? (process.env.FIGKIT_DEBUG ? "debug" : "info");
}

/** What also reaches stderr (default warn; an explicit FIGKIT_LOG_LEVEL or FIGKIT_DEBUG mirrors the file level). */
function stderrLevel(): LogLevel {
  return envLevel() ?? (process.env.FIGKIT_DEBUG ? "debug" : "warn");
}

function writeFileLine(line: string): void {
  const file = logFile();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (statSync(file).size > MAX_LOG_BYTES) {
        try {
          renameSync(file, `${file}.1`);
        } catch {
          // Windows cannot rename over an existing .1; another process may have rotated it already.
          if (existsSync(file)) {
            try {
              rmSync(`${file}.1`, { force: true });
              renameSync(file, `${file}.1`);
            } catch {
              /* another process rotated it first */
            }
          }
        }
      }
    } catch {
      /* no log file yet */
    }
    appendFileSync(file, `${line}\n`);
  } catch {
    /* logging must never break a command */
  }
}

function emit(level: Exclude<LogLevel, "silent">, msg: string, data?: Record<string, unknown>): void {
  const current = logLevel();
  if (PRIORITY[level] < PRIORITY[current]) return;
  let tail = "";
  if (data !== undefined) {
    try {
      tail = ` ${JSON.stringify(data)}`;
    } catch {
      tail = "";
    }
  }
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}${tail}`;
  writeFileLine(line);
  // info/debug stay in the log file unless a level is chosen explicitly; warn/error always reach the user.
  if (PRIORITY[level] < PRIORITY[stderrLevel()]) return;
  const text = `figkit: ${level === "warn" ? "warning: " : level === "error" ? "error: " : ""}${msg}${tail}`;
  if (errorSink) errorSink(text);
  else process.stderr.write(`${text}\n`);
}

export const log = {
  debug: (msg: string, data?: Record<string, unknown>) => emit("debug", msg, data),
  info: (msg: string, data?: Record<string, unknown>) => emit("info", msg, data),
  warn: (msg: string, data?: Record<string, unknown>) => emit("warn", msg, data),
  error: (msg: string, data?: Record<string, unknown>) => emit("error", msg, data),
};

/** An error message for logs, without a stack. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
