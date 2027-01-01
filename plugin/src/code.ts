/// <reference types="@figma/plugin-typings" />

/**
 * Figkit plugin — main thread.
 *
 * Reads the document for the CLI and, through the whitelisted `apply` handler,
 * applies declarative writes. It answers requests relayed by the UI iframe
 * (which owns the WebSocket to the local MCP hub) and streams the current page
 * and selection so the agent can say "implement what I selected".
 */

import { PROTOCOL_VERSION, type SelectionItem } from "../../src/shared/protocol";
import { applyOps } from "./apply";
import {
  handleCss,
  handleExport,
  handleFind,
  handleImageBytes,
  handleOutline,
  handleSnapshot,
  handleTokens,
} from "./handlers";

declare const PLUGIN_VERSION: string;

// Invisible instance sublayers are never rendered, and skipping them makes
// traversal of component-heavy files dramatically faster.
figma.skipInvisibleInstanceChildren = true;

figma.showUI(__html__, { width: 300, height: 160, themeColors: true, title: "Figkit" });

function selection(): SelectionItem[] {
  return figma.currentPage.selection.slice(0, 25).map((n) => ({
    id: n.id,
    name: n.name,
    type: n.type,
    w: Math.round("width" in n ? n.width : 0),
    h: Math.round("height" in n ? n.height : 0),
  }));
}

/** The file key is available to private plugins (manifest: enablePrivatePluginApi). */
function fileKey(): string | undefined {
  try {
    return figma.fileKey ?? undefined;
  } catch {
    return undefined;
  }
}

function state() {
  return {
    fileName: figma.root.name,
    fileKey: fileKey(),
    pageId: figma.currentPage.id,
    pageName: figma.currentPage.name,
    selection: selection(),
  };
}

function hello() {
  return {
    t: "hello",
    role: "plugin",
    protocol: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    editorType: figma.editorType,
    write: true,
    ...state(),
  };
}

const handlers: Record<string, (params: any) => Promise<unknown>> = {
  ping: async () => ({ ok: true }),
  has: async (p: { ids: string[] }) => {
    const ids: string[] = [];
    for (const id of p.ids) if (await figma.getNodeByIdAsync(id)) ids.push(id);
    return { ids };
  },
  snapshot: handleSnapshot,
  outline: handleOutline,
  find: handleFind,
  export: handleExport,
  imageBytes: handleImageBytes,
  tokens: handleTokens,
  css: handleCss,
  apply: (p) => applyOps(figma, p),
};

figma.ui.onmessage = async (msg: { type?: string; id?: string; method?: string; params?: unknown; height?: number; write?: boolean }) => {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "ready") {
    figma.ui.postMessage({ type: "init", hello: hello() });
    return;
  }
  if (msg.type === "resize" && typeof msg.height === "number") {
    figma.ui.resize(300, Math.max(96, Math.min(480, Math.round(msg.height))));
    return;
  }
  if (msg.type === "req" && msg.id && msg.method) {
    const handler = handlers[msg.method];
    try {
      if (!handler) throw new Error(`Unknown method "${msg.method}" — update the Figkit plugin.`);
      if (msg.method === "apply" && msg.write !== true) {
        throw new Error("The Figkit hub does not support writing (apply); update Figkit and restart the hub.");
      }
      const result = await handler(msg.params ?? {});
      figma.ui.postMessage({ type: "res", id: msg.id, ok: true, result });
    } catch (e) {
      figma.ui.postMessage({ type: "res", id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
};

let timer: ReturnType<typeof setTimeout> | undefined;
function pushState() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => figma.ui.postMessage({ type: "state", state: state() }), 150);
}
figma.on("selectionchange", pushState);
figma.on("currentpagechange", pushState);
