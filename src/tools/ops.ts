/**
 * Every Figkit operation, shared by the CLI and the MCP server. Each returns
 * text for the agent (plus PNG images for the visual ones); the front ends
 * only parse arguments and deliver the result.
 */

import path from "node:path";
import type { Bridge } from "../bridge/hub";
import { readWriteToken, writeTokenFile } from "../bridge/hub";
import { log, errorMessage } from "../log";
import { diffSnapshots, type DiffData } from "../model/diff";
import { renderSnapshot, type RenderResult } from "../model/render";
import type { ApplyOp, ApplyResult, FindMatch, OutlineResult, PluginInfo } from "../shared/protocol";
import { readBaseline, writeBaseline } from "./baseline";
import { renderUrl, safeUrl } from "./browser";
import { buildThreads, figmaAuth, figmaConfigFile, filterComments, formatComments, loadComments, type CommentsData } from "./comments";
import { formatCss, formatDiff, formatMatches, formatOutline, formatStatus, formatTokens } from "./format";
import { compare, exportAssets, fontFamilies, renderRoots, screenshot, writeAssets, type AssetsData, type AssetsFile, type Visual } from "./media";
import { projectHints, scanProject, withScanNote } from "./project";
import { parseTarget, type Target } from "./target";

export type ComponentsMode = "auto" | "inline" | "names";

export interface DesignOptions {
  target?: string;
  budget?: number;
  components?: ComponentsMode;
  depth?: number;
  includeHidden?: boolean;
  expandVectors?: boolean;
  /** Also write the icons and images to this folder; each layer then names its file in `src:`. */
  assetsDir?: string;
  /** With assetsDir: monochrome SVG icons use currentColor. */
  currentColor?: boolean;
  /** The codebase to point the design at (its colour and font variables, icons, components); false: none. */
  project?: string | false;
  /** Also render the target from the same snapshot (one snapshot, not two). */
  screenshot?: boolean;
  /** Which command names the "not shown" hints use: MCP tool names (default) or figkit CLI commands. */
  hints?: "mcp" | "cli";
  /** Resolve bound variables under these variable modes (collection/mode names). */
  modes?: { collection: string; mode: string }[];
  /** Also save this snapshot as a baseline for `figkit diff`. */
  save?: string;
  /** Include every component in the file (for diffing components not used in the target). */
  allComponents?: boolean;
  file?: string;
}

export interface DesignResult {
  text: string;
  stats: RenderResult["stats"];
  /** Present when `screenshot: true`; the CLI writes its images to files, MCP returns them inline. */
  screenshot?: Visual;
  assets?: {
    dir: string;
    files: AssetsFile[];
    failures: string[];
    byNode: Record<string, string>;
    byImage: Record<string, string>;
    byPattern: Record<string, string>;
    byNodeImage: Record<string, string>;
    reused: string[];
  };
  /** Where the baseline was saved (with `save`). */
  saved?: string;
}

export interface DiffOptions {
  target?: string;
  /** Baseline file saved by `figkit design --save FILE`. */
  base: string;
  /** Compare every component in the file (the baseline must have been saved with allComponents). */
  allComponents?: boolean;
  /** Refresh the baseline with the current snapshot after diffing. */
  update?: boolean;
  file?: string;
}

export interface AssetsOptions {
  target?: string;
  dir?: string;
  as?: "auto" | "svg" | "png";
  scale?: number;
  currentColor?: boolean;
  skipImages?: boolean;
  prefix?: string;
  /** Codebase folder to scan for icons it already has; false turns the scan off. */
  project?: string | false;
  file?: string;
}

export interface CommentsOptions {
  target?: string;
  file?: string;
  /** `file` is the REST file key (CLI's no-hub path), not a connected file's name or conn. */
  fileIsKey?: boolean;
  unresolved?: boolean;
  node?: string;
  /** Reuse cached comments younger than this many seconds; 0/undefined = no cache. */
  cacheTtl?: number;
}

export interface CompareOptions {
  target?: string;
  /** PNG of the implementation (path or bytes)… */
  image?: string | Buffer;
  /** …or a page to render at the design's width. */
  url?: string;
  selector?: string;
  waitFor?: string;
  threshold?: number;
  saveDiff?: string;
  file?: string;
}

export interface ApplyOptions {
  ops: ApplyOp[];
  dryRun?: boolean;
  continueOnError?: boolean;
  file?: string;
}

export class Figkit {
  /** How long to wait for the plugin to (re)connect before failing. */
  pluginWaitMs = 4_000;

  constructor(readonly bridge: Bridge) {}

  /** Join the bridge and give the plugin a moment to connect. */
  async connect(waitMs = this.pluginWaitMs): Promise<void> {
    await this.bridge.start();
    if (!this.bridge.list().length) {
      log.debug("waiting for Figma plugin", { waitMs });
      await this.bridge.waitForPlugin(waitMs);
    }
    log.debug("connected", { role: this.bridge.mode, plugins: this.bridge.list().length });
  }

  /** A target (URL, ids, or nothing = selection) → node ids and the file to ask. */
  async resolve(target: string | undefined, file: string | undefined): Promise<{ ids: string[]; file?: string }> {
    const t = parseTarget(target);
    log.debug("resolve start", { target, file, ids: t.ids, fileKey: t.fileKey });
    await this.connect();
    const list = this.bridge.list();
    const fileRef = file ?? (t.fileKey && list.length ? await this.fileOf(t, list) : undefined);
    if (t.ids.length) {
      log.debug("resolve done", { ids: t.ids, file: fileRef, plugins: list.length });
      return { ids: t.ids, file: fileRef };
    }
    const plugin = this.bridge.pick(fileRef);
    if (!plugin.selection.length) {
      throw new Error(
        `Nothing is selected in "${plugin.fileName}" (page "${plugin.pageName}"). Select a frame in Figma, pass a Figma link or node id, or list the page with outline.`,
      );
    }
    const ids = plugin.selection.map((s) => s.id);
    log.debug("resolve done", { ids, file: plugin.conn, plugins: list.length });
    return { ids, file: plugin.conn };
  }

  /**
   * The open file a link points into. Plugins that can read their file key (private plugins) report it;
   * the rest are narrowed by the file name in the link, then by which of them has the nodes.
   */
  private async fileOf(t: Target, list: PluginInfo[]): Promise<string> {
    const byKey = list.find((p) => p.fileKey === t.fileKey);
    if (byKey) return byKey.conn;
    let candidates = list.filter((p) => !p.fileKey);
    if (!candidates.length) {
      throw new Error(`The URL points at file ${t.fileKey}, which is not open with the Figkit plugin. Open that file in Figma and run the plugin there.`);
    }
    if (candidates.length > 1 && t.fileName) {
      const named = candidates.filter((p) => slug(p.fileName) === slug(t.fileName!));
      if (named.length) candidates = named;
    }
    if (candidates.length > 1 && t.ids.length) {
      const has = await Promise.all(candidates.map((p) => this.hasNodes(p.conn, t.ids)));
      const holding = candidates.filter((_, i) => has[i]);
      if (holding.length) candidates = holding;
    }
    return candidates[0]!.conn;
  }

  private hasNodes(conn: string, ids: string[]): Promise<boolean> {
    return this.bridge.request("has", { ids }, conn, { timeoutMs: 3_000 }).then(
      (r) => r.ids.length === ids.length,
      () => false, // a plugin before 0.3.2 has no "has"
    );
  }

  async statusInfo(): Promise<{ role: string; port: number; plugins: PluginInfo[] }> {
    await this.connect(1_500);
    const info = { role: this.bridge.mode, port: this.bridge.port, plugins: this.bridge.list() };
    log.debug("status", { role: info.role, port: info.port, plugins: info.plugins.length });
    return info;
  }

  async status(): Promise<string> {
    const s = await this.statusInfo();
    return formatStatus(s.plugins, s.role, s.port);
  }

  async outlineData(o: { page?: string; depth?: number; file?: string }): Promise<OutlineResult> {
    log.info("outline", { page: o.page, depth: o.depth, file: o.file });
    await this.connect();
    const res = await this.bridge.request("outline", { page: o.page, depth: o.depth }, o.file);
    log.debug("outline done", { pages: res.pages.length, file: res.fileName });
    return res;
  }

  async outline(o: { page?: string; depth?: number; file?: string }): Promise<string> {
    return formatOutline(await this.outlineData(o));
  }

  async findData(o: {
    query: string;
    text?: boolean;
    types?: string[];
    page?: string;
    within?: string;
    limit?: number;
    file?: string;
  }): Promise<{ matches: FindMatch[]; truncated: boolean }> {
    log.info("find", { query: o.query, text: o.text === true, types: o.types, page: o.page, within: o.within, limit: o.limit, file: o.file });
    await this.connect();
    const within = o.within ? parseTarget(o.within).ids[0] : undefined;
    const res = await this.bridge.request("find", { query: o.query, text: o.text, types: o.types, page: o.page, within, limit: o.limit }, o.file);
    log.debug("find done", { matches: res.matches.length, truncated: res.truncated });
    return res;
  }

  async find(o: {
    query: string;
    text?: boolean;
    types?: string[];
    page?: string;
    within?: string;
    limit?: number;
    file?: string;
  }): Promise<string> {
    return formatMatches(await this.findData(o));
  }

  async designResult(o: DesignOptions): Promise<DesignResult> {
    const started = Date.now();
    const r = await this.resolve(o.target, o.file);
    log.info("design start", {
      ids: r.ids,
      file: r.file,
      budget: o.budget ?? 8000,
      components: o.components ?? "auto",
      depth: o.depth,
      assetsDir: o.assetsDir,
      project: o.project === false ? false : (o.project ?? process.cwd()),
      screenshot: o.screenshot === true,
      modes: o.modes,
      save: o.save,
    });
    const scan =
      o.project === false
        ? undefined
        : scanProject(o.project ?? process.cwd(), o.assetsDir ? [o.assetsDir] : []).catch((e) => {
            log.warn("project scan failed", { root: o.project ?? process.cwd(), error: errorMessage(e) });
            return undefined;
          });
    const snap = await this.bridge.request(
      "snapshot",
      {
        ids: r.ids,
        depth: o.depth,
        includeHidden: o.includeHidden,
        expandVectors: o.expandVectors,
        components: o.components !== "names" || !!o.save,
        maxNodes: 30000,
        ...(o.modes?.length ? { modes: o.modes } : {}),
        ...(o.allComponents ? { allComponents: true } : {}),
      },
      r.file,
    );
    if (!snap.roots.length) throw new Error(`Nothing found for ${r.ids.join(", ")}${snap.missing.length ? " (not in this file, or deleted)" : ""}`);
    if (o.modes?.length && !snap.modes?.length) throw modesUnsupportedError();
    log.info("snapshot", {
      roots: snap.roots.length,
      nodes: snap.stats.nodes,
      truncated: snap.stats.truncated,
      ms: snap.stats.ms,
      components: Object.keys(snap.components).length,
      variables: Object.keys(snap.variables).length,
      styles: Object.keys(snap.styles).length,
      missing: snap.missing.length,
      modes: snap.modes,
    });
    const saved = o.save
      ? await writeBaseline(o.save, snap, {
          depth: o.depth,
          includeHidden: o.includeHidden,
          expandVectors: o.expandVectors,
          modes: o.modes,
          allComponents: o.allComponents,
        })
      : undefined;
    const index = await scan;
    if (index) {
      log.info("project index", {
        root: o.project ?? process.cwd(),
        cached: index.cached === true,
        incomplete: index.incomplete,
        colors: index.colors.size,
        fonts: index.fonts.size,
        icons: index.icons.size,
        components: index.components.size,
        codeConnect: index.codeConnect.size,
        textStyles: index.textStyles.length,
        tailwind: !!index.tailwind,
        iconLibs: index.iconLibs?.map((l) => l.name),
      });
    } else if (o.project !== false) {
      log.debug("project index empty or unavailable", { root: o.project ?? process.cwd() });
    }
    const warnings: string[] = [];
    if (o.modes?.length && (o.screenshot || o.assetsDir)) {
      warnings.push("--mode changes the printed values only: screenshots and exported assets still use Figma's current variable modes");
    }
    const opts = { budget: o.budget ?? 8000, components: o.components ?? "auto", project: index && projectHints(index), hints: o.hints, warnings };
    let rendered: RenderResult;
    let written: Awaited<ReturnType<typeof writeAssets>> | undefined;
    if (!o.assetsDir) {
      rendered = renderSnapshot(snap, opts);
    } else {
      // Render once without files to learn which component definitions the budget actually prints;
      // exporting every definition would write graphics for definitions cut from the output.
      const plan = renderSnapshot(snap, opts);
      let defs = plan.defIds;
      rendered = plan;
      for (;;) {
        written = await writeAssets(this.bridge, snap, r.file, {
          dir: o.assetsDir,
          currentColor: o.currentColor,
          defs,
          project: index,
        });
        rendered = renderSnapshot(snap, { ...opts, files: { ...written, dir: o.assetsDir } });
        // File paths replace hashes in the text, which shifts the budget cut; export any definition
        // the final text prints that wasn't exported yet. `defs` only grows, so this terminates.
        const missing = rendered.defIds.filter((id) => !defs.includes(id));
        if (!missing.length) break;
        defs = [...defs, ...missing];
      }
    }
    const shot = o.screenshot ? await renderRoots(this.bridge, snap.roots, r.file, {}) : undefined;
    let text = withScanNote(
      written?.failures.length ? `${rendered.text}\n\n## asset export failures\n${written.failures.join("\n")}` : rendered.text,
      index,
    );
    if (saved) text += `\n\n## baseline\nsaved: ${saved}`;
    log.info("design done", {
      ...rendered.stats,
      ms: Date.now() - started,
      assets: written ? { files: written.files.length, failures: written.failures.length } : undefined,
      screenshot: shot ? { images: shot.images.length } : undefined,
      saved,
    });
    const result: DesignResult = { text, stats: rendered.stats };
    if (saved) result.saved = saved;
    if (shot) result.screenshot = shot;
    if (written) {
      result.assets = {
        dir: o.assetsDir!,
        files: written.files,
        failures: written.failures,
        byNode: Object.fromEntries(written.byNode),
        byImage: Object.fromEntries(written.byImage),
        byPattern: Object.fromEntries(written.byPattern),
        byNodeImage: Object.fromEntries(written.byNodeImage),
        reused: [...written.reused],
      };
    }
    return result;
  }

  async design(o: DesignOptions): Promise<string> {
    return (await this.designResult(o)).text;
  }

  async screenshot(o: { target?: string; scale?: number; saveTo?: string; file?: string }): Promise<Visual> {
    log.info("screenshot start", { target: o.target, file: o.file, scale: o.scale, saveTo: o.saveTo });
    const r = await this.resolve(o.target, o.file);
    return screenshot(this.bridge, r.ids, r.file, { scale: o.scale, saveTo: o.saveTo });
  }

  async assetsResult(o: AssetsOptions): Promise<{ text: string; data: AssetsData }> {
    const started = Date.now();
    const r = await this.resolve(o.target, o.file);
    const dir = o.dir ?? "figma-assets";
    const auto = o.as === "auto" || !o.as;
    log.info("assets start", { ids: r.ids, file: r.file, dir, as: o.as ?? "auto", scale: o.scale, skipImages: o.skipImages === true, prefix: o.prefix, project: o.project === false ? false : (o.project ?? process.cwd()) });
    const project =
      auto && o.project !== false
        ? await scanProject(o.project ?? process.cwd(), [dir]).catch((e) => {
            log.warn("project scan failed", { root: o.project ?? process.cwd(), error: errorMessage(e) });
            return undefined;
          })
        : undefined;
    const res = await exportAssets(this.bridge, r.ids, r.file, {
      dir,
      as: o.as ?? "auto",
      scale: o.scale,
      currentColor: o.currentColor,
      skipImages: o.skipImages,
      prefix: o.prefix,
      project,
    });
    log.info("assets done", { dir, files: res.data.files.length, failures: res.data.failures.length, reused: res.data.reused?.length ?? 0, ms: Date.now() - started });
    return { text: withScanNote(res.text, project), data: res.data };
  }

  async assets(o: AssetsOptions): Promise<string> {
    return (await this.assetsResult(o)).text;
  }

  async tokens(o: { format?: "list" | "css" | "json"; filter?: string; file?: string }): Promise<string> {
    const started = Date.now();
    log.info("tokens", { file: o.file, format: o.format ?? "list", filter: o.filter });
    await this.connect();
    const res = await this.bridge.request("tokens", {}, o.file);
    const out = formatTokens(res, o.format ?? "list", o.filter);
    log.info("tokens done", { collections: res.collections.length, styles: Object.values(res.styles).reduce((a, l) => a + l.length, 0), chars: out.length, ms: Date.now() - started });
    return out;
  }

  async cssData(o: { target?: string; file?: string }): Promise<{ nodes: { id: string; name: string; type: string; css: Record<string, string> }[] }> {
    const r = await this.resolve(o.target, o.file);
    log.info("css", { ids: r.ids.slice(0, 20), file: r.file });
    return this.bridge.request("css", { ids: r.ids.slice(0, 20) }, r.file);
  }

  async css(o: { target?: string; file?: string }): Promise<string> {
    return formatCss(await this.cssData(o));
  }

  /** Declarative writes: send the op list to the plugin with the hub's write token. */
  async applyData(o: ApplyOptions): Promise<ApplyResult> {
    const started = Date.now();
    log.info("apply start", { file: o.file, ops: o.ops.length, dryRun: o.dryRun === true, continueOnError: o.continueOnError === true });
    await this.connect();
    if (!this.bridge.hubWrite) {
      throw new Error(
        `The running Figkit hub (${this.bridge.hubVersion ?? "unknown version"}) does not support writing. Restart the hub (close any running figkit serve or MCP server) and retry.`,
      );
    }
    const token = readWriteToken(this.bridge.port);
    if (!token) {
      throw new Error(`No Figkit write token found at ${writeTokenFile(this.bridge.port)}. Restart the hub and retry.`);
    }
    const res = await this.bridge.request(
      "apply",
      { ops: o.ops, dryRun: o.dryRun === true, continueOnError: o.continueOnError === true },
      o.file,
      { token },
    );
    log.info("apply done", {
      ok: res.ok,
      dryRun: res.dryRun,
      applied: res.applied,
      results: res.results.length,
      preflight: res.preflight?.length ?? 0,
      warnings: res.warnings.length,
      ms: Date.now() - started,
    });
    for (const r of res.results) {
      if (r.ok) log.debug("apply op", { index: r.index, op: r.op, ok: r.ok, id: r.id, ref: r.ref, hash: r.hash });
      else log.warn("apply op failed", { index: r.index, op: r.op, error: r.error });
    }
    for (const e of res.preflight ?? []) log.warn("apply preflight failed", { index: e.index, op: e.op, error: e.error });
    if (!res.ok) {
      log.warn("apply failed", {
        applied: res.applied,
        results: res.results.length,
        preflight: res.preflight?.length ?? 0,
        firstError: res.preflight?.[0]?.error ?? res.results.find((r) => !r.ok)?.error,
      });
    }
    for (const w of res.warnings) log.warn("apply warning", { warning: w });
    return res;
  }

  /**
   * File comments. Figma's Plugin API has no comments access, so this is the one
   * operation that calls the Figma REST API with FIGMA_ACCESS_TOKEN (or FIGMA_OAUTH_TOKEN).
   */
  async commentsData(o: CommentsOptions): Promise<CommentsData> {
    log.info("comments start", { target: o.target, file: o.file, unresolved: o.unresolved === true, node: o.node, cacheTtl: o.cacheTtl ?? 0 });
    const { token, oauth } = figmaAuth();
    if (!token) {
      throw new Error(
        "figkit comments needs a Figma REST token: set FIGMA_ACCESS_TOKEN (or FIGMA_API_KEY / FIGMA_OAUTH_TOKEN), or put FIGMA_ACCESS_TOKEN=... " +
          `in ${figmaConfigFile()} (or ~/.config/figkit.env / ~/.config/figma-mcp.env). Unlike the rest of Figkit, comments use the Figma REST API ` +
          "(not the local plugin). The comments endpoint is Tier 2 (per-minute rate limit, separate from the Tier 1 monthly file-read quota).",
      );
    }
    const t = parseTarget(o.target);
    let fileKey = t.fileKey;
    const file = o.file;
    const looksKey = !!file && /^[A-Za-z0-9]{10,}$/.test(file) && !file.includes(" ");
    let fileKeyFromArg = false;
    // The CLI's no-hub path passes a key-shaped `--file` as the REST key (see cli.ts).
    if (!fileKey && file && o.fileIsKey) {
      fileKey = file;
      fileKeyFromArg = true;
    }
    if (!fileKey) {
      await this.connect(1_500);
      const list = this.bridge.list();
      const lower = file?.toLowerCase();
      const byRef = lower
        ? list.find((p) => p.conn === file || p.fileKey === file || p.fileName.toLowerCase() === lower) ??
          list.find((p) => p.fileName.toLowerCase().includes(lower))
        : undefined;
      if (byRef) fileKey = byRef.fileKey;
      else if (file && looksKey) {
        fileKey = file;
        fileKeyFromArg = true;
      } else if (!file && list.length) {
        try {
          fileKey = this.bridge.pick(undefined).fileKey;
        } catch {
          /* no plugin */
        }
      }
    }
    if (!fileKey) {
      throw new Error(
        "comments needs the file key: pass a Figma URL (with the file key) or --file KEY|NAME. " +
          "The connected Figkit plugin did not report its file key (a private plugin manifest with enablePrivatePluginApi does).",
      );
    }
    let all: Awaited<ReturnType<typeof loadComments>>;
    try {
      all = await loadComments(fileKey, token, { cacheTtl: o.cacheTtl, oauth });
    } catch (e) {
      const msg = errorMessage(e);
      if (fileKeyFromArg && /HTTP 404/.test(msg)) {
        throw new Error(
          `${msg} "${file}" was passed with --file: if it is the name of a Figma file, open it in Figma with the Figkit plugin running (so a hub is available) and pass the file name or its URL; otherwise pass the real file key.`,
        );
      }
      throw e;
    }
    const comments = filterComments(all, { unresolved: o.unresolved, node: o.node });
    log.info("comments done", { fileKey, total: all.length, kept: comments.length, unresolved: comments.filter((c) => !c.resolved_at).length });
    return { fileKey, comments, threads: buildThreads(comments) };
  }

  async comments(o: CommentsOptions): Promise<string> {
    return formatComments(await this.commentsData(o));
  }

  /** What changed in the design since a saved baseline, by layer id. */
  async diffData(o: DiffOptions): Promise<DiffData> {
    const started = Date.now();
    const baseline = await readBaseline(o.base);
    const modes = baseline.params.modes;
    const baselineAllComponents = baseline.params.allComponents === true;
    // Only load all pages when the baseline itself was saved with --all-components; otherwise there is
    // nothing in the baseline to compare the extra components against.
    const loadAllComponents = baselineAllComponents;
    log.info("diff start", {
      target: o.target,
      base: o.base,
      file: o.file,
      allComponents: loadAllComponents,
      requestedAllComponents: o.allComponents === true || undefined,
      baselineAllComponents,
      update: o.update === true,
      modes,
    });
    let r: { ids: string[]; file?: string };
    try {
      r = await this.resolve(o.target, o.file);
    } catch (e) {
      const fallback = (baseline.target ?? []).filter(Boolean);
      if (o.target || !fallback.length || !/Nothing is selected/.test(errorMessage(e))) throw e;
      log.info("diff using baseline target", { ids: fallback });
      r = await this.resolve(fallback.join(","), o.file);
    }
    const snap = await this.bridge.request(
      "snapshot",
      {
        ids: r.ids,
        depth: baseline.params.depth,
        includeHidden: baseline.params.includeHidden,
        expandVectors: baseline.params.expandVectors,
        components: true,
        maxNodes: 30000,
        ...(modes?.length ? { modes } : {}),
        ...(loadAllComponents ? { allComponents: true } : {}),
      },
      r.file,
    );
    if (!snap.roots.length) throw new Error(`Nothing found for ${r.ids.join(", ")}${snap.missing.length ? " (not in this file, or deleted)" : ""}`);
    if (modes?.length && !snap.modes?.length) throw modesUnsupportedError();
    const result = diffSnapshots(baseline.snapshot, snap, {
      allComponents: o.allComponents === true || baselineAllComponents,
      baselineAllComponents,
    });
    const first = snap.roots[0]!;
    const crumbs = [snap.fileName, snap.pageName, ...(snap.ancestry[first.id] ?? [])].filter(Boolean).join(" › ");
    const data: DiffData = {
      ...result,
      title: `${crumbs} #${snap.roots.map((x) => x.id).join(" ")}`,
      baseline: { file: path.resolve(o.base), savedAt: baseline.savedAt },
    };
    if (o.update) {
      data.updated = await writeBaseline(o.base, snap, baseline.params);
      log.info("baseline updated", { file: data.updated });
    }
    log.info("diff done", {
      changed: result.changed.length,
      added: result.added.length,
      removed: result.removed.length,
      oldLayers: result.layers.old,
      newLayers: result.layers.new,
      ms: Date.now() - started,
    });
    return data;
  }

  async diff(o: DiffOptions): Promise<string> {
    return formatDiff(await this.diffData(o));
  }

  async compare(o: CompareOptions): Promise<Visual> {
    if (!o.image === !o.url) throw new Error("Pass either an image (screenshot of your implementation) or a url to render.");
    const started = Date.now();
    log.info("compare start", { target: o.target, file: o.file, url: o.url ? safeUrl(o.url) : undefined, selector: o.selector, image: typeof o.image === "string" ? o.image : undefined, threshold: o.threshold });
    const r = await this.resolve(o.target, o.file);
    const id = r.ids[0]!;
    const snap = await this.bridge.request("snapshot", { ids: [id], components: false, maxNodes: 8000 }, r.file);
    const root = snap.roots[0];
    if (!root || root.stub) throw new Error(`Node ${id} not found or hidden`);
    let image = o.image;
    let note: string | undefined;
    if (o.url) {
      const fonts = fontFamilies(root);
      const page = await renderUrl({ url: o.url, width: root.w, selector: o.selector, waitFor: o.waitFor, fonts });
      image = page.png;
      if (page.missingFonts.length) {
        note =
          `fonts not available to the page: ${page.missingFonts.map((f) => `"${f}"`).join(", ")}. ` +
          "The browser uses fallbacks, so text and the hug boxes around it differ in width. Load the fonts (@font-face or local install) for an exact comparison.";
      }
    }
    const visual = await compare(this.bridge, root, r.file, { image: image!, threshold: o.threshold, saveDiff: o.saveDiff, note, ...(o.url ? { expectedScale: 2 } : {}) });
    log.info("compare done", { node: id, ms: Date.now() - started, images: visual.images.length });
    return visual;
  }
}

/** A URL safe to log: no query string or fragment (they can carry tokens). */
function safeLogUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return `file://${u.pathname}`;
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.startsWith("file:") ? "file:" : "(unparseable url)";
  }
}


/** The plugin ignored SnapshotParams.modes: it predates variable-mode support. */
function modesUnsupportedError(): Error {
  return new Error("The Figkit plugin did not apply the requested variable mode (--mode): close the plugin in Figma and run it again after updating Figkit (an older plugin ignores variable modes).");
}

/** A file name as letters and digits only, so a link's "My-File" matches "My File". */
function slug(name: string): string {
  return name.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}
