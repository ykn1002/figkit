/// <reference types="@figma/plugin-typings" />

/**
 * Declarative writes (`figkit apply`).
 *
 * The CLI validates the JSON shape and normalises colours; this module runs a
 * preflight against the document (resolving refs, checking targets, node types
 * and fonts) before mutating anything, then executes the ops in order and
 * commits one undo step. Only predefined ops exist here — the plugin sandbox
 * never evaluates code sent over the socket.
 */

import { APPLY_OPS, CREATE_NODE_TYPES, RANGE_STYLE_FIELDS, REF_OPS, RUN_FIELDS, TEXT_NODE_FIELDS } from "../../src/shared/apply";
import type { ApplyOp, ApplyOpResult, ApplyParams, ApplyPreflightError, ApplyResult } from "../../src/shared/protocol";
import { executeComponents, isComponentOp, preflightComponents } from "./apply-components";
import {
  applyNodeProps,
  applyRangeStyle,
  applyTextNodeProps,
  checkFields,
  ensureFont,
  errMsg,
  hasField,
  isObject,
  isPending,
  loadNode,
  loadNodeFonts,
  NODE_FIELD_SET,
  NON_NODE_REF_TYPES,
  pageOf,
  parentTypeOf,
  preflightNodeFields,
  preflightTextFonts,
  recordPendingNodeFields,
  recordRename,
  refName,
  registerPending,
  registerRef,
  resolveNodeRef,
  resolvePageRef,
  resolveParent,
  setPendingTextLength,
  setRefParentType,
  TEXT_AFFECTING,
  type Ctx,
  type OpOutcome,
} from "./apply-core";
import { executeMedia, isMediaOp, preflightMedia } from "./apply-media";
import { executeVars, isVarsOp, preflightVars } from "./apply-vars";

const SET_TEXT_FIELD_SET = new Set<string>(["op", "id", "text", "runs", "rangeStyles", ...TEXT_NODE_FIELDS]);
const RUN_FIELD_SET = new Set<string>(RUN_FIELDS);
const RANGE_STYLE_FIELD_SET = new Set<string>(RANGE_STYLE_FIELDS);

/* ------------------------------------------------------------------ */
/* Preflight: basic ops                                                */
/* ------------------------------------------------------------------ */

async function preflightBasic(ctx: Ctx, opName: string, op: ApplyOp, index: number): Promise<string | undefined> {
  switch (opName) {
    case "createNode": {
      checkFields(op, new Set(["op", "ref", "type", "parent", ...NODE_FIELD_SET]), "createNode");
      if (typeof op.type !== "string" || !CREATE_NODE_TYPES.includes(op.type as any)) {
        throw new Error(`type must be one of: ${CREATE_NODE_TYPES.join(", ")}`);
      }
      if (typeof op.parent !== "string" || !op.parent) throw new Error("parent is required (node id, page id, $ref or page:Name)");
      if (hasField(op, "ref") && (typeof op.ref !== "string" || !op.ref || op.ref.startsWith("$"))) {
        throw new Error("ref must be a non-empty string not starting with $");
      }
      const parent = await resolveParent(ctx, op.parent);
      await preflightNodeFields(ctx, op, op.type, { parentType: parent.type });
      if (op.type === "TEXT") await preflightTextFonts(ctx, op, null);
      registerRef(ctx, op.ref, op.type, index, undefined, typeof op.name === "string" ? op.name : undefined);
      setRefParentType(ctx, op.ref, parent.type);
      recordPendingNodeFields(ctx, op.ref, op);
      if (op.type === "COMPONENT" && typeof op.name === "string") {
        registerPending(ctx, { kind: "COMPONENT", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `component#${index}` });
      }
      return undefined;
    }
    case "update": {
      checkFields(op, new Set(["op", "id", ...NODE_FIELD_SET]), "update");
      if (typeof op.id !== "string" || !op.id) throw new Error("id is required (node id or $ref)");
      const r = refName(op.id);
      let node: BaseNode | null = null;
      let type: string;
      if (r !== undefined) {
        const entry = ctx.refs.get(r);
        if (!entry) throw new Error(`Unknown ref "${op.id}" (refs must be defined by an earlier op)`);
        if (NON_NODE_REF_TYPES.has(entry.type)) throw new Error(`"${op.id}" is not a node (${entry.type})`);
        type = entry.type;
      } else {
        node = await loadNode(ctx, op.id);
        if (!node) throw new Error(`Node ${op.id} not found`);
        type = node.type;
      }
      if (type === "DOCUMENT") throw new Error("Cannot update the document node");
      if (type === "PAGE") {
        for (const key of Object.keys(op)) {
          if (key === "op" || key === "id") continue;
          if (key !== "name" && key !== "backgrounds" && key !== "prototypeBackgrounds") throw new Error(`"${key}" cannot be set on a PAGE node`);
        }
        await preflightNodeFields(ctx, op, "PAGE", { node });
        if (hasField(op, "name") && typeof op.name === "string") {
          if (node) recordRename(ctx, "node", node.id, op.name);
          else if (r !== undefined) {
            const ent = ctx.pending.find((p) => p.id === op.id);
            if (ent) ent.name = op.name;
          }
        }
        return node ? node.id : undefined;
      }
      await preflightNodeFields(ctx, op, type, {
        node,
        parentType: node ? await parentTypeOf(node) : r !== undefined ? ctx.refs.get(r)?.parentType : undefined,
      });
      if (r !== undefined) recordPendingNodeFields(ctx, r, op);
      if (type === "TEXT" && Object.keys(op).some((k) => TEXT_AFFECTING.has(k))) {
        await preflightTextFonts(ctx, op, node as TextNode | null);
      }
      if (hasField(op, "name") && typeof op.name === "string") {
        if (node) recordRename(ctx, "node", node.id, op.name);
        else if (r !== undefined) {
          const ent = ctx.pending.find((p) => p.id === op.id);
          if (ent) ent.name = op.name;
        }
      }
      return node ? node.id : undefined;
    }
    case "setText": {
      checkFields(op, SET_TEXT_FIELD_SET, "setText");
      if (typeof op.id !== "string" || !op.id) throw new Error("id is required (TEXT node id or $ref)");
      const r = refName(op.id);
      let node: TextNode | null = null;
      if (r !== undefined) {
        const entry = ctx.refs.get(r);
        if (!entry) throw new Error(`Unknown ref "${op.id}" (refs must be defined by an earlier op)`);
        if (entry.type !== "TEXT") throw new Error(`setText needs a TEXT node; "${op.id}" is ${entry.type}`);
      } else {
        const n = await loadNode(ctx, op.id);
        if (!n) throw new Error(`Node ${op.id} not found`);
        if (n.type !== "TEXT") throw new Error(`setText needs a TEXT node; ${op.id} is ${n.type}`);
        node = n as TextNode;
      }
      if (hasField(op, "text") && hasField(op, "runs")) throw new Error("Use either text or runs, not both");
      if (hasField(op, "text") && typeof op.text !== "string") throw new Error("text must be a string");
      let finalLength: number | undefined;
      if (hasField(op, "runs")) {
        if (!Array.isArray(op.runs) || !op.runs.length) throw new Error("runs must be a non-empty array");
        let len = 0;
        for (let i = 0; i < op.runs.length; i++) {
          const run = op.runs[i];
          if (!isObject(run)) throw new Error(`runs[${i}] must be an object`);
          checkFields(run, RUN_FIELD_SET, `runs[${i}]`);
          if (typeof run.text !== "string") throw new Error(`runs[${i}].text must be a string`);
          len += run.text.length;
        }
        finalLength = len;
      } else if (typeof op.text === "string") {
        finalLength = op.text.length;
      } else if (node) {
        finalLength = node.characters.length;
      }
      if (hasField(op, "rangeStyles")) {
        if (!Array.isArray(op.rangeStyles)) throw new Error("rangeStyles must be an array");
        for (let i = 0; i < op.rangeStyles.length; i++) {
          const rs = op.rangeStyles[i];
          if (!isObject(rs)) throw new Error(`rangeStyles[${i}] must be an object`);
          checkFields(rs, RANGE_STYLE_FIELD_SET, `rangeStyles[${i}]`);
          if (!Number.isInteger(rs.start) || !Number.isInteger(rs.end)) throw new Error(`rangeStyles[${i}] start/end must be integers`);
          if (rs.start < 0 || rs.end <= rs.start) throw new Error(`rangeStyles[${i}] needs 0 <= start < end`);
          if (finalLength !== undefined && rs.end > finalLength) {
            throw new Error(`rangeStyles[${i}] end ${rs.end} exceeds the text length ${finalLength}`);
          }
        }
      }
      await preflightTextFonts(ctx, op, node);
      if (r !== undefined && finalLength !== undefined) setPendingTextLength(ctx, r, finalLength);
      return node ? node.id : undefined;
    }
    case "deleteNode": {
      checkFields(op, new Set(["op", "ids"]), "deleteNode");
      if (!Array.isArray(op.ids) || !op.ids.length) throw new Error("ids must be a non-empty array");
      const resolved: string[] = [];
      for (const id of op.ids) {
        if (typeof id !== "string" || !id) throw new Error("ids must be node ids or $refs");
        const r = refName(id);
        if (r !== undefined) {
          const entry = ctx.refs.get(r);
          if (!entry) throw new Error(`Unknown ref "${id}" (refs must be defined by an earlier op)`);
          if (entry.type === "DOCUMENT") throw new Error("Cannot delete the document");
          if (NON_NODE_REF_TYPES.has(entry.type)) throw new Error(`"${id}" is not a node (${entry.type})`);
          continue;
        }
        const n = await loadNode(ctx, id);
        if (!n) throw new Error(`Node ${id} not found`);
        if (n.type === "DOCUMENT") throw new Error("Cannot delete the document");
        resolved.push(n.id);
      }
      return resolved.length === 1 ? resolved[0] : undefined;
    }
    case "select": {
      checkFields(op, new Set(["op", "ids"]), "select");
      if (!Array.isArray(op.ids)) throw new Error("ids must be an array (empty clears the selection)");
      const current = ctx.currentPageId ?? ctx.api.currentPage.id;
      for (const id of op.ids) {
        if (typeof id !== "string" || !id) throw new Error("ids must be node ids or $refs");
        const n = await resolveNodeRef(ctx, id, "ids");
        if (n.type === "PAGE" || n.type === "DOCUMENT") throw new Error(`Cannot select a ${n.type} node`);
        if (isPending(n)) continue;
        const page = await pageOf(n);
        if (page && page.id !== current) throw new Error(`Node ${id} is on page "${page.name}", not the current page`);
      }
      return undefined;
    }
    case "reparent": {
      checkFields(op, new Set(["op", "id", "parent", "index", "x", "y"]), "reparent");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot reparent a ${node.type} node`);
      await resolveParent(ctx, op.parent);
      if (hasField(op, "index") && (!Number.isInteger(op.index) || (op.index as number) < 0)) throw new Error("index must be a non-negative integer");
      return node.id;
    }
    case "reorder": {
      checkFields(op, new Set(["op", "id", "to"]), "reorder");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot reorder a ${node.type} node`);
      if (!isPending(node) && (!node.parent || !("insertChild" in node.parent))) throw new Error(`Node ${node.id} has no parent to reorder in`);
      const to = op.to;
      if (typeof to === "string") {
        if (!["front", "back", "forward", "backward"].includes(to)) throw new Error("to must be front, back, forward, backward or an index");
      } else if (typeof to !== "number" || !Number.isInteger(to) || to < 0) {
        throw new Error("to must be front, back, forward, backward or a non-negative integer");
      }
      return node.id;
    }
    case "clone": {
      checkFields(op, new Set(["op", "ref", "id", "parent", "x", "y", "name"]), "clone");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot clone a ${node.type} node`);
      let parentType: string | undefined;
      if (hasField(op, "parent")) parentType = (await resolveParent(ctx, op.parent)).type;
      else if (!isPending(node)) parentType = await parentTypeOf(node);
      if (hasField(op, "name") && typeof op.name !== "string") throw new Error("name must be a string");
      registerRef(ctx, op.ref, node.type, index);
      setRefParentType(ctx, op.ref, parentType);
      if (isPending(node)) {
        const src = typeof op.id === "string" && op.id.startsWith("$") ? ctx.refs.get(op.id.slice(1)) : undefined;
        if (src?.pendingFields && typeof op.ref === "string") {
          const entry = ctx.refs.get(op.ref);
          if (entry) entry.pendingFields = { ...src.pendingFields };
        }
      }
      if (node.type === "COMPONENT") {
        const srcEntry = typeof op.id === "string" && op.id.startsWith("$") ? ctx.refs.get(op.id.slice(1)) : undefined;
        const cname =
          hasField(op, "name") && typeof op.name === "string"
            ? op.name
            : isPending(node)
              ? srcEntry?.name
              : typeof (node as any).name === "string"
                ? (node as any).name
                : undefined;
        if (cname) registerPending(ctx, { kind: "COMPONENT", name: cname, id: typeof op.ref === "string" ? "$" + op.ref : `component#${index}` });
      }
      return node.id;
    }
    case "group": {
      checkFields(op, new Set(["op", "ref", "ids", "parent", "index"]), "group");
      if (!Array.isArray(op.ids) || !op.ids.length) throw new Error("ids must be a non-empty array");
      const nodes: BaseNode[] = [];
      for (const id of op.ids) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (n.type === "PAGE" || n.type === "DOCUMENT") throw new Error(`Cannot group a ${n.type} node`);
        nodes.push(n);
      }
      if (hasField(op, "parent")) await resolveParent(ctx, op.parent);
      else if (!nodes.some(isPending) && (!nodes[0]?.parent || !("appendChild" in nodes[0].parent))) throw new Error("parent is required (the nodes have no shared parent)");
      if (hasField(op, "index") && (!Number.isInteger(op.index) || (op.index as number) < 0)) throw new Error("index must be a non-negative integer");
      registerRef(ctx, op.ref, "GROUP", index);
      return undefined;
    }
    case "ungroup": {
      checkFields(op, new Set(["op", "id"]), "ungroup");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT" || (!isPending(node) && !("children" in node))) throw new Error(`Cannot ungroup a ${node.type} node`);
      return node.id;
    }
    case "zoomTo": {
      checkFields(op, new Set(["op", "id"]), "zoomTo");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot zoom to a ${node.type} node`);
      return node.id;
    }
    case "createPage": {
      checkFields(op, new Set(["op", "ref", "name"]), "createPage");
      if (hasField(op, "name") && typeof op.name !== "string") throw new Error("name must be a string");
      registerRef(ctx, op.ref, "PAGE", index, undefined, typeof op.name === "string" ? op.name : undefined);
      if (typeof op.name === "string" && op.name) {
        registerPending(ctx, { kind: "PAGE", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `page#${index}` });
      }
      return undefined;
    }
    case "setCurrentPage": {
      checkFields(op, new Set(["op", "id"]), opName);
      const page = await resolvePageRef(ctx, op.id);
      ctx.currentPageId = page.id;
      return page.id;
    }
    case "deletePage": {
      checkFields(op, new Set(["op", "id"]), opName);
      const page = await resolvePageRef(ctx, op.id);
      return page.id;
    }
    case "setPluginData": {
      checkFields(op, new Set(["op", "id", "key", "value", "sharedNamespace"]), "setPluginData");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
      if (typeof op.value !== "string") throw new Error("value must be a string");
      if (hasField(op, "sharedNamespace") && (typeof op.sharedNamespace !== "string" || !op.sharedNamespace)) throw new Error("sharedNamespace must be a non-empty string");
      const hasMethod = hasField(op, "sharedNamespace") ? typeof (node as any).setSharedPluginData === "function" : typeof (node as any).setPluginData === "function";
      if (!isPending(node) && !hasMethod) throw new Error(`Node ${node.id} (${node.type}) does not support plugin data`);
      return node.id;
    }
    default:
      throw new Error(`Unsupported op "${opName}"`);
  }
}

/* ------------------------------------------------------------------ */
/* Preflight: dispatch                                                 */
/* ------------------------------------------------------------------ */

async function preflightOp(ctx: Ctx, opName: string, op: ApplyOp, index: number): Promise<string | undefined> {
  if (isMediaOp(opName)) return preflightMedia(ctx, opName, op, index);
  if (isVarsOp(opName)) return preflightVars(ctx, opName, op, index);
  if (isComponentOp(opName)) return preflightComponents(ctx, opName, op, index);
  return preflightBasic(ctx, opName, op, index);
}

function refTypeForOp(opName: string, op: Record<string, any>): string {
  switch (opName) {
    case "uploadImage":
      return "IMAGE";
    case "createCollection":
      return "COLLECTION";
    case "createVariable":
    case "importVariable":
      return "VARIABLE";
    case "createPaintStyle":
      return "STYLE_PAINT";
    case "createTextStyle":
      return "STYLE_TEXT";
    case "createEffectStyle":
      return "STYLE_EFFECT";
    case "createGridStyle":
      return "STYLE_GRID";
    case "createPage":
      return "PAGE";
    case "addComponentProperty":
      return "PROPERTY";
    case "importComponent":
    case "createComponent":
    case "convertToComponent":
      return "COMPONENT";
    case "importComponentSet":
    case "combineVariants":
      return "COMPONENT_SET";
    case "createInstance":
      return "INSTANCE";
    case "createSvg":
      return "FRAME";
    case "createVector":
    case "flatten":
    case "outlineStroke":
      return "VECTOR";
    case "booleanOp":
      return "BOOLEAN_OPERATION";
    case "group":
      return "GROUP";
    case "detachInstance":
      return "FRAME";
    case "createNode":
    case "clone":
      return typeof op.type === "string" ? op.type : "UNKNOWN";
    default:
      return "UNKNOWN";
  }
}

async function preflight(ctx: Ctx, ops: ApplyOp[]): Promise<{ errors: ApplyPreflightError[]; results: ApplyOpResult[] }> {
  const errors: ApplyPreflightError[] = [];
  const results: ApplyOpResult[] = [];
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!;
    const opName = isObject(op) && typeof op.op === "string" ? op.op : "";
    try {
      if (!isObject(op)) throw new Error("op must be an object");
      if (!APPLY_OPS.includes(opName as any)) throw new Error(`Unsupported op "${opName}"`);
      if (hasField(op, "ref")) {
        if (!REF_OPS.has(opName)) throw new Error(`"ref" is not supported on ${opName}`);
        if (typeof op.ref !== "string" || !op.ref || op.ref.startsWith("$")) throw new Error("ref must be a non-empty string not starting with $");
        if (ctx.refs.has(op.ref)) throw new Error(`Duplicate ref "${op.ref}"`);
      }
      const resolved = await preflightOp(ctx, opName, op, index);
      results.push({
        index,
        op: opName,
        ok: true,
        ...(resolved !== undefined ? { id: resolved } : {}),
        ...(typeof op.ref === "string" ? { ref: op.ref } : {}),
      });
    } catch (e) {
      errors.push({ index, op: opName || "?", error: errMsg(e) });
      // Keep later $ref lookups from adding cascading "unknown ref" noise.
      if (opName && REF_OPS.has(opName) && typeof (op as any).ref === "string" && !ctx.refs.has((op as any).ref)) {
        ctx.refs.set((op as any).ref, { type: refTypeForOp(opName, op as any), index });
      }
    }
  }
  return { errors, results };
}

/* ------------------------------------------------------------------ */
/* Execution: basic ops                                                */
/* ------------------------------------------------------------------ */

async function executeCreateNode(ctx: Ctx, op: ApplyOp, index: number): Promise<{ id: string; ref?: string }> {
  const type = String(op.type);
  const parent = await resolveParent(ctx, op.parent);
  const api = ctx.api;
  let node: SceneNode;
  switch (type) {
    case "FRAME":
      node = api.createFrame();
      break;
    case "RECTANGLE":
      node = api.createRectangle();
      break;
    case "TEXT":
      node = api.createText();
      break;
    case "ELLIPSE":
      node = api.createEllipse();
      break;
    case "LINE":
      node = api.createLine();
      break;
    case "POLYGON":
      node = api.createPolygon();
      break;
    case "STAR":
      node = api.createStar();
      break;
    case "COMPONENT":
      node = api.createComponent();
      break;
    case "SECTION":
      node = api.createSection();
      break;
    case "SLICE":
      node = api.createSlice();
      break;
    default:
      throw new Error(`Unsupported node type "${type}"`);
  }
  (parent as ChildrenMixin).appendChild(node);
  const props: Record<string, unknown> = {};
  for (const k of Object.keys(op)) {
    if (k === "op" || k === "ref" || k === "type" || k === "parent") continue;
    props[k] = op[k];
  }
  await applyNodeProps(ctx, node, props);
  const ref = typeof op.ref === "string" ? op.ref : undefined;
  if (ref) ctx.refs.set(ref, { type, index, id: node.id });
  return { id: node.id, ref };
}

async function loadStyleFonts(ctx: Ctx, op: ApplyOp): Promise<void> {
  if (hasField(op, "fontName") && isObject(op.fontName)) await ensureFont(ctx, op.fontName);
  if (Array.isArray(op.runs)) {
    for (const run of op.runs) if (isObject(run) && hasField(run, "fontName") && isObject(run.fontName)) await ensureFont(ctx, run.fontName);
  }
  if (Array.isArray(op.rangeStyles)) {
    for (const rs of op.rangeStyles) if (isObject(rs) && hasField(rs, "fontName") && isObject(rs.fontName)) await ensureFont(ctx, rs.fontName);
  }
}

async function executeSetText(ctx: Ctx, op: ApplyOp): Promise<{ id: string }> {
  const node = await resolveNodeRef(ctx, op.id, "id");
  if (node.type !== "TEXT") throw new Error(`setText needs a TEXT node; ${node.id} is ${node.type}`);
  const text = node as TextNode;
  await loadNodeFonts(ctx, text);
  await loadStyleFonts(ctx, op);
  let finalText: string | undefined;
  if (hasField(op, "text")) finalText = String(op.text);
  else if (Array.isArray(op.runs)) finalText = op.runs.map((r: any) => String(r.text)).join("");
  if (finalText !== undefined) text.characters = finalText;
  const props: Record<string, unknown> = {};
  for (const k of Object.keys(op)) {
    if (k === "op" || k === "id" || k === "text" || k === "runs" || k === "rangeStyles") continue;
    props[k] = op[k];
  }
  await applyTextNodeProps(ctx, text, props);
  if (Array.isArray(op.runs)) {
    let start = 0;
    for (const run of op.runs as any[]) {
      const end = start + String(run.text).length;
      if (end > start) await applyRangeStyle(ctx, text, start, end, run);
      start = end;
    }
  }
  if (Array.isArray(op.rangeStyles)) {
    for (const rs of op.rangeStyles as any[]) {
      await applyRangeStyle(ctx, text, Number(rs.start), Number(rs.end), rs);
    }
  }
  return { id: text.id };
}

async function executeBasic(ctx: Ctx, op: ApplyOp, index: number): Promise<OpOutcome> {
  switch (op.op) {
    case "createNode":
      return executeCreateNode(ctx, op, index);
    case "update": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "DOCUMENT") throw new Error("Cannot update the document node");
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(op)) {
        if (k === "op" || k === "id") continue;
        props[k] = op[k];
      }
      await applyNodeProps(ctx, node, props);
      return { id: node.id };
    }
    case "setText":
      return executeSetText(ctx, op);
    case "deleteNode": {
      const ids = op.ids as string[];
      const resolved: string[] = [];
      for (const raw of ids) {
        const node = await resolveNodeRef(ctx, raw, "ids");
        if (node.type === "DOCUMENT") throw new Error("Cannot delete the document");
        node.remove();
        resolved.push(node.id);
      }
      return { id: resolved.length === 1 ? resolved[0] : undefined };
    }
    case "select": {
      const ids = op.ids as string[];
      const nodes: SceneNode[] = [];
      for (const raw of ids) {
        const node = await resolveNodeRef(ctx, raw, "ids");
        if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot select a ${node.type} node`);
        const page = await pageOf(node);
        if (page && page.id !== ctx.api.currentPage.id) throw new Error(`Node ${node.id} is on page "${page.name}", not the current page`);
        nodes.push(node as SceneNode);
      }
      ctx.api.currentPage.selection = nodes;
      return {};
    }
    case "reparent": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`Cannot reparent a ${node.type} node`);
      const parent = await resolveParent(ctx, op.parent);
      const p = parent as unknown as ChildrenMixin;
      if (hasField(op, "index")) p.insertChild(op.index as number, node as SceneNode);
      else p.appendChild(node as SceneNode);
      if (hasField(op, "x") || hasField(op, "y")) {
        const pos: Record<string, unknown> = {};
        if (hasField(op, "x")) pos.x = op.x;
        if (hasField(op, "y")) pos.y = op.y;
        await applyNodeProps(ctx, node, pos);
      }
      return { id: node.id };
    }
    case "reorder": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const parent = node.parent as unknown as ChildrenMixin | null;
      if (!parent || typeof (parent as any).insertChild !== "function") throw new Error(`Node ${node.id} has no parent to reorder in`);
      const children = (parent as any).children as SceneNode[];
      const current = children.indexOf(node as SceneNode);
      const to = op.to;
      if (to === "front") parent.appendChild(node as SceneNode);
      else if (to === "back") parent.insertChild(0, node as SceneNode);
      else if (to === "forward") parent.insertChild(Math.min(children.length - 1, current + 1), node as SceneNode);
      else if (to === "backward") parent.insertChild(Math.max(0, current - 1), node as SceneNode);
      else parent.insertChild(Number(to), node as SceneNode);
      return { id: node.id };
    }
    case "clone": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const copy = (node as SceneNode).clone();
      if (hasField(op, "parent")) {
        const parent = await resolveParent(ctx, op.parent);
        (parent as unknown as ChildrenMixin).appendChild(copy);
      }
      const props: Record<string, unknown> = {};
      for (const k of ["name", "x", "y"]) if (hasField(op, k)) props[k] = op[k];
      if (Object.keys(props).length) await applyNodeProps(ctx, copy, props);
      registerRef(ctx, op.ref, copy.type, index, copy.id);
      return { id: copy.id };
    }
    case "group": {
      const nodes: SceneNode[] = [];
      for (const id of op.ids as string[]) {
        const n = await resolveNodeRef(ctx, id, "ids");
        nodes.push(n as SceneNode);
      }
      let parent: BaseNode;
      if (hasField(op, "parent")) parent = await resolveParent(ctx, op.parent);
      else {
        const p = nodes[0]?.parent;
        if (!p || !("appendChild" in p)) throw new Error("parent is required (the nodes have no shared parent)");
        parent = p;
      }
      const group = ctx.api.group(nodes, parent as BaseNode & ChildrenMixin, op.index as number | undefined);
      registerRef(ctx, op.ref, "GROUP", index, group.id);
      return { id: group.id };
    }
    case "ungroup": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const children = ctx.api.ungroup(node as SceneNode & ChildrenMixin);
      return { id: children[0]?.id };
    }
    case "zoomTo": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      ctx.api.viewport.scrollAndZoomIntoView([node as SceneNode]);
      return { id: node.id };
    }
    case "createPage": {
      const page = ctx.api.createPage();
      if (hasField(op, "name")) page.name = String(op.name);
      registerRef(ctx, op.ref, "PAGE", index, page.id, typeof op.name === "string" ? op.name : undefined);
      return { id: page.id };
    }
    case "setCurrentPage": {
      const page = await resolvePageRef(ctx, op.id);
      await ctx.api.setCurrentPageAsync(page);
      return { id: page.id };
    }
    case "deletePage": {
      const page = await resolvePageRef(ctx, op.id);
      page.remove();
      return { id: page.id };
    }
    case "setPluginData": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (hasField(op, "sharedNamespace")) (node as any).setSharedPluginData(String(op.sharedNamespace), String(op.key), String(op.value));
      else (node as any).setPluginData(String(op.key), String(op.value));
      return { id: node.id };
    }
    default:
      throw new Error(`Unsupported op "${op.op}"`);
  }
}

async function executeOp(ctx: Ctx, op: ApplyOp, index: number): Promise<OpOutcome> {
  if (isMediaOp(op.op)) return executeMedia(ctx, op, index);
  if (isVarsOp(op.op)) return executeVars(ctx, op, index);
  if (isComponentOp(op.op)) return executeComponents(ctx, op, index);
  return executeBasic(ctx, op, index);
}

/* ------------------------------------------------------------------ */

export async function applyOps(api: PluginAPI, params: ApplyParams): Promise<ApplyResult> {
  const dryRun = params?.dryRun === true;
  const continueOnError = params?.continueOnError === true;
  const warnings: string[] = [];
  if (!Array.isArray(params?.ops)) {
    return { ok: false, dryRun, applied: 0, results: [], warnings, preflight: [{ index: 0, op: "?", error: "ops must be an array" }] };
  }
  const ops = params.ops;
  const preCtx: Ctx = { api, refs: new Map(), fonts: new Set(), allPagesLoaded: false, phase: "preflight", pending: [], modeOverlays: new Map(), renamed: new Map(), pendingProperties: new Map() };
  const pre = await preflight(preCtx, ops);
  if (pre.errors.length) {
    return { ok: false, dryRun, applied: 0, results: [], warnings, preflight: pre.errors };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, applied: 0, results: pre.results, warnings };
  }
  const ctx: Ctx = { api, refs: new Map(), fonts: preCtx.fonts, allPagesLoaded: preCtx.allPagesLoaded, phase: "execute", pending: [], modeOverlays: new Map(), renamed: new Map(), pendingProperties: new Map() };
  const results: ApplyOpResult[] = [];
  let applied = 0;
  let attempted = 0;
  try {
    for (let index = 0; index < ops.length; index++) {
      const op = ops[index]!;
      const opName = op.op;
      attempted++;
      try {
        const out = await executeOp(ctx, op, index);
        applied++;
        results.push({
          index,
          op: opName,
          ok: true,
          ...(out.id !== undefined ? { id: out.id } : {}),
          ...(out.hash !== undefined ? { hash: out.hash } : {}),
          ...(typeof op.ref === "string" ? { ref: op.ref } : {}),
        });
      } catch (e) {
        results.push({ index, op: opName, ok: false, error: errMsg(e) });
        if (!continueOnError) break;
      }
    }
  } finally {
    if (attempted > 0) {
      try {
        api.commitUndo();
      } catch {
        /* older hosts may not expose commitUndo */
      }
    }
  }
  const ok = results.length === ops.length && results.every((r) => r.ok);
  return { ok, dryRun: false, applied, results, warnings };
}
