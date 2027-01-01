/**
 * Wire protocol shared by the Figma plugin, the hub and peer MCP processes.
 *
 * Everything here is JSON. Binary payloads (PNG, image bytes) travel as base64
 * strings: the plugin and the hub share a machine, so the 33% overhead is
 * irrelevant next to the simplicity of one channel.
 */

import type { RawSnapshot } from "./raw";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 38451;

/** What a connected plugin tells the hub about itself. */
export interface PluginInfo {
  /** Hub-assigned connection id. */
  conn: string;
  fileName: string;
  /** Sent by plugins that can read it (a private plugin with enablePrivatePluginApi; undefined otherwise). */
  fileKey?: string;
  pageId: string;
  pageName: string;
  editorType: string;
  user?: string;
  pluginVersion: string;
  protocol: number;
  selection: SelectionItem[];
  /** ms epoch of the last selection/page change, used to pick the "active" file. */
  activeAt: number;
  /** Figma's window or tab is hidden; Figma does not render exports until it is visible. */
  hidden?: boolean;
  /**
   * The plugin's window draws no frames: Figma's window is covered (PNG exports then stall),
   * or just the plugin window is minimized (they don't). Exports get a short wait.
   */
  frozen?: boolean;
  /** The plugin understands `apply` (plugin 0.4.0+). */
  write?: boolean;
}

export interface SelectionItem {
  id: string;
  name: string;
  type: string;
  w: number;
  h: number;
}

/* ------------------------------------------------------------------ */
/* Request methods (hub → plugin)                                      */
/* ------------------------------------------------------------------ */

export interface SnapshotParams {
  ids: string[];
  /** Levels below each root to serialize. Undefined = unlimited. */
  depth?: number;
  /** Stop serializing after this many nodes (the rest become `childCount` stubs). */
  maxNodes?: number;
  includeHidden?: boolean;
  /** Serialize the main component of every instance found (for definitions + override diffs). */
  components?: boolean;
  /** Keep the inner vectors of icons/illustrations instead of collapsing them. */
  expandVectors?: boolean;
  /** Resolve bound variables under these variable modes (collection and mode names or ids). */
  modes?: { collection: string; mode: string }[];
  /** Also include every component in the file, not only those used in the target (loads all pages). */
  allComponents?: boolean;
}

export interface OutlineParams {
  /** Page id or name; "*" = every page. Default: current page. */
  page?: string;
  /** Levels under each page to list (1 = top-level frames). */
  depth?: number;
}

export interface OutlineNode {
  id: string;
  name: string;
  type: string;
  w: number;
  h: number;
  children?: OutlineNode[];
  childCount?: number;
}

export interface OutlineResult {
  fileName: string;
  currentPageId: string;
  pages: { id: string; name: string; loaded: boolean; nodes?: OutlineNode[] }[];
}

export interface FindParams {
  query?: string;
  /** Match text content of TEXT nodes instead of layer names. */
  text?: boolean;
  types?: string[];
  page?: string;
  within?: string;
  limit?: number;
}

export interface FindMatch {
  id: string;
  name: string;
  type: string;
  w: number;
  h: number;
  page: string;
  path: string[];
  text?: string;
}

export interface ExportParams {
  /** Explicit nodes to render. */
  ids?: string[];
  format: "PNG" | "SVG" | "JPG" | "PDF";
  scale?: number;
  /** Fit the render to this width (overrides scale). */
  width?: number;
  svgOutlineText?: boolean;
  /** Render exactly the layer's bounds (no shadow overflow, no trimming), so pixels map 1:1 to layout. */
  exactBounds?: boolean;
}

export interface ExportedBlob {
  id: string;
  name: string;
  format: string;
  /** base64 for binary formats, raw text for SVG. */
  data: string;
  encoding: "base64" | "utf8";
  w: number;
  h: number;
}

export interface ImageBytesParams {
  hashes: string[];
}

export interface ImageBytes {
  hash: string;
  data: string; // base64
  w?: number;
  h?: number;
}

export interface TokensResult {
  collections: {
    id: string;
    name: string;
    remote: boolean;
    modes: { id: string; name: string }[];
    defaultModeId: string;
    variables: {
      id: string;
      name: string;
      type: string;
      description?: string;
      web?: string;
      scopes?: string[];
      /** modeId → value. Aliases come as { alias: "<variable name>", aliasWeb?: string }. */
      values: Record<string, unknown>;
    }[];
  }[];
  styles: {
    paint: { id: string; name: string; description?: string; paints: unknown[] }[];
    text: { id: string; name: string; description?: string; style: Record<string, unknown> }[];
    effect: { id: string; name: string; description?: string; effects: unknown[] }[];
    grid: { id: string; name: string; description?: string; grids: unknown[] }[];
  };
}

export interface MethodMap {
  ping: { params: Record<string, never>; result: { ok: true } };
  /** Which of these node ids exist in the plugin's file (plugin 0.3.2+). */
  has: { params: { ids: string[] }; result: { ids: string[] } };
  snapshot: { params: SnapshotParams; result: RawSnapshot };
  outline: { params: OutlineParams; result: OutlineResult };
  find: { params: FindParams; result: { matches: FindMatch[]; truncated: boolean } };
  export: { params: ExportParams; result: { blobs: ExportedBlob[]; errors: { id: string; error: string }[] } };
  imageBytes: { params: ImageBytesParams; result: { images: ImageBytes[]; errors: { hash: string; error: string }[] } };
  tokens: { params: Record<string, never>; result: TokensResult };
  css: { params: { ids: string[] }; result: { nodes: { id: string; name: string; type: string; css: Record<string, string> }[] } };
  apply: { params: ApplyParams; result: ApplyResult };
}

/** One declarative write operation; validated by the CLI and again by the plugin. */
export interface ApplyOp {
  op: string;
  ref?: string;
  [key: string]: unknown;
}

export interface ApplyParams {
  ops: ApplyOp[];
  /** Preflight only: resolve and validate, write nothing. */
  dryRun?: boolean;
  /** Keep executing after a failed op (default: stop at the first failure). */
  continueOnError?: boolean;
}

export interface ApplyOpResult {
  index: number;
  op: string;
  ok: boolean;
  id?: string;
  ref?: string;
  hash?: string;
  error?: string;
}

export interface ApplyPreflightError {
  index: number;
  op: string;
  error: string;
}

export interface ApplyResult {
  ok: boolean;
  dryRun: boolean;
  /** Ops that succeeded (not counting skipped/failed ones). */
  applied: number;
  results: ApplyOpResult[];
  warnings: string[];
  /** Preflight failures: when non-empty nothing was written. */
  preflight?: ApplyPreflightError[];
}

export type Method = keyof MethodMap;

/* ------------------------------------------------------------------ */
/* Envelopes                                                           */
/* ------------------------------------------------------------------ */

export interface HelloPlugin {
  t: "hello";
  role: "plugin";
  protocol: number;
  pluginVersion: string;
  fileName: string;
  fileKey?: string;
  pageId: string;
  pageName: string;
  editorType: string;
  user?: string;
  selection: SelectionItem[];
  hidden?: boolean;
  frozen?: boolean;
  /** This plugin accepts `apply` requests (0.4.0+). */
  write?: boolean;
}

export interface HelloPeer {
  t: "hello";
  role: "peer";
  protocol: number;
  /** The peer's Figkit version (absent before 0.2.1). */
  version?: string;
  /** Query-only connection (e.g. checking which files a hub has open): not counted as a peer. */
  probe?: boolean;
}

export interface StateUpdate {
  t: "state";
  pageId: string;
  pageName: string;
  fileName: string;
  fileKey?: string;
  selection: SelectionItem[];
}

/** Plugin UI → hub: the Figma window/tab was hidden or shown, or stopped or resumed drawing. */
export interface VisibilityUpdate {
  t: "visibility";
  hidden: boolean;
  frozen?: boolean;
}

export interface RequestMsg {
  t: "req";
  id: string;
  method: Method;
  params: unknown;
  /** Peer requests: which file to route to (name, key or connection id). */
  target?: string;
  /** Peer → hub: the write token for `apply`; the hub validates it and never forwards it. */
  token?: string;
}

export interface ResponseMsg {
  t: "res";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PluginsMsg {
  t: "plugins";
  plugins: PluginInfo[];
}

export interface WelcomeMsg {
  t: "welcome";
  role: "plugin" | "peer";
  conn: string;
  serverVersion: string;
  /** The hub is a `figkit serve` process that stops when a peer sends "stop" (absent before 0.2.1). */
  canStop?: boolean;
  /** Hub → plugin: how many CLI/MCP peer processes are connected right now. */
  peers?: number;
  /** Hub → plugin: this hub validates the write token and supports `apply` (0.4.0+). */
  write?: boolean;
}

/** Hub → plugin: the number of connected CLI/MCP peer processes changed. */
export interface PeersMsg {
  t: "peers";
  count: number;
}

/** Peer → hub: stop, so that a newer Figkit can start its own hub. */
export interface StopMsg {
  t: "stop";
}

export type AnyMsg =
  | HelloPlugin
  | HelloPeer
  | StateUpdate
  | VisibilityUpdate
  | RequestMsg
  | ResponseMsg
  | PluginsMsg
  | WelcomeMsg
  | PeersMsg
  | StopMsg
  | { t: "list" };
