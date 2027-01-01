/**
 * File comments. Figma's Plugin API has no comments access, so this is the one
 * Figkit feature that uses the Figma REST API (explicitly, with the user's token)
 * instead of the local plugin channel.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheDir } from "../install";
import { log } from "../log";
import { configDir } from "../config";
import { normalizeId } from "./target";

export interface FigmaCommentUser {
  id?: string;
  handle?: string;
  name?: string;
  img_url?: string;
}

export interface FigmaCommentMeta {
  node_id?: string;
  node_offset?: { x: number; y: number };
  x?: number;
  y?: number;
}

export interface FigmaReaction {
  user?: FigmaCommentUser;
  emoji?: string;
  created_at?: string;
}

export interface FigmaComment {
  id: string;
  file_key?: string;
  parent_id?: string;
  user?: FigmaCommentUser;
  created_at: string;
  resolved_at?: string | null;
  message: string;
  order_id?: string | number;
  client_meta?: FigmaCommentMeta;
  reactions?: FigmaReaction[];
}

export interface CommentThread extends FigmaComment {
  replies: CommentThread[];
}

export interface CommentsData {
  fileKey: string;
  comments: FigmaComment[];
  /** Comments grouped into threads (set by `commentsData`; optional for callers of formatComments). */
  threads?: CommentThread[];
}

export interface CommentsOptions {
  /** Only threads whose root comment is unresolved. */
  unresolved?: boolean;
  /** Only threads attached to this node id (12:34 or 12-34). */
  node?: string;
  /** Reuse a cached response younger than this many seconds; 0/undefined disables the cache. */
  cacheTtl?: number;
}

export interface TokenStatus {
  found: boolean;
  source?: "env" | "file";
  name?: string;
  path?: string;
  /** File mode bits when source is "file". */
  mode?: number;
  /** True when the token is an OAuth access token (sent as `Authorization: Bearer`). */
  oauth?: true;
}

const OAUTH_ENV = "FIGMA_OAUTH_TOKEN";
const TOKEN_ENV = ["FIGMA_ACCESS_TOKEN", "FIGMA_API_KEY", "FIGMA_TOKEN", "FIGMA_PERSONAL_ACCESS_TOKEN", OAUTH_ENV] as const;
/** Read in this order under ~/.config (or $XDG_CONFIG_HOME); flat files are kept for older setups. */
const CONFIG_FILES = ["figkit/config.env", "figkit/.env", "figkit.env", "figma-mcp.env"];

/** Where `figkit comments` looks for its token by default (for hints and docs). */
export function figmaConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configDir(env), CONFIG_FILES[0]!);
}

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const end = value.indexOf(value[0]!, 1);
      if (end > 0) value = value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    out[key] = value;
  }
  return out;
}

function readToken(env: NodeJS.ProcessEnv): { token?: string; status: TokenStatus } {
  for (const name of TOKEN_ENV) {
    const value = env[name]?.trim();
    if (value) {
      log.debug("figma token found", { source: "env", name, oauth: name === OAUTH_ENV });
      return { token: value, status: { found: true, source: "env", name, ...(name === OAUTH_ENV ? { oauth: true as const } : {}) } };
    }
  }
  const dir = configDir(env);
  for (const name of CONFIG_FILES) {
    const file = path.join(dir, name);
    try {
      const st = statSync(file);
      const values = parseEnvFile(readFileSync(file, "utf8"));
      for (const key of TOKEN_ENV) {
        const value = values[key]?.trim();
        if (value) {
          log.debug("figma token found", { source: "file", path: file, name: key, oauth: key === OAUTH_ENV });
          return {
            token: value,
            status: { found: true, source: "file", name: key, ...(key === OAUTH_ENV ? { oauth: true as const } : {}), path: file, mode: st.mode & 0o777 },
          };
        }
      }
    } catch {
      continue;
    }
  }
  log.debug("figma token not found", { configDir: dir });
  return { status: { found: false } };
}

/**
 * The REST token from the environment, else from ~/.config/figkit/config.env
 * (also ~/.config/figkit/.env, or the older flat ~/.config/figkit.env /
 * ~/.config/figma-mcp.env). Never printed or logged.
 */
export function figmaToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readToken(env).token;
}

/** Where the token comes from, without returning its value (for `figkit doctor`). */
export function figmaTokenStatus(env: NodeJS.ProcessEnv = process.env): TokenStatus {
  return readToken(env).status;
}

/** The REST token and whether it is an OAuth access token (`Authorization: Bearer`). */
export function figmaAuth(env: NodeJS.ProcessEnv = process.env): { token?: string; oauth: boolean } {
  const { token, status } = readToken(env);
  return { token, oauth: !!status.oauth };
}

function normNode(id: string): string {
  try {
    return normalizeId(id);
  } catch {
    return id.trim().replace(/^#/, "");
  }
}

function rootOf(c: FigmaComment, byId: Map<string, FigmaComment>): FigmaComment {
  let x = c;
  for (let i = 0; i < 20 && x.parent_id && byId.has(x.parent_id); i++) x = byId.get(x.parent_id)!;
  return x;
}

function nodeIdOf(c: FigmaComment): string | undefined {
  const meta = c.client_meta;
  return meta && typeof meta === "object" && "node_id" in meta ? meta.node_id : undefined;
}

/** Keep only the threads matching `unresolved` / `node`; replies travel with their root. */
export function filterComments(comments: FigmaComment[], opts: CommentsOptions): FigmaComment[] {
  if (!opts.unresolved && !opts.node) return comments;
  const byId = new Map(comments.map((c) => [c.id, c]));
  const node = opts.node ? normNode(opts.node) : undefined;
  const keep = (root: FigmaComment): boolean => {
    if (opts.unresolved && root.resolved_at) return false;
    if (node) {
      const id = nodeIdOf(root);
      if (!id || normNode(id) !== node) return false;
    }
    return true;
  };
  return comments.filter((c) => keep(rootOf(c, byId)));
}

export interface FetchOptions {
  /** Retries after a 429 when Retry-After is short (default 2). */
  retries?: number;
  /** Longest Retry-After worth waiting for automatically (default 30 s). */
  maxRetryWaitMs?: number;
  /** Send `Authorization: Bearer` (an OAuth access token) instead of `X-Figma-Token`. */
  oauth?: boolean;
  /** Abort a request after this many ms (default 30 s). */
  timeoutMs?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Never echo a token back in an error message, even if a proxy mirrors it into the response body. */
function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

function rateLimitMessage(headers: Headers): string {
  const after = headers.get("retry-after");
  const tier = headers.get("x-figma-plan-tier")?.trim();
  const limitType = headers.get("x-figma-rate-limit-type")?.trim();
  const upgrade = headers.get("x-figma-upgrade-link")?.trim();
  const notes: string[] = [];
  if (limitType?.toLowerCase() === "low") notes.push("your seat type (Viewer or Collaborator) has the lower API rate limit");
  if (tier) notes.push(`plan tier: ${tier}`);
  if (upgrade) notes.push(`upgrade: ${upgrade}`);
  return (
    `Figma REST API rate limit hit (HTTP 429)${after ? `; retry after ${after}` : ""}. ` +
    "Comments are a Tier 2 REST endpoint (about 5 requests/min for View/Collab seats, 25–100/min for Dev/Full); " +
    "this is a per-minute limit, separate from the Tier 1 monthly file-read quota." +
    (notes.length ? ` (${notes.join("; ")})` : "")
  );
}

export async function fetchComments(
  fileKey: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  opts: FetchOptions = {},
): Promise<FigmaComment[]> {
  const url = `https://api.figma.com/v1/files/${encodeURIComponent(fileKey)}/comments`;
  const retries = opts.retries ?? 2;
  const maxWait = opts.maxRetryWaitMs ?? 30_000;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  const headers: Record<string, string> = opts.oauth
    ? { Authorization: `Bearer ${token}`, Accept: "application/json" }
    : { "X-Figma-Token": token, Accept: "application/json" };
  for (let attempt = 0; ; attempt++) {
    log.info("figma rest request", { fileKey, attempt: attempt + 1, oauth: opts.oauth === true });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const timedOut = () => (ctrl.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : undefined);
    try {
      let res: Response;
      try {
        res = await fetchImpl(url, { headers, signal: ctrl.signal });
      } catch (e) {
        const why = timedOut() ?? redact((e as Error).message, token);
        log.warn("figma rest unreachable", { fileKey, error: why });
        throw new Error(
          `Could not reach the Figma REST API: ${why}. ` +
            "If your network requires a proxy, run on Node 24+ with NODE_USE_ENV_PROXY=1 (Figkit has no proxy option of its own).",
        );
      }
      log.info("figma rest response", { fileKey, status: res.status, attempt: attempt + 1 });
      if (res.ok) {
        let body: { comments?: FigmaComment[] };
        try {
          body = (await res.json()) as { comments?: FigmaComment[] };
        } catch (e) {
          const why = timedOut() ?? redact((e as Error).message, token);
          log.warn("figma rest body failed", { fileKey, error: why });
          throw new Error(`Could not read the Figma REST API response: ${why}`);
        }
        return Array.isArray(body.comments) ? body.comments : [];
      }
      if (res.status === 429) {
        const after = res.headers.get("retry-after");
        const secs = after !== null && /^\d+(\.\d+)?$/.test(after.trim()) ? Number(after) : undefined;
        log.warn("figma rest rate limited", { fileKey, retryAfter: after, attempt: attempt + 1, retries });
        if (attempt < retries && secs !== undefined && secs * 1000 <= maxWait) {
          log.info("figma rest retry", { fileKey, waitMs: secs * 1000, attempt: attempt + 1 });
          clearTimeout(timer);
          await sleep(Math.max(0, secs * 1000));
          continue;
        }
        throw new Error(rateLimitMessage(res.headers));
      }
      let raw = "";
      try {
        raw = await res.text();
      } catch {
        const why = timedOut();
        if (why) {
          log.warn("figma rest body failed", { fileKey, error: why });
          throw new Error(`Could not read the Figma REST API response: ${why}`);
        }
        /* body unreadable: keep the status-only error */
      }
      const detail = redact(raw.replace(/\s+/g, " ").trim(), token).slice(0, 200);
      log.warn("figma rest error", { fileKey, status: res.status, detail });
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `Figma REST API rejected the token (HTTP ${res.status}). Check FIGMA_ACCESS_TOKEN (or FIGMA_API_KEY / FIGMA_OAUTH_TOKEN): it needs access to file ${fileKey}.` +
            (res.status === 401 ? " OAuth tokens expire; get a fresh one if you use FIGMA_OAUTH_TOKEN." : "") +
            (detail ? ` ${detail}` : ""),
        );
      }
      if (res.status === 404) throw new Error(`Figma file ${fileKey} was not found, or the token cannot access it (HTTP 404).`);
      throw new Error(`Figma REST API error (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

interface CommentsCacheEntry {
  fileKey: string;
  fetchedAt: number;
  comments: FigmaComment[];
}

/** Where `--cache-ttl` keeps a file's last fetched comments (for tests and diagnostics); isolated per token. */
export function commentsCachePath(fileKey: string, token = ""): string {
  const key = createHash("sha1").update(`${fileKey}\0${token}`).digest("hex").slice(0, 24);
  return path.join(cacheDir(), "comments", `${key}.json`);
}

/** Before per-token isolation the cache was keyed by fileKey alone; drop those entries when used. */
function removeLegacyCommentsCache(fileKey: string): void {
  try {
    const legacy = path.join(cacheDir(), "comments", `${createHash("sha1").update(fileKey).digest("hex").slice(0, 24)}.json`);
    rmSync(legacy, { force: true });
  } catch {
    /* optional cleanup */
  }
}

function readCommentsCache(fileKey: string, ttlSeconds: number, token: string): FigmaComment[] | undefined {
  if (!(ttlSeconds > 0)) return undefined;
  removeLegacyCommentsCache(fileKey);
  try {
    const entry = JSON.parse(readFileSync(commentsCachePath(fileKey, token), "utf8")) as CommentsCacheEntry;
    if (!entry || entry.fileKey !== fileKey || !Array.isArray(entry.comments)) return undefined;
    if (Date.now() - entry.fetchedAt > ttlSeconds * 1000) return undefined;
    return entry.comments;
  } catch {
    return undefined;
  }
}

function writeCommentsCache(fileKey: string, comments: FigmaComment[], token: string): void {
  try {
    removeLegacyCommentsCache(fileKey);
    const file = commentsCachePath(fileKey, token);
    mkdirSync(path.dirname(file), { recursive: true });
    const entry: CommentsCacheEntry = { fileKey, fetchedAt: Date.now(), comments };
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    /* cache is optional */
  }
}

/** Fetch comments, using a fresh cache when `cacheTtl` > 0. */
export async function loadComments(
  fileKey: string,
  token: string,
  opts: { cacheTtl?: number; fetchImpl?: typeof fetch; fetchOptions?: FetchOptions; oauth?: boolean } = {},
): Promise<FigmaComment[]> {
  const ttl = opts.cacheTtl ?? 0;
  const cached = readCommentsCache(fileKey, ttl, token);
  if (cached) {
    log.debug("comments cache hit", { fileKey, ttl, count: cached.length });
    return cached;
  }
  const comments = await fetchComments(fileKey, token, opts.fetchImpl ?? fetch, { oauth: opts.oauth, ...opts.fetchOptions });
  if (ttl > 0) {
    writeCommentsCache(fileKey, comments, token);
    log.debug("comments cache written", { fileKey, ttl, count: comments.length });
  }
  return comments;
}

/** Group flat comments into threads (nested replies, sorted by created_at). */
export function buildThreads(comments: FigmaComment[]): CommentThread[] {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const replies = new Map<string, FigmaComment[]>();
  const roots: FigmaComment[] = [];
  for (const c of comments) {
    if (c.parent_id && byId.has(c.parent_id)) {
      const list = replies.get(c.parent_id) ?? [];
      list.push(c);
      replies.set(c.parent_id, list);
    } else roots.push(c);
  }
  const byTime = (a: FigmaComment, b: FigmaComment) => a.created_at.localeCompare(b.created_at);
  const build = (c: FigmaComment): CommentThread => ({
    ...c,
    replies: (replies.get(c.id) ?? []).sort(byTime).map(build),
  });
  return roots.sort(byTime).map(build);
}

function commentLocation(c: FigmaComment): string {
  const meta = c.client_meta;
  if (!meta || typeof meta !== "object") return "";
  if ("node_id" in meta && meta.node_id) {
    const off = meta.node_offset ? ` @ ${Math.round(meta.node_offset.x)},${Math.round(meta.node_offset.y)}` : "";
    return ` · node ${meta.node_id}${off}`;
  }
  if ("x" in meta && "y" in meta && typeof meta.x === "number" && typeof meta.y === "number") {
    return ` · canvas ${Math.round(meta.x)},${Math.round(meta.y)}`;
  }
  return "";
}

function reactionText(c: FigmaComment): string {
  if (!c.reactions?.length) return "";
  const counts = new Map<string, number>();
  for (const r of c.reactions) {
    const emoji = r.emoji ?? "?";
    counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
  }
  return ` [reactions: ${[...counts].map(([e, n]) => (n > 1 ? `${e} ×${n}` : e)).join(" ")}]`;
}

export function formatComments(data: CommentsData): string {
  const { fileKey, comments } = data;
  if (!comments.length) return `No comments on file ${fileKey}.`;
  const threads = data.threads ?? buildThreads(comments);
  const unresolvedThreads = threads.filter((r) => !r.resolved_at).length;
  const lines = [
    `File ${fileKey} — ${comments.length} comment${comments.length === 1 ? "" : "s"}, ${unresolvedThreads} unresolved thread${unresolvedThreads === 1 ? "" : "s"}`,
  ];
  const render = (c: CommentThread, depth: number): void => {
    const indent = "  ".repeat(depth);
    const author = c.user?.handle || c.user?.name || "unknown";
    const resolved = c.resolved_at ? " [resolved]" : "";
    lines.push(`${indent}#${c.id} ${author} ${c.created_at}${resolved}${commentLocation(c)}${reactionText(c)}`);
    for (const line of c.message.split(/\r?\n/)) lines.push(`${indent}  ${line}`);
    for (const r of c.replies) render(r, depth + 1);
  };
  for (const r of threads) render(r, 0);
  return lines.join("\n");
}
