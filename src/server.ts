/**
 * Figkit MCP server (stdio). Read tools and `apply` (declarative writes) work
 * on the open Figma file through the Figkit plugin.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Bridge, SERVER_VERSION } from "./bridge/hub";
import { errorMessage, log } from "./log";
import { APPLY_OPS } from "./shared/apply";
import { FORMAT_LEGEND } from "./shared/legend";
import { formatApplyResult, prepareApply } from "./tools/apply";
import { Figkit } from "./tools/ops";

export const INSTRUCTIONS = `Figkit reads and writes Figma designs for faithful implementation.

Workflow: get_design with assets_dir and screenshot: true (structure, exact styles, icon/image files, a PNG to look at) → build → compare_screenshot with your running page (url) or a screenshot of it, fix the listed regions, repeat.
To edit the Figma file, call apply with ops (the same JSON ops as \`figkit apply\`): it runs a preflight first and undoes the batch on failure; dry_run validates without writing.
Targets: a Figma URL, node ids ("12:34", comma-separated), or nothing = the user's current selection in Figma.

${FORMAT_LEGEND}`;

const fileParam = z.string().optional().describe("Which open Figma file (name or key) when several are connected. Default: the most recently active.");
const targetParam = z
  .string()
  .optional()
  .describe('Figma URL, node id(s) like "12:34" (comma-separated), or omit for the current selection in Figma.');

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function visual(v: { text: string; images: Buffer[] }) {
  return {
    content: [
      { type: "text" as const, text: v.text },
      ...v.images.map((b) => ({ type: "image" as const, data: b.toString("base64"), mimeType: "image/png" })),
    ],
  };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
}

export function createServer(bridge: Bridge): McpServer {
  const server = new McpServer({ name: "figkit", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const figkit = new Figkit(bridge);

  server.registerTool(
    "status",
    {
      title: "Connection status",
      description: "Which Figma files are connected through the Figkit plugin, their current page and selection.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return text(await figkit.status());
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_outline",
    {
      title: "Page outline",
      description: "Lists pages and their top-level frames (ids, sizes) — a cheap map of the file for finding what to implement.",
      inputSchema: {
        page: z.string().optional().describe('Page name or id; "*" lists every page\'s frames. Default: current page.'),
        depth: z.number().int().min(1).max(4).optional().describe("Levels below the page (default 1)."),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ page, depth, file }) => {
      try {
        return text(await figkit.outline({ page, depth, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "find_nodes",
    {
      title: "Find layers",
      description: "Search layers by name (or text content with text:true) across the file, a page, or inside a node.",
      inputSchema: {
        query: z.string().describe("Case-insensitive substring."),
        text: z.boolean().optional().describe("Match text content of text layers instead of layer names."),
        types: z.array(z.string()).optional().describe('Layer types, e.g. ["FRAME","COMPONENT","INSTANCE","TEXT"].'),
        page: z.string().optional().describe('Page name or id; "*" or omitted = all pages.'),
        within: z.string().optional().describe("Only search inside this node id."),
        limit: z.number().int().min(1).max(200).optional(),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, text: byText, types, page, within, limit, file }) => {
      try {
        return text(await figkit.find({ query, text: byText, types, page, within, limit, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_design",
    {
      title: "Read a design",
      description:
        "The main tool: a compact, exact description of a frame/component (layout, sizes, colours, typography, tokens, components, overrides) for reproducing it in code. Output is breadth-first within a token budget; cut subtrees say how to fetch them.",
      inputSchema: {
        target: targetParam,
        budget: z.number().int().min(500).max(100_000).optional().describe("Approximate output size in tokens (default 8000)."),
        components: z
          .enum(["auto", "inline", "names"])
          .optional()
          .describe("auto (default): repeated components printed once + per-instance overrides. inline: every instance expanded. names: instances as one line (when the codebase already has them)."),
        depth: z.number().int().min(0).optional().describe("Max levels to read below the target (default: all)."),
        include_hidden: z.boolean().optional().describe("Include hidden layers (default false)."),
        expand_vectors: z.boolean().optional().describe("Describe the shapes inside icons/illustrations instead of one svg line (default false)."),
        assets_dir: z
          .string()
          .optional()
          .describe("Also write the icons (SVG), images and pattern tiles to this folder; each layer then names its file in src: (saves a separate export_assets call)."),
        current_color: z.boolean().optional().describe("With assets_dir: monochrome SVG icons use currentColor (default false)."),
        screenshot: z.boolean().optional().describe("Also return a PNG of the target (saves a separate get_screenshot call)."),
        project_dir: z
          .string()
          .optional()
          .describe('Codebase folder whose colour/font variables, components and icons are matched ("none" turns the scan off). Default: the server\'s working directory.'),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ target, budget, components, depth, include_hidden, expand_vectors, assets_dir, current_color, screenshot, project_dir, file }) => {
      try {
        const res = await figkit.designResult({
          target,
          budget,
          components,
          depth,
          includeHidden: include_hidden,
          expandVectors: expand_vectors,
          assetsDir: assets_dir,
          currentColor: current_color,
          project: project_dir === "none" ? false : project_dir,
          screenshot,
          file,
        });
        const shot = res.screenshot;
        if (!screenshot || !shot) return text(res.text);
        return visual({ text: `${res.text}\n\n## screenshot\n${shot.text}`, images: shot.images });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_screenshot",
    {
      title: "Screenshot",
      description:
        "Renders the target as PNG image(s) you can look at. Wide renders are scaled to what vision can read; tall ones are split into tiles. Optionally saves the full-resolution PNG.",
      inputSchema: {
        target: targetParam,
        scale: z.number().min(0.1).max(4).optional().describe("Render scale (default: 2, reduced to fit 1568px wide)."),
        save_to: z.string().optional().describe("Also write the PNG to this path (e.g. for visual tests)."),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ target, scale, save_to, file }) => {
      try {
        return visual(await figkit.screenshot({ target, scale, saveTo: save_to, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "export_assets",
    {
      title: "Export assets",
      description:
        'Writes the icons (SVG), images (original files) and pattern tiles (PNG) used inside the target to a folder, deduplicated, and lists which file belongs to which layer / src hash. as:"svg"|"png" exports the target layers themselves instead.',
      inputSchema: {
        target: targetParam,
        dir: z.string().optional().describe('Output folder (default "figma-assets" in the working directory).'),
        as: z.enum(["auto", "svg", "png"]).optional().describe("auto (default): every svg graphic + image fill inside the target."),
        scale: z.number().min(0.5).max(4).optional().describe('PNG scale for as:"png" (default 2).'),
        current_color: z.boolean().optional().describe("Replace the single colour of monochrome SVG icons with currentColor (default false)."),
        skip_images: z.boolean().optional().describe("In auto mode, export only SVG graphics and skip image fills (default false)."),
        prefix: z.string().optional().describe("Prefix generated file names, e.g. \"icon\" → icon-star.svg."),
        project_dir: z
          .string()
          .optional()
          .describe('Codebase folder whose icons are reused instead of written again ("none" turns the scan off). Default: the server\'s working directory.'),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ target, dir, as, scale, current_color, skip_images, prefix, project_dir, file }) => {
      try {
        return text(
          await figkit.assets({
            target,
            dir,
            as,
            scale,
            currentColor: current_color,
            skipImages: skip_images,
            prefix,
            project: project_dir === "none" ? false : project_dir,
            file,
          }),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_comments",
    {
      title: "File comments",
      description:
        "Read comments on the Figma file. This is the one tool that uses the Figma REST API (set FIGMA_ACCESS_TOKEN or FIGMA_OAUTH_TOKEN in the MCP server environment) instead of the local plugin. Comments are a Tier 2 endpoint (per-minute limit), separate from the Tier 1 monthly file-read quota.",
      inputSchema: {
        target: targetParam,
        unresolved: z.boolean().optional().describe("Only threads that are still unresolved."),
        node: z.string().optional().describe("Only threads attached to this node id."),
        cache_ttl: z.number().min(0).max(7 * 24 * 3600).optional().describe("Reuse cached comments younger than this many seconds (default 0 = always fetch)."),
        format: z.enum(["text", "json"]).optional().describe("Default text."),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ target, unresolved, node, cache_ttl, format, file }) => {
      try {
        const opts = { target, file, unresolved, node, cacheTtl: cache_ttl };
        if (format === "json") return text(JSON.stringify(await figkit.commentsData(opts), null, 2));
        return text(await figkit.comments(opts));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_tokens",
    {
      title: "Design tokens",
      description: "The file's local variables (all modes) and styles — as a readable list, CSS custom properties, or JSON.",
      inputSchema: {
        format: z.enum(["list", "css", "json"]).optional().describe("Default list."),
        filter: z.string().optional().describe("Only tokens whose name contains this."),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ format, filter, file }) => {
      try {
        return text(await figkit.tokens({ format, filter, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_css",
    {
      title: "Figma's CSS",
      description: "Figma's own generated CSS (as in Dev Mode) for specific layers — a cross-check, not a layout description.",
      inputSchema: { target: targetParam, file: fileParam },
      annotations: { readOnlyHint: true },
    },
    async ({ target, file }) => {
      try {
        return text(await figkit.css({ target, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "compare_screenshot",
    {
      title: "Compare with implementation",
      description:
        "Pixel-diffs your implementation against the Figma render of the target. Pass url (+ selector) to have Figkit render your running page at the design's width, or image = a PNG screenshot. Returns the mismatch %, the differing regions mapped to Figma layers, and a design | implementation | diff image.",
      inputSchema: {
        target: targetParam,
        url: z.string().optional().describe("Page with your implementation, e.g. http://localhost:5173/sheet. Rendered in headless Chromium at the design's width, 2x."),
        selector: z.string().optional().describe("CSS selector of the element to capture on that page (default: the full page)."),
        wait_for: z.string().optional().describe("Selector to wait for before capturing (default: selector)."),
        image: z.string().optional().describe("Instead of url: path to a PNG screenshot of the implementation, cropped to the same element."),
        threshold: z.number().min(0).max(1).optional().describe("Per-pixel colour tolerance 0–1 (default 0.1)."),
        save_diff: z.string().optional().describe("Also write the comparison image to this path."),
        file: fileParam,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ target, url, selector, wait_for, image, threshold, save_diff, file }) => {
      try {
        return visual(await figkit.compare({ target, url, selector, waitFor: wait_for, image, threshold, saveDiff: save_diff, file }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "apply",
    {
      title: "Apply edits",
      description:
        "Edit the open Figma file with declarative ops (the same JSON ops as `figkit apply`). A preflight checks every op first; on failure nothing is written (or the batch is undone). " +
        `Ops: ${APPLY_OPS.join(", ")}. Use "ref": "name" on a created node and "$name" in later ops. format:"json" returns per-op results with the created ids/refs.`,
      inputSchema: {
        ops: z
          .array(z.record(z.string(), z.unknown()))
          .describe('Edit ops, e.g. { "op": "createNode", "ref": "card", "type": "FRAME", "parent": "page:Home", "width": 320, "height": 120 }.'),
        dry_run: z.boolean().optional().describe("Validate the ops and run the plugin preflight without writing (default false)."),
        continue_on_error: z.boolean().optional().describe("Keep going after a failed op (default false: stop and undo the batch)."),
        format: z.enum(["text", "json"]).optional().describe("Default text; json returns the full result with per-op ids/refs."),
        file: fileParam,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ ops, dry_run, continue_on_error, format, file }) => {
      try {
        const prepared = prepareApply(JSON.stringify({ ops }));
        const res = await figkit.applyData({
          ops: prepared,
          dryRun: dry_run === true,
          continueOnError: continue_on_error === true,
          file,
        });
        const out = format === "json" ? JSON.stringify(res, null, 2) : formatApplyResult(res, file, prepared.length);
        if (!res.ok) return { content: [{ type: "text" as const, text: out }], isError: true };
        return text(out);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  const bridge = new Bridge({ log: (m) => log.debug("bridge", { message: m }) });
  bridge.start().catch((e) => log.error("bridge start failed", { error: errorMessage(e) }));
  const server = createServer(bridge);
  await server.connect(new StdioServerTransport());
  log.info("mcp server started", { version: SERVER_VERSION, port: bridge.port });
  const shutdown = () => {
    bridge.close().finally(() => process.exit(0));
  };
  process.stdin.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
