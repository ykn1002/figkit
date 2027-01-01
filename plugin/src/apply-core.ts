/// <reference types="@figma/plugin-typings" />

/**
 * Shared plumbing for declarative writes: document lookups, font loading,
 * variable/style/component-property resolution, paint/effect preparation and
 * node/text property application. Used by the op modules and `apply.ts`.
 */

import {
  AUTO_LAYOUT_FIELDS,
  AUTO_LAYOUT_NODE_TYPES,
  BINDABLE_EFFECT_FIELDS,
  BINDABLE_GRID_FIELDS,
  BINDABLE_NODE_FIELDS,
  BINDABLE_TEXT_FIELDS,
  CONTAINER_NODE_TYPES,
  CONTENT_FIELDS,
  EFFECT_NODE_TYPES,
  EFFECT_TYPES,
  LAYOUT_NODE_TYPES,
  NODE_FIELDS,
  PAINT_NODE_TYPES,
  PAGE_ONLY_FIELDS,
  TEXT_NODE_FIELDS,
  TEXT_ONLY_FIELDS,
  type StyleKind,
} from "../../src/shared/apply";
import type { ApplyOp } from "../../src/shared/protocol";

export const NODE_FIELD_SET = new Set<string>([...NODE_FIELDS, ...TEXT_NODE_FIELDS, ...CONTENT_FIELDS]);
export const TEXT_ONLY_SET = new Set<string>(TEXT_ONLY_FIELDS);
export const PAGE_ONLY_SET = new Set<string>(PAGE_ONLY_FIELDS);
export const AUTO_LAYOUT_FIELD_SET = new Set<string>(AUTO_LAYOUT_FIELDS);
export const TEXT_AFFECTING = new Set<string>([...TEXT_NODE_FIELDS, ...CONTENT_FIELDS, "width", "height"]);
export const BINDABLE_NODE_SET = new Set<string>([...BINDABLE_NODE_FIELDS, ...BINDABLE_TEXT_FIELDS]);
export const BINDABLE_EFFECT_SET = new Set<string>(BINDABLE_EFFECT_FIELDS);
export const BINDABLE_GRID_SET = new Set<string>(BINDABLE_GRID_FIELDS);

export const TEXT_STYLE_ASSIGN = [
  "fontName",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "textCase",
  "textDecoration",
  "textDecorationStyle",
  "textDecorationOffset",
  "textDecorationThickness",
  "textDecorationColor",
  "textDecorationSkipInk",
  "hyperlink",
  "listOptions",
  "listSpacing",
  "indentation",
  "paragraphSpacing",
  "paragraphIndent",
  "textWrapStyle",
  "hangingPunctuation",
  "hangingList",
  "leadingTrim",
  "textAlignHorizontal",
  "textAlignVertical",
  "textTruncation",
  "maxLines",
  "autoRename",
];

export interface RefEntry {
  type: string;
  index: number;
  id?: string;
  name?: string;
  /** For pending nodes: the parent's type when the creating op declared one. */
  parentType?: string;
  /** For pending nodes: fills/strokes/effects/layoutGrids set earlier in this batch. */
  pendingFields?: Record<string, any>;
  /** For pending TEXT nodes: known character count from earlier ops in this batch. */
  pendingTextLength?: number;
  /** For pending INSTANCE nodes: the main component's id, when it already exists. */
  mainComponentId?: string;
  /** For pending INSTANCE nodes: the pending component ref/id created in this batch. */
  mainPendingKey?: string;
}

/** An entity created earlier in the preflight batch that the document does not know yet. */
export interface PendingEntity {
  kind: "PAGE" | "COLLECTION" | "VARIABLE" | "STYLE" | "COMPONENT" | "COMPONENT_SET";
  name: string;
  /** `$ref` when the creating op declared one, otherwise a synthetic id. */
  id: string;
  /** For variables: the name of the collection it belongs to, when known. */
  collectionName?: string;
  /** For variables: the variable type; for styles: the style kind (PAINT/TEXT/EFFECT/GRID). */
  resolvedType?: string;
}

/** Preflight-only view of a collection's modes, including earlier addMode/renameMode/removeMode ops. */
export interface ModeOverlay {
  pending: boolean;
  modes: { id: string; name?: string; isDefault: boolean }[];
}

export interface Ctx {
  api: PluginAPI;
  refs: Map<string, RefEntry>;
  fonts: Set<string>;
  allPagesLoaded: boolean;
  phase: "preflight" | "execute";
  pending: PendingEntity[];
  modeOverlays: Map<string, ModeOverlay>;
  /** Preflight-only: the current page after earlier setCurrentPage ops in this batch. */
  currentPageId?: string;
  /** Preflight-only: names set by earlier rename ops in this batch, keyed by `kind:id`. */
  renamed: Map<string, string>;
  /** Preflight-only: component properties added earlier in this batch, keyed by component/set id or pending id. */
  pendingProperties: Map<string, PendingProperty[]>;
}

export interface PendingProperty {
  name: string;
  type: string;
}

export function registerPending(ctx: Ctx, entity: PendingEntity): void {
  if (ctx.phase === "preflight") ctx.pending.push(entity);
}

export function setRefParentType(ctx: Ctx, ref: unknown, parentType: string | undefined): void {
  if (ctx.phase !== "preflight" || typeof ref !== "string" || !parentType) return;
  const entry = ctx.refs.get(ref);
  if (entry) entry.parentType = parentType;
}

/** Remember paint/effect/grid fields set on a pending node so later bindVariable ops can validate indexes. */
export function recordPendingNodeFields(ctx: Ctx, ref: unknown, fields: Record<string, any>): void {
  if (ctx.phase !== "preflight" || typeof ref !== "string") return;
  const key = ref.startsWith("$") ? ref.slice(1) : ref;
  const entry = ctx.refs.get(key);
  if (!entry) return;
  for (const k of ["fills", "strokes", "effects", "layoutGrids"]) {
    if (hasField(fields, k)) (entry.pendingFields ??= {})[k] = fields[k];
  }
  if (typeof fields.characters === "string") entry.pendingTextLength = fields.characters.length;
  else if (typeof fields.text === "string") entry.pendingTextLength = fields.text.length;
}

export function setPendingTextLength(ctx: Ctx, ref: unknown, length: number): void {
  if (ctx.phase !== "preflight" || typeof ref !== "string") return;
  const key = ref.startsWith("$") ? ref.slice(1) : ref;
  const entry = ctx.refs.get(key);
  if (entry) entry.pendingTextLength = length;
}

export function recordRename(ctx: Ctx, kind: string, id: string, name: string): void {
  if (ctx.phase === "preflight") ctx.renamed.set(`${kind}:${id}`, name);
}

export function effectiveName(ctx: Ctx, kind: string, id: string, fallback: string): string {
  return ctx.renamed.get(`${kind}:${id}`) ?? fallback;
}

/** Find the pending collection a reference points at (preflight only). */
export function pendingCollectionFor(ctx: Ctx, ref: unknown): PendingEntity | undefined {
  if (typeof ref !== "string" || !ref) return undefined;
  const cols = ctx.pending.filter((p) => p.kind === "COLLECTION");
  if (ref.startsWith("$")) return cols.find((p) => p.id === ref);
  return cols.find((p) => p.name === ref) ?? cols.find((p) => p.name.toLowerCase() === ref.toLowerCase());
}

export interface OpOutcome {
  id?: string;
  hash?: string;
  ref?: string;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function refName(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("$") ? value.slice(1) : undefined;
}

export function hasField(o: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

export function checkFields(o: Record<string, unknown>, allowed: Set<string>, what: string): void {
  for (const key of Object.keys(o)) {
    if (key === "op" || allowed.has(key)) continue;
    throw new Error(`Unknown field "${key}" for ${what}`);
  }
}

export function registerRef(ctx: Ctx, ref: unknown, type: string, index: number, id?: string, name?: string): void {
  if (typeof ref === "string") ctx.refs.set(ref, { type, index, id, ...(name !== undefined ? { name } : {}) });
}

/** A placeholder returned during preflight for a `$ref` whose op has not run yet. */
export function isPending(node: unknown): boolean {
  return !!node && typeof node === "object" && (node as any).__pendingRef === true;
}

/* ------------------------------------------------------------------ */
/* Document lookups                                                    */
/* ------------------------------------------------------------------ */

export async function ensureAllPages(ctx: Ctx): Promise<void> {
  if (ctx.allPagesLoaded) return;
  ctx.allPagesLoaded = true;
  try {
    await ctx.api.loadAllPagesAsync();
  } catch {
    /* the caller will report a missing node */
  }
}

export async function pageOf(node: BaseNode): Promise<PageNode | null> {
  try {
    let p: BaseNode | null = node;
    while (p && p.type !== "PAGE") p = p.parent;
    return (p as PageNode) ?? null;
  } catch {
    return null;
  }
}

export async function loadNode(ctx: Ctx, id: string): Promise<BaseNode | null> {
  let node: BaseNode | null = null;
  try {
    node = await ctx.api.getNodeByIdAsync(id);
  } catch {
    node = null;
  }
  if (node) {
    if (node.type === "PAGE") {
      try {
        await (node as PageNode).loadAsync();
      } catch {
        /* already loaded */
      }
      return node;
    }
    const page = await pageOf(node);
    if (page) {
      try {
        await page.loadAsync();
      } catch {
        /* already loaded */
      }
      return node;
    }
  }
  await ensureAllPages(ctx);
  try {
    node = await ctx.api.getNodeByIdAsync(id);
  } catch {
    return null;
  }
  if (node && node.type === "PAGE") {
    try {
      await (node as PageNode).loadAsync();
    } catch {
      /* already loaded */
    }
  }
  return node;
}

export function findPage(ctx: Ctx, name: string): PageNode {
  const pages = ctx.api.root.children.filter((p): p is PageNode => p.type === "PAGE");
  const nameOf = (p: PageNode) => effectiveName(ctx, "node", p.id, p.name);
  const hit = pages.find((p) => nameOf(p) === name) ?? pages.find((p) => nameOf(p).toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  if (ctx.phase === "preflight") {
    const pendingPages = ctx.pending.filter((p) => p.kind === "PAGE");
    const p = pendingPages.find((x) => x.name === name) ?? pendingPages.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (p) return { id: p.id, type: "PAGE", name: p.name, __pendingRef: true } as unknown as PageNode;
  }
  throw new Error(`No page "${name}". Pages: ${pages.map(nameOf).join(", ")}`);
}

export async function parentTypeOf(node: BaseNode): Promise<string | undefined> {
  try {
    return node.parent ? node.parent.type : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveNodeRef(ctx: Ctx, value: unknown, field: string): Promise<BaseNode> {
  if (typeof value !== "string" || !value) throw new Error(`${field} must be a node id or $ref`);
  const r = refName(value);
  if (r !== undefined) {
    const entry = ctx.refs.get(r);
    if (!entry) throw new Error(`Unknown ref "${value}" (refs must be defined by an earlier op)`);
    if (NON_NODE_REF_TYPES.has(entry.type)) throw new Error(`"${value}" is not a node (${entry.type})`);
    if (!entry.id) {
      if (ctx.phase === "preflight") return { id: value, type: entry.type, __pendingRef: true } as unknown as BaseNode;
      throw new Error(`Ref "${value}" was not created`);
    }
    const node = await loadNode(ctx, entry.id);
    if (!node) throw new Error(`Node ${entry.id} (${value}) no longer exists`);
    return node;
  }
  const node = await loadNode(ctx, value);
  if (!node) throw new Error(`Node ${value} not found`);
  return node;
}

export async function resolveParent(ctx: Ctx, value: unknown): Promise<BaseNode> {
  if (typeof value !== "string" || !value) throw new Error("parent is required (node id, page id, $ref or page:Name)");
  if (value.startsWith("page:")) {
    const page = findPage(ctx, value.slice("page:".length));
    if (!isPending(page)) await page.loadAsync();
    return page;
  }
  const r = refName(value);
  if (r !== undefined && ctx.phase === "preflight") {
    const entry = ctx.refs.get(r);
    if (!entry) throw new Error(`Unknown ref "${value}" (refs must be defined by an earlier op)`);
    if (!CONTAINER_NODE_TYPES.has(entry.type)) throw new Error(`Node created by "${value}" (${entry.type}) cannot contain children`);
    if (!entry.id) return { id: value, type: entry.type, __pendingRef: true } as unknown as BaseNode;
  }
  const node = await resolveNodeRef(ctx, value, "parent");
  if (node.type === "PAGE") {
    await (node as PageNode).loadAsync();
    return node;
  }
  if (!CONTAINER_NODE_TYPES.has(node.type)) throw new Error(`Node ${node.id} (${node.type}) cannot contain children`);
  return node;
}

/** Resolve a `page:Name`, page id or `$ref` to a PageNode. */
export async function resolvePageRef(ctx: Ctx, value: unknown, field = "id"): Promise<PageNode> {
  if (typeof value === "string" && value.startsWith("page:")) return findPage(ctx, value.slice("page:".length));
  const node = await resolveNodeRef(ctx, value, field);
  if (node.type !== "PAGE") throw new Error(`${field} must be a PAGE node (got ${node.type})`);
  return node as PageNode;
}

/* ------------------------------------------------------------------ */
/* Fonts                                                               */
/* ------------------------------------------------------------------ */

function fontKey(f: any): string {
  return `${f.family}\u0000${f.style ?? ""}\u0000${JSON.stringify(f.variationSettings ?? {})}`;
}

export async function ensureFont(ctx: Ctx, font: any): Promise<void> {
  if (!isObject(font) || typeof font.family !== "string" || !font.family) {
    throw new Error('fontName must be an object with a family string, e.g. { "family": "Inter", "style": "Regular" }');
  }
  if (font.style !== undefined && typeof font.style !== "string") throw new Error("fontName.style must be a string");
  if (font.variationSettings !== undefined && !isObject(font.variationSettings)) throw new Error("fontName.variationSettings must be an object of numbers");
  const key = fontKey(font);
  if (ctx.fonts.has(key)) return;
  try {
    await ctx.api.loadFontAsync(font as FontName);
  } catch (e) {
    throw new Error(`Could not load font "${font.family}${font.style ? " " + font.style : ""}": ${errMsg(e)}`);
  }
  ctx.fonts.add(key);
}

export async function loadNodeFonts(ctx: Ctx, node: TextNode): Promise<void> {
  const fonts: any[] = [];
  try {
    const fn = (node as any).fontName;
    if (fn && fn !== ctx.api.mixed) fonts.push(fn);
  } catch {
    /* mixed or unavailable */
  }
  try {
    const segs = node.getStyledTextSegments(["fontName"]);
    for (const s of segs) if (s.fontName) fonts.push(s.fontName);
  } catch {
    /* node without segments */
  }
  for (const f of fonts) await ensureFont(ctx, f);
}

async function loadTextStyleFont(ctx: Ctx, styleId: unknown): Promise<void> {
  if (typeof styleId !== "string" || !styleId) return;
  try {
    const s = await ctx.api.getStyleByIdAsync(styleId);
    if (s && s.type === "TEXT" && s.fontName) await ensureFont(ctx, s.fontName);
  } catch {
    /* unknown style id: Figma reports it when the style is applied */
  }
}

/** Check that a style id referenced by `textStyleId`/`fillStyleId` exists with the right type (preflight only). */
export async function checkStyleRef(ctx: Ctx, id: unknown, kind: StyleKind, label: string): Promise<void> {
  if (typeof id !== "string" || !id || ctx.phase !== "preflight") return;
  let s: BaseStyle | null = null;
  try {
    s = await ctx.api.getStyleByIdAsync(id);
  } catch {
    s = null;
  }
  if (!s) throw new Error(`${label}: style ${id} not found`);
  if (s.type !== kind) throw new Error(`${label}: style ${id} is ${s.type}, not ${kind}`);
}

export async function preflightTextFonts(ctx: Ctx, fields: Record<string, any>, node: TextNode | null): Promise<void> {
  if (node) await loadNodeFonts(ctx, node);
  if (hasField(fields, "fontName")) {
    if (!isObject(fields.fontName)) throw new Error("fontName must be an object { family, style? }");
    await ensureFont(ctx, fields.fontName);
  }
  await checkStyleRef(ctx, fields.textStyleId, "TEXT", "textStyleId");
  await checkStyleRef(ctx, fields.fillStyleId, "PAINT", "fillStyleId");
  await loadTextStyleFont(ctx, fields.textStyleId);
  if (Array.isArray(fields.runs)) {
    for (const run of fields.runs) {
      if (!isObject(run)) continue;
      if (hasField(run, "fontName")) {
        if (!isObject(run.fontName)) throw new Error("runs[].fontName must be an object { family, style? }");
        await ensureFont(ctx, run.fontName);
      }
      await checkStyleRef(ctx, run.textStyleId, "TEXT", "runs[].textStyleId");
      await checkStyleRef(ctx, run.fillStyleId, "PAINT", "runs[].fillStyleId");
      await loadTextStyleFont(ctx, run.textStyleId);
    }
  }
  if (Array.isArray(fields.rangeStyles)) {
    for (const rs of fields.rangeStyles) {
      if (!isObject(rs)) continue;
      if (hasField(rs, "fontName")) {
        if (!isObject(rs.fontName)) throw new Error("rangeStyles[].fontName must be an object { family, style? }");
        await ensureFont(ctx, rs.fontName);
      }
      await checkStyleRef(ctx, rs.textStyleId, "TEXT", "rangeStyles[].textStyleId");
      await checkStyleRef(ctx, rs.fillStyleId, "PAINT", "rangeStyles[].fillStyleId");
      await loadTextStyleFont(ctx, rs.textStyleId);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Variables, styles, component properties                             */
/* ------------------------------------------------------------------ */

export function parseHexColor(value: string): { r: number; g: number; b: number; a: number } | undefined {
  const m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(value.trim());
  if (!m) return undefined;
  const h = m[1]!;
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
    a: m[2] !== undefined ? parseInt(m[2], 16) / 255 : 1,
  };
}

/** Every `Collection/Name` split of a variable reference: both sides may themselves contain "/". */
function variableRefSplits(ref: string): { collection: string; name: string }[] {
  const out: { collection: string; name: string }[] = [];
  for (let i = ref.indexOf("/"); i !== -1; i = ref.indexOf("/", i + 1)) {
    out.push({ collection: ref.slice(0, i), name: ref.slice(i + 1) });
  }
  return out;
}

export function pendingVariableFor(ctx: Ctx, ref: unknown): PendingEntity | undefined {
  if (typeof ref !== "string" || !ref) return undefined;
  const vars = ctx.pending.filter((p) => p.kind === "VARIABLE");
  if (ref.startsWith("$")) return vars.find((p) => p.id === ref);
  if (ref.includes("/")) {
    const splits = variableRefSplits(ref);
    for (const fold of [false, true]) {
      const eq = (a: string, b: string) => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);
      const hits: PendingEntity[] = [];
      for (const { collection: cname, name: vname } of splits) {
        for (const p of vars) if (p.collectionName && eq(p.collectionName, cname) && eq(p.name, vname)) hits.push(p);
      }
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return undefined;
    }
  }
  return vars.find((p) => p.name === ref) ?? vars.find((p) => p.name.toLowerCase() === ref.toLowerCase());
}

/** Resolved type of a variable reference (local, pending in this batch, or library), when known in preflight. */
export async function resolveVariableType(ctx: Ctx, ref: unknown): Promise<string | undefined> {
  if (typeof ref !== "string" || !ref) return undefined;
  if (ref.startsWith("$")) {
    const entry = ctx.refs.get(ref.slice(1));
    if (!entry) return undefined;
    if (ctx.phase === "preflight") return pendingVariableFor(ctx, ref)?.resolvedType;
    if (!entry.id) return undefined;
    const v = await ctx.api.variables.getVariableByIdAsync(entry.id);
    return v?.resolvedType;
  }
  const v = await resolveVariable(ctx, ref, "variable");
  if (v) return v.resolvedType;
  if (ctx.phase === "preflight") return pendingVariableFor(ctx, ref)?.resolvedType;
  return undefined;
}

const TEXT_FIELD_VARIABLE_TYPES: Record<string, string> = {
  fontFamily: "STRING",
  fontStyle: "STRING",
  fontSize: "FLOAT",
  fontWeight: "FLOAT",
  letterSpacing: "FLOAT",
  lineHeight: "FLOAT",
  paragraphSpacing: "FLOAT",
  paragraphIndent: "FLOAT",
};

const NODE_FIELD_VARIABLE_TYPES: Record<string, string> = {
  characters: "STRING",
  visible: "BOOLEAN",
  width: "FLOAT",
  height: "FLOAT",
  minWidth: "FLOAT",
  maxWidth: "FLOAT",
  minHeight: "FLOAT",
  maxHeight: "FLOAT",
  itemSpacing: "FLOAT",
  paddingLeft: "FLOAT",
  paddingRight: "FLOAT",
  paddingTop: "FLOAT",
  paddingBottom: "FLOAT",
  cornerRadius: "FLOAT",
  topLeftRadius: "FLOAT",
  topRightRadius: "FLOAT",
  bottomLeftRadius: "FLOAT",
  bottomRightRadius: "FLOAT",
  counterAxisSpacing: "FLOAT",
  strokeWeight: "FLOAT",
  strokeTopWeight: "FLOAT",
  strokeRightWeight: "FLOAT",
  strokeBottomWeight: "FLOAT",
  strokeLeftWeight: "FLOAT",
  opacity: "FLOAT",
  gridRowGap: "FLOAT",
  gridColumnGap: "FLOAT",
};

/** Variable type a bindVariable field / text-style binding expects, when known. */
export function bindFieldVariableType(field: string): string | undefined {
  if (hasField(NODE_FIELD_VARIABLE_TYPES, field)) return NODE_FIELD_VARIABLE_TYPES[field];
  if (hasField(TEXT_FIELD_VARIABLE_TYPES, field)) return TEXT_FIELD_VARIABLE_TYPES[field];
  if (/^(?:fills|strokes)\.\d+\.color$/.test(field) || /^effects\.\d+\.color$/.test(field)) return "COLOR";
  if (/^effects\.\d+\.(radius|spread|offsetX|offsetY)$/.test(field)) return "FLOAT";
  if (/^layoutGrids\.\d+\.(sectionSize|count|offset|gutterSize)$/.test(field)) return "FLOAT";
  if (field.startsWith("textRange.")) return TEXT_FIELD_VARIABLE_TYPES[field.slice("textRange.".length)];
  return undefined;
}

export async function resolveVariable(ctx: Ctx, ref: unknown, field = "variable"): Promise<Variable> {
  if (typeof ref !== "string" || !ref) throw new Error(`${field} must be a variable id, key, "Collection/Name", name or $ref`);
  if (ref.startsWith("$")) {
    const entry = ctx.refs.get(ref.slice(1));
    if (!entry) throw new Error(`Unknown ref "${ref}" (refs must be defined by an earlier op)`);
    if (entry.type !== "VARIABLE") throw new Error(`"${ref}" is not a variable (${entry.type})`);
    if (ctx.phase === "preflight") return undefined as unknown as Variable;
    if (!entry.id) throw new Error(`Ref "${ref}" was not created`);
    const v = await ctx.api.variables.getVariableByIdAsync(entry.id);
    if (!v) throw new Error(`Variable ${entry.id} (${ref}) not found`);
    return v;
  }
  const byId = await ctx.api.variables.getVariableByIdAsync(ref);
  if (byId) return byId;
  if (ctx.phase === "execute") {
    try {
      const byKey = await ctx.api.variables.importVariableByKeyAsync(ref);
      if (byKey) return byKey;
    } catch {
      /* not a library key */
    }
  }
  const locals = await ctx.api.variables.getLocalVariablesAsync();
  const varName = (v: Variable) => effectiveName(ctx, "variable", v.id, v.name);
  const colName = (c: VariableCollection) => effectiveName(ctx, "collection", c.id, c.name);
  if (ref.includes("/")) {
    const collections = await ctx.api.variables.getLocalVariableCollectionsAsync();
    const splits = variableRefSplits(ref);
    for (const fold of [false, true]) {
      const eq = (a: string, b: string) => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);
      const hits: Variable[] = [];
      for (const { collection: cname, name: vname } of splits) {
        for (const c of collections) {
          if (!eq(colName(c), cname)) continue;
          for (const v of locals) {
            if (v.variableCollectionId === c.id && eq(varName(v), vname)) hits.push(v);
          }
        }
      }
      if (hits.length === 1) return hits[0]!;
      if (hits.length > 1) throw new Error(`Multiple variables match "${ref}" (${hits.map((v) => v.id).join(", ")})`);
    }
    if (ctx.phase === "preflight") {
      for (const fold of [false, true]) {
        const eq = (a: string, b: string) => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);
        const hits: PendingEntity[] = [];
        for (const { collection: cname, name: vname } of splits) {
          for (const p of ctx.pending) {
            if (p.kind === "VARIABLE" && p.collectionName && eq(p.collectionName, cname) && eq(p.name, vname)) hits.push(p);
          }
        }
        if (hits.length === 1) return undefined as unknown as Variable;
        if (hits.length > 1) throw new Error(`Multiple variables match "${ref}" (${hits.map((p) => p.id).join(", ")})`);
      }
    }
  }
  const exact = locals.filter((v) => varName(v) === ref);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new Error(`Multiple variables named "${ref}" (${exact.map((v) => v.id).join(", ")}); use "Collection/Name" or an id`);
  if (ctx.phase === "preflight") {
    const exactP = ctx.pending.filter((p) => p.kind === "VARIABLE" && p.name === ref);
    if (exactP.length === 1) return undefined as unknown as Variable;
    if (exactP.length > 1) throw new Error(`Multiple variables named "${ref}"; use "Collection/Name" or an id`);
  }
  const ci = locals.filter((v) => varName(v).toLowerCase() === ref.toLowerCase());
  if (ci.length === 1) return ci[0]!;
  if (ctx.phase === "preflight") {
    const ciP = ctx.pending.filter((p) => p.kind === "VARIABLE" && p.name.toLowerCase() === ref.toLowerCase());
    if (ciP.length === 1) return undefined as unknown as Variable;
  }
  // Library keys are long opaque tokens that can only be resolved by importing (execute only).
  if (ctx.phase === "preflight" && /^[A-Za-z0-9_-]{20,}$/.test(ref)) return undefined as unknown as Variable;
  throw new Error(`No variable "${ref}". Pass an id, library key, "Collection/Name" or a unique name.`);
}

export async function resolveCollection(ctx: Ctx, ref: unknown, field = "collection"): Promise<VariableCollection> {
  if (typeof ref !== "string" || !ref) throw new Error(`${field} must be a collection id, name or $ref`);
  if (ref.startsWith("$")) {
    const entry = ctx.refs.get(ref.slice(1));
    if (!entry) throw new Error(`Unknown ref "${ref}" (refs must be defined by an earlier op)`);
    if (entry.type !== "COLLECTION") throw new Error(`"${ref}" is not a variable collection (${entry.type})`);
    if (ctx.phase === "preflight") return undefined as unknown as VariableCollection;
    if (!entry.id) throw new Error(`Ref "${ref}" was not created`);
    const c = await ctx.api.variables.getVariableCollectionByIdAsync(entry.id);
    if (!c) throw new Error(`Variable collection ${entry.id} (${ref}) not found`);
    return c;
  }
  const byId = await ctx.api.variables.getVariableCollectionByIdAsync(ref);
  if (byId) return byId;
  const all = await ctx.api.variables.getLocalVariableCollectionsAsync();
  const cname = (c: VariableCollection) => effectiveName(ctx, "collection", c.id, c.name);
  const exact = all.find((c) => cname(c) === ref);
  if (exact) return exact;
  const pendingCols = ctx.phase === "preflight" ? ctx.pending.filter((p) => p.kind === "COLLECTION") : [];
  const pendingExact = pendingCols.filter((c) => c.name === ref);
  if (pendingExact.length === 1) return undefined as unknown as VariableCollection;
  if (pendingExact.length > 1) throw new Error(`Multiple variable collections named "${ref}"`);
  const ci = all.filter((c) => cname(c).toLowerCase() === ref.toLowerCase());
  if (ci.length === 1) return ci[0]!;
  if (ci.length > 1) throw new Error(`Multiple variable collections named "${ref}": ${ci.map((c) => c.id).join(", ")}`);
  const pendingCi = pendingCols.filter((c) => c.name.toLowerCase() === ref.toLowerCase());
  if (pendingCi.length === 1) return undefined as unknown as VariableCollection;
  if (pendingCi.length > 1) throw new Error(`Multiple variable collections named "${ref}"`);
  const names = [...all.map(cname), ...pendingCols.map((c) => c.name)];
  throw new Error(`No variable collection "${ref}". Collections: ${names.join(", ") || "(none)"}`);
}

export function resolveModeId(collection: VariableCollection, mode: unknown): string {
  if (typeof mode !== "string" || !mode) throw new Error("mode must be a mode id or name");
  if (mode === "default") return collection.defaultModeId;
  const byId = collection.modes.find((m) => m.modeId === mode);
  if (byId) return byId.modeId;
  const exact = collection.modes.find((m) => m.name === mode);
  if (exact) return exact.modeId;
  const ci = collection.modes.filter((m) => m.name.toLowerCase() === mode.toLowerCase());
  if (ci.length === 1) return ci[0]!.modeId;
  throw new Error(`No mode "${mode}" in collection "${collection.name}". Modes: ${collection.modes.map((m) => m.name).join(", ")}`);
}

export async function resolveStyle(ctx: Ctx, ref: unknown, kind?: StyleKind, field = "style"): Promise<BaseStyle> {
  if (typeof ref !== "string" || !ref) throw new Error(`${field} must be a style id, local name or $ref`);
  if (ref.startsWith("$")) {
    const entry = ctx.refs.get(ref.slice(1));
    if (!entry) throw new Error(`Unknown ref "${ref}" (refs must be defined by an earlier op)`);
    if (kind && entry.type !== `STYLE_${kind}`) throw new Error(`"${ref}" is ${entry.type}, not a ${kind} style`);
    if (!kind && !entry.type.startsWith("STYLE_")) throw new Error(`"${ref}" is not a style (${entry.type})`);
    if (ctx.phase === "preflight") return undefined as unknown as BaseStyle;
    if (!entry.id) throw new Error(`Ref "${ref}" was not created`);
    const s = await ctx.api.getStyleByIdAsync(entry.id);
    if (!s) throw new Error(`Style ${entry.id} (${ref}) not found`);
    return s;
  }
  const byId = await ctx.api.getStyleByIdAsync(ref);
  if (byId) {
    if (kind && byId.type !== kind) throw new Error(`Style ${byId.id} is ${byId.type}, not ${kind}`);
    return byId;
  }
  const lists: [StyleKind, () => Promise<BaseStyle[]>][] = [
    ["PAINT", () => ctx.api.getLocalPaintStylesAsync()],
    ["TEXT", () => ctx.api.getLocalTextStylesAsync()],
    ["EFFECT", () => ctx.api.getLocalEffectStylesAsync()],
    ["GRID", () => ctx.api.getLocalGridStylesAsync()],
  ];
  const candidates: BaseStyle[] = [];
  for (const [k, load] of lists) {
    if (kind && k !== kind) continue;
    for (const s of await load()) if (effectiveName(ctx, "style", s.id, s.name) === ref) candidates.push(s);
  }
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) throw new Error(`Multiple styles named "${ref}" (${candidates.map((s) => `${s.type}:${s.id}`).join(", ")}); pass an id or type`);
  const pendingPlaceholder = (p: PendingEntity) =>
    ({ id: "$" + ref, type: kind ?? (p.resolvedType as StyleKind), __pendingRef: true }) as unknown as BaseStyle;
  if (ctx.phase === "preflight") {
    const pendingStyles = ctx.pending.filter((p) => p.kind === "STYLE" && (!kind || p.resolvedType === kind));
    const pe = pendingStyles.filter((p) => p.name === ref);
    if (pe.length === 1) return pendingPlaceholder(pe[0]!);
    if (pe.length > 1) throw new Error(`Multiple styles named "${ref}"; pass an id or type`);
  }
  const ci: BaseStyle[] = [];
  for (const [k, load] of lists) {
    if (kind && k !== kind) continue;
    for (const s of await load()) if (effectiveName(ctx, "style", s.id, s.name).toLowerCase() === ref.toLowerCase()) ci.push(s);
  }
  if (ci.length === 1) return ci[0]!;
  if (ctx.phase === "preflight") {
    const pendingStyles = ctx.pending.filter((p) => p.kind === "STYLE" && (!kind || p.resolvedType === kind));
    const pci = pendingStyles.filter((p) => p.name.toLowerCase() === ref.toLowerCase());
    if (pci.length === 1) return pendingPlaceholder(pci[0]!);
  }
  throw new Error(`No ${kind ? kind + " " : ""}style "${ref}".`);
}

export async function resolveStyleKey(ctx: Ctx, key: string, kind?: StyleKind): Promise<BaseStyle> {
  // Importing a library style writes to the file, so preflight only checks the shape.
  if (ctx.phase === "preflight") return { id: `$key:${key}`, type: kind ?? "PAINT", __pendingRef: true } as unknown as BaseStyle;
  const s = await ctx.api.importStyleByKeyAsync(key);
  if (!s) throw new Error(`No library style with key "${key}"`);
  if (kind && s.type !== kind) throw new Error(`Library style "${key}" is ${s.type}, not ${kind}`);
  return s;
}

export async function propertyOwnerOf(node: BaseNode): Promise<BaseNode | undefined> {
  let p: BaseNode | null = node;
  while (p) {
    if (p.type === "COMPONENT_SET") return p;
    if (p.type === "COMPONENT") return p.parent && p.parent.type === "COMPONENT_SET" ? p.parent : p;
    if (p.type === "INSTANCE") {
      try {
        const main = await (p as InstanceNode).getMainComponentAsync();
        if (main) return main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main;
      } catch {
        /* remote or detached */
      }
      return undefined;
    }
    if (p.type === "PAGE" || p.type === "DOCUMENT") return undefined;
    try {
      p = p.parent;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function propertyDefinitionsOf(owner: BaseNode | undefined): Record<string, any> | undefined {
  if (!owner) return undefined;
  if (owner.type === "COMPONENT_SET" || owner.type === "COMPONENT") {
    try {
      return (owner as any).componentPropertyDefinitions;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function resolvePropertyName(ctx: Ctx, owner: BaseNode | undefined, name: string): string {
  if (name.startsWith("$")) {
    const entry = ctx.refs.get(name.slice(1));
    if (!entry) throw new Error(`Unknown ref "${name}" (refs must be defined by an earlier op)`);
    if (entry.type !== "PROPERTY") throw new Error(`"${name}" is not a component property (${entry.type})`);
    if (ctx.phase === "execute") {
      if (!entry.id) throw new Error(`Ref "${name}" was not created`);
      return entry.id;
    }
    return entry.id ?? entry.name ?? name;
  }
  const defs = propertyDefinitionsOf(owner);
  if (defs) {
    if (Object.prototype.hasOwnProperty.call(defs, name)) return name;
    const matches = Object.keys(defs).filter((k) => k.split("#")[0] === name);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`Ambiguous component property "${name}": ${matches.join(", ")}`);
    if (owner && (ctx.pendingProperties.get(owner.id) ?? []).some((p) => p.name === name)) return name;
    throw new Error(`No component property "${name}". Properties: ${Object.keys(defs).join(", ") || "(none)"}`);
  }
  return name;
}

/* ------------------------------------------------------------------ */
/* Reactions                                                           */
/* ------------------------------------------------------------------ */

export const NON_NODE_REF_TYPES = new Set(["COLLECTION", "VARIABLE", "STYLE_PAINT", "STYLE_TEXT", "STYLE_EFFECT", "STYLE_GRID", "IMAGE", "PROPERTY", "MODE"]);

export function resolveReactions(ctx: Ctx, reactions: unknown): Reaction[] {
  if (!Array.isArray(reactions)) throw new Error("reactions must be an array");
  const resolveAction = (a: any): any => {
    if (!isObject(a)) return a;
    const out: any = { ...a };
    if (typeof out.destinationId === "string" && out.destinationId.startsWith("$")) {
      const entry = ctx.refs.get(out.destinationId.slice(1));
      if (!entry) throw new Error(`Unknown ref "${out.destinationId}" (refs must be defined by an earlier op)`);
      if (NON_NODE_REF_TYPES.has(entry.type)) throw new Error(`Reaction destinationId "${out.destinationId}" is not a node (${entry.type})`);
      if (ctx.phase === "execute") {
        if (!entry.id) throw new Error(`Ref "${out.destinationId}" was not created`);
        out.destinationId = entry.id;
      }
    }
    if (Array.isArray(out.conditionalBlocks)) {
      out.conditionalBlocks = out.conditionalBlocks.map((b: any) => (isObject(b) && Array.isArray(b.actions) ? { ...b, actions: b.actions.map(resolveAction) } : b));
    }
    return out;
  };
  return reactions.map((r: any) => {
    if (!isObject(r)) throw new Error("each reaction must be an object");
    const out: any = { ...r };
    if (out.action) out.action = resolveAction(out.action);
    if (Array.isArray(out.actions)) out.actions = out.actions.map(resolveAction);
    return out as Reaction;
  });
}

export async function validateReactions(ctx: Ctx, reactions: unknown): Promise<void> {
  if (!Array.isArray(reactions)) throw new Error("reactions must be an array");
  const checkAction = async (a: any, path: string): Promise<void> => {
    if (!isObject(a)) throw new Error(`${path} must be an object`);
    if (typeof a.type !== "string") throw new Error(`${path}.type is required`);
    if (typeof a.destinationId === "string") {
      if (a.destinationId.startsWith("$")) {
        const entry = ctx.refs.get(a.destinationId.slice(1));
        if (!entry) throw new Error(`Unknown ref "${a.destinationId}" (refs must be defined by an earlier op)`);
        if (NON_NODE_REF_TYPES.has(entry.type)) throw new Error(`${path}.destinationId "${a.destinationId}" is not a node (${entry.type})`);
      } else if (ctx.phase === "preflight") {
        const n = await loadNode(ctx, a.destinationId);
        if (!n) throw new Error(`${path}.destinationId node ${a.destinationId} not found`);
      }
    }
    if (Array.isArray(a.conditionalBlocks)) {
      for (let i = 0; i < a.conditionalBlocks.length; i++) {
        const b = a.conditionalBlocks[i];
        if (isObject(b) && Array.isArray(b.actions)) {
          for (let j = 0; j < b.actions.length; j++) await checkAction(b.actions[j], `${path}.conditionalBlocks[${i}].actions[${j}]`);
        }
      }
    }
  };
  for (let i = 0; i < reactions.length; i++) {
    const r = reactions[i];
    if (!isObject(r)) throw new Error(`reactions[${i}] must be an object`);
    // Figma rejects the legacy single `action` field at runtime; require `actions`.
    if (r.action !== undefined) throw new Error(`reactions[${i}]: use "actions": [...] instead of the deprecated "action" field`);
    if (!Array.isArray(r.actions)) throw new Error(`reactions[${i}] needs an actions array`);
    for (let j = 0; j < r.actions.length; j++) await checkAction(r.actions[j], `reactions[${i}].actions[${j}]`);
  }
}

/* ------------------------------------------------------------------ */
/* Paints, effects, images, shaders                                    */
/* ------------------------------------------------------------------ */

function stripDataUrl(s: string): string {
  const i = s.indexOf(",");
  return s.startsWith("data:") && i >= 0 ? s.slice(i + 1) : s;
}

export async function preflightImageHash(ctx: Ctx, hash: string, label: string): Promise<void> {
  if (typeof ctx.api.getImageByHash !== "function") return;
  if (!ctx.api.getImageByHash(hash)) throw new Error(`${label}: image ${hash} not found`);
}

/** Validate refs, variables and image hashes inside paints (preflight; CLI already checked ref order). */
export async function validatePaintRefs(ctx: Ctx, paints: unknown, label = "paints"): Promise<void> {
  if (!Array.isArray(paints)) throw new Error(`${label} must be an array`);
  for (let i = 0; i < paints.length; i++) {
    const p = paints[i];
    if (!isObject(p)) throw new Error(`${label}[${i}] must be an object`);
    if (p.variable !== undefined && p.variable !== null) {
      if (typeof p.variable !== "string") throw new Error(`${label}[${i}].variable must be a variable reference or null`);
      if (p.type !== undefined && p.type !== "SOLID") throw new Error(`${label}[${i}]: paint-level variable binding is only supported on SOLID paints`);
      if (p.variable.startsWith("$")) {
        const entry = ctx.refs.get(p.variable.slice(1));
        if (!entry) throw new Error(`${label}[${i}].variable: unknown ref "${p.variable}"`);
        if (entry.type !== "VARIABLE") throw new Error(`${label}[${i}].variable "${p.variable}" is not a variable (${entry.type})`);
      } else {
        await resolveVariable(ctx, p.variable, `${label}[${i}].variable`);
      }
      const variableType = await resolveVariableType(ctx, p.variable);
      if (variableType && variableType !== "COLOR") throw new Error(`${label}[${i}].variable must be a COLOR variable (got ${variableType})`);
    }
    if (typeof p.image === "string") {
      if (p.image.startsWith("$")) {
        const entry = ctx.refs.get(p.image.slice(1));
        if (!entry) throw new Error(`${label}[${i}].image: unknown ref "${p.image}"`);
        if (entry.type !== "IMAGE") throw new Error(`${label}[${i}].image "${p.image}" is not an uploaded image (${entry.type})`);
      } else {
        await preflightImageHash(ctx, p.image, `${label}[${i}].image`);
      }
    }
    if (typeof p.imageHash === "string") await preflightImageHash(ctx, p.imageHash, `${label}[${i}].imageHash`);
    if (typeof p.base64 === "string") {
      try {
        ctx.api.base64Decode(stripDataUrl(p.base64));
      } catch {
        throw new Error(`${label}[${i}].base64 is not valid base64`);
      }
    }
  }
}

async function prepareShader(ctx: Ctx, target: any, label: string): Promise<void> {
  let id: string | undefined = typeof target.id === "string" ? target.id : typeof target.shaderId === "string" ? target.shaderId : undefined;
  const shaderName = typeof target.shaderName === "string" ? target.shaderName : undefined;
  delete target.shaderId;
  delete target.shaderName;
  const api = ctx.api as any;
  if (typeof api.listAvailableShaders === "function") {
    let shaders: any[] | undefined;
    try {
      shaders = await api.listAvailableShaders();
    } catch {
      /* shaders unavailable in this editor */
    }
    const hit = shaders?.find((s: any) => (id && s.id === id) || (shaderName && s.name === shaderName));
    if (hit) {
      id = hit.id;
      if (ctx.phase === "execute" && !hit.imported && typeof api.importShaderById === "function") await api.importShaderById(hit.id);
    }
  }
  if (!id) throw new Error(`${label}: SHADER needs id (or shaderName of an available shader)`);
  target.id = id;
}

/** Validate SHADER paints in preflight without importing anything. */
export async function preflightShaderPaints(ctx: Ctx, paints: unknown, label = "paints"): Promise<void> {
  if (!Array.isArray(paints)) return;
  for (let i = 0; i < paints.length; i++) {
    const p = paints[i];
    if (isObject(p) && p.type === "SHADER") await prepareShader(ctx, { ...p }, `${label}[${i}]`);
  }
}

export async function preparePaints(ctx: Ctx, paints: unknown, label = "paints"): Promise<Paint[]> {
  if (!Array.isArray(paints)) throw new Error(`${label} must be an array`);
  const out: Paint[] = [];
  for (let i = 0; i < paints.length; i++) {
    const raw = paints[i];
    if (!isObject(raw)) throw new Error(`${label}[${i}] must be an object`);
    const paint: any = { ...raw };
    if (hasField(paint, "variable")) {
      const ref = paint.variable;
      delete paint.variable;
      if (!paint.type) {
        paint.type = "SOLID";
        paint.color = { r: 0, g: 0, b: 0 };
        if (paint.visible === undefined) paint.visible = true;
        if (paint.opacity === undefined) paint.opacity = 1;
        if (paint.blendMode === undefined) paint.blendMode = "NORMAL";
      }
      if (paint.type !== "SOLID") throw new Error(`${label}[${i}]: paint-level variable binding is only supported on SOLID paints`);
      let variable: Variable | null = null;
      if (ref !== null) variable = await resolveVariable(ctx, ref, `${label}[${i}].variable`);
      out.push(ctx.phase === "execute" ? ctx.api.variables.setBoundVariableForPaint(paint as SolidPaint, "color", variable) : paint);
      continue;
    }
    if (paint.type === "IMAGE") {
      if (typeof paint.base64 === "string") {
        const img = ctx.api.createImage(ctx.api.base64Decode(stripDataUrl(paint.base64)));
        paint.imageHash = img.hash;
        delete paint.base64;
      } else if (typeof paint.image === "string") {
        if (paint.image.startsWith("$")) {
          const entry = ctx.refs.get(paint.image.slice(1));
          if (!entry) throw new Error(`${label}[${i}].image: unknown ref "${paint.image}"`);
          if (entry.type !== "IMAGE") throw new Error(`${label}[${i}].image "${paint.image}" is not an uploaded image (${entry.type})`);
          if (ctx.phase === "execute") {
            if (!entry.id) throw new Error(`Ref "${paint.image}" was not created`);
            paint.imageHash = entry.id;
          }
        } else {
          paint.imageHash = paint.image;
        }
        delete paint.image;
      } else if (paint.imageHash === undefined) {
        throw new Error(`${label}[${i}]: IMAGE paint needs image, imageHash, base64 or path`);
      }
      if (!paint.scaleMode) paint.scaleMode = "FILL";
      if (!["FILL", "FIT", "CROP", "TILE"].includes(paint.scaleMode)) throw new Error(`${label}[${i}].scaleMode must be FILL, FIT, CROP or TILE`);
    }
    if (paint.type === "SHADER") await prepareShader(ctx, paint, `${label}[${i}]`);
    out.push(paint as Paint);
  }
  return out;
}

export async function prepareEffects(ctx: Ctx, effects: unknown, label = "effects"): Promise<Effect[]> {
  if (!Array.isArray(effects)) throw new Error(`${label} must be an array`);
  const out: Effect[] = [];
  for (let i = 0; i < effects.length; i++) {
    const raw = effects[i];
    if (!isObject(raw)) throw new Error(`${label}[${i}] must be an object`);
    if (typeof raw.type !== "string" || !(EFFECT_TYPES as readonly string[]).includes(raw.type)) {
      throw new Error(`${label}[${i}].type must be one of: ${EFFECT_TYPES.join(", ")}`);
    }
    const e: any = { ...raw };
    if (e.type === "SHADER") {
      await prepareShader(ctx, e, `${label}[${i}]`);
      out.push(e);
      continue;
    }
    out.push(e as Effect);
  }
  return out;
}

export function validateLayoutGrids(grids: unknown, label = "layoutGrids"): void {
  if (!Array.isArray(grids)) throw new Error(`${label} must be an array`);
  grids.forEach((raw, i) => {
    const path = `${label}[${i}]`;
    if (!isObject(raw)) throw new Error(`${path} must be an object`);
    if (raw.pattern !== "ROWS" && raw.pattern !== "COLUMNS" && raw.pattern !== "GRID") {
      throw new Error(`${path}.pattern must be ROWS, COLUMNS or GRID`);
    }
    if (raw.pattern === "GRID") {
      if (typeof raw.sectionSize !== "number" || !Number.isFinite(raw.sectionSize) || raw.sectionSize < 0) {
        throw new Error(`${path}.sectionSize must be a non-negative number`);
      }
    } else {
      if (!["MIN", "MAX", "STRETCH", "CENTER"].includes(raw.alignment)) {
        throw new Error(`${path}.alignment must be MIN, MAX, STRETCH or CENTER`);
      }
      if (typeof raw.gutterSize !== "number" || !Number.isFinite(raw.gutterSize) || raw.gutterSize < 0) {
        throw new Error(`${path}.gutterSize must be a non-negative number`);
      }
      if (typeof raw.count !== "number" || Number.isNaN(raw.count) || raw.count < 0) {
        throw new Error(`${path}.count must be a non-negative number`);
      }
      // Figma's runtime validator requires these even though the typings mark them optional.
      if (raw.alignment !== "CENTER" && (typeof raw.offset !== "number" || !Number.isFinite(raw.offset))) {
        throw new Error(`${path}.offset is required for ${raw.alignment} grids`);
      }
      if (raw.alignment !== "STRETCH" && (typeof raw.sectionSize !== "number" || !Number.isFinite(raw.sectionSize) || raw.sectionSize < 0)) {
        throw new Error(`${path}.sectionSize is required for ${raw.alignment} grids`);
      }
    }
    if (raw.visible !== undefined && typeof raw.visible !== "boolean") throw new Error(`${path}.visible must be true or false`);
  });
}

export function validateGuides(guides: unknown, label = "guides"): void {
  if (!Array.isArray(guides)) throw new Error(`${label} must be an array`);
  guides.forEach((raw, i) => {
    const path = `${label}[${i}]`;
    if (!isObject(raw)) throw new Error(`${path} must be an object`);
    if (raw.axis !== "X" && raw.axis !== "Y") throw new Error(`${path}.axis must be X or Y`);
    if (typeof raw.offset !== "number" || !Number.isFinite(raw.offset)) throw new Error(`${path}.offset must be a number`);
  });
}

/* ------------------------------------------------------------------ */
/* Node and text property application                                  */
/* ------------------------------------------------------------------ */

function isAutoLayoutChild(node: any): boolean {
  try {
    const p = node.parent;
    return !!p && AUTO_LAYOUT_NODE_TYPES.has(p.type) && typeof p.layoutMode === "string" && p.layoutMode !== "NONE";
  } catch {
    return false;
  }
}

export async function applyTextNodeProps(ctx: Ctx, node: TextNode, props: Record<string, unknown>): Promise<void> {
  const has = (k: string) => hasField(props, k);
  if (has("text") || has("characters")) {
    const content = has("text") ? props.text : props.characters;
    if (typeof content !== "string") throw new Error("text/characters must be a string");
    node.characters = content;
  }
  if (has("fills")) (node as any).fills = await preparePaints(ctx, props.fills, "fills");
  if (has("textAutoResize")) node.textAutoResize = props.textAutoResize as TextNode["textAutoResize"];
  for (const k of TEXT_STYLE_ASSIGN) {
    if (has(k)) (node as any)[k] = props[k];
  }
  if (has("textStyleId") && typeof props.textStyleId === "string") {
    await loadTextStyleFont(ctx, props.textStyleId);
    await node.setTextStyleIdAsync(props.textStyleId);
  }
  if (has("fillStyleId") && typeof props.fillStyleId === "string") {
    await node.setFillStyleIdAsync(props.fillStyleId);
  }
}

export async function resolveComponentPropertyReferences(ctx: Ctx, node: BaseNode, raw: unknown): Promise<Record<string, string>> {
  if (!isObject(raw)) throw new Error("componentPropertyReferences must be an object");
  const owner = await propertyOwnerOf(node);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!["visible", "characters", "mainComponent", "slotContentId"].includes(key)) {
      throw new Error(`componentPropertyReferences.${key} is not a supported reference field`);
    }
    if (typeof value !== "string" || !value) throw new Error(`componentPropertyReferences.${key} must be a property name`);
    out[key] = resolvePropertyName(ctx, owner, value);
  }
  return out;
}

export async function applyNodeProps(ctx: Ctx, node: BaseNode, props: Record<string, unknown>): Promise<void> {
  if (node.type === "PAGE") {
    const page = node as PageNode;
    if (hasField(props, "name")) page.name = String(props.name);
    if (hasField(props, "backgrounds")) page.backgrounds = await preparePaints(ctx, props.backgrounds, "backgrounds");
    if (hasField(props, "prototypeBackgrounds")) page.prototypeBackgrounds = await preparePaints(ctx, props.prototypeBackgrounds, "prototypeBackgrounds");
    return;
  }
  if (node.type === "DOCUMENT") throw new Error("Cannot update the document node");
  const n = node as SceneNode & Record<string, any>;
  const has = (k: string) => hasField(props, k);
  const get = (k: string) => (props as any)[k];

  // Text mutations require every font in use to be loaded first.
  if (n.type === "TEXT") {
    const touched = Object.keys(props).some((k) => TEXT_AFFECTING.has(k));
    if (touched) {
      await loadNodeFonts(ctx, n as unknown as TextNode);
      if (has("fontName")) await ensureFont(ctx, get("fontName"));
    }
    // Apply text content and typography before sizing so wrapped text is measured correctly.
    await applyTextNodeProps(ctx, n as unknown as TextNode, props);
  }

  if (has("name")) n.name = get("name");
  if (has("layoutMode")) n.layoutMode = get("layoutMode");
  if (has("textAutoResize")) n.textAutoResize = get("textAutoResize");
  if (has("layoutPositioning")) n.layoutPositioning = get("layoutPositioning");

  if (n.type === "TEXT" && (has("width") || has("height")) && !has("textAutoResize") && n.textAutoResize === "WIDTH_AND_HEIGHT") {
    n.textAutoResize = has("width") && !has("height") ? "HEIGHT" : "NONE";
  }
  if (has("width") || has("height")) {
    const w = has("width") ? Number(get("width")) : n.width;
    const h = has("height") ? Number(get("height")) : n.height;
    if (get("resizeWithoutConstraints") === true && typeof n.resizeWithoutConstraints === "function") n.resizeWithoutConstraints(w, h);
    else if (typeof n.resize === "function") n.resize(w, h);
    else throw new Error(`Node ${n.id} (${n.type}) cannot be resized`);
  }

  const parentAuto = isAutoLayoutChild(n);
  const absolute = has("layoutPositioning") ? get("layoutPositioning") === "ABSOLUTE" : n.layoutPositioning === "ABSOLUTE";
  if (has("x") && (!parentAuto || absolute)) n.x = get("x");
  if (has("y") && (!parentAuto || absolute)) n.y = get("y");
  if (has("rotation")) n.rotation = get("rotation");
  if (has("relativeTransform")) n.relativeTransform = get("relativeTransform");

  for (const k of [
    "itemSpacing",
    "counterAxisSpacing",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "primaryAxisAlignItems",
    "counterAxisAlignItems",
    "primaryAxisSizingMode",
    "counterAxisSizingMode",
    "layoutWrap",
    "counterAxisAlignContent",
    "itemReverseZIndex",
    "strokesIncludedInLayout",
    "gridRowGap",
    "gridColumnGap",
    "gridRowCount",
    "gridColumnCount",
    "gridAutoTracks",
    "gridRowSizes",
    "gridColumnSizes",
    "gridItemsPositioning",
  ]) {
    if (has(k)) n[k] = get(k);
  }
  if (has("padding")) {
    const p = get("padding");
    n.paddingTop = p;
    n.paddingRight = p;
    n.paddingBottom = p;
    n.paddingLeft = p;
  }
  for (const k of ["layoutSizingHorizontal", "layoutSizingVertical", "layoutAlign", "layoutGrow", "minWidth", "maxWidth", "minHeight", "maxHeight", "gridRowSpan", "gridColumnSpan", "gridChildHorizontalAlign", "gridChildVerticalAlign"]) {
    if (has(k)) n[k] = get(k);
  }

  if (has("fills") && n.type !== "TEXT") n.fills = await preparePaints(ctx, get("fills"), "fills");
  if (has("strokes")) n.strokes = await preparePaints(ctx, get("strokes"), "strokes");
  if (has("effects")) n.effects = await prepareEffects(ctx, get("effects"), "effects");
  for (const k of [
    "blendMode",
    "opacity",
    "visible",
    "locked",
    "strokeWeight",
    "strokeTopWeight",
    "strokeBottomWeight",
    "strokeLeftWeight",
    "strokeRightWeight",
    "strokeAlign",
    "strokeCap",
    "strokeJoin",
    "dashPattern",
    "miterLimit",
    "cornerSmoothing",
    "constraints",
    "clipsContent",
    "isMask",
    "maskType",
    "layoutGrids",
    "guides",
    "exportSettings",
    "handleMirroring",
  ]) {
    if (has(k)) n[k] = get(k);
  }
  if (has("cornerRadius") || has("radius")) (n as any).cornerRadius = has("cornerRadius") ? get("cornerRadius") : get("radius");
  for (const k of ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"]) if (has(k)) n[k] = get(k);

  if (has("devStatus")) n.devStatus = get("devStatus");
  if (has("description")) n.description = get("description");
  if (has("arcData")) n.arcData = get("arcData");
  if (has("vectorPaths")) (n as any).vectorPaths = get("vectorPaths");
  if (has("vectorNetwork")) {
    if (typeof n.setVectorNetworkAsync === "function") await n.setVectorNetworkAsync(get("vectorNetwork"));
    else (n as any).vectorNetwork = get("vectorNetwork");
  }
  if (has("reactions")) {
    if (typeof n.setReactionsAsync !== "function") throw new Error(`Node ${n.id} (${n.type}) does not support reactions`);
    await n.setReactionsAsync(resolveReactions(ctx, get("reactions")));
  }
  if (has("componentPropertyReferences")) {
    (n as any).componentPropertyReferences = await resolveComponentPropertyReferences(ctx, n, get("componentPropertyReferences"));
  }

  if (n.type === "TEXT") {
    // Text props were applied above (before sizing).
  } else {
    for (const k of TEXT_ONLY_SET) if (has(k)) throw new Error(`Node ${n.id} (${n.type}) does not support "${k}"`);
  }
}

export async function applyRangeStyle(ctx: Ctx, node: TextNode, start: number, end: number, style: Record<string, any>): Promise<void> {
  const len = node.characters.length;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > len) {
    throw new Error(`Invalid text range ${start}..${end} (text length ${len})`);
  }
  const has = (k: string) => hasField(style, k);
  if (has("fontName")) node.setRangeFontName(start, end, style.fontName);
  if (has("fontSize")) node.setRangeFontSize(start, end, style.fontSize);
  if (has("fills")) node.setRangeFills(start, end, await preparePaints(ctx, style.fills, "fills"));
  if (has("lineHeight")) node.setRangeLineHeight(start, end, style.lineHeight);
  if (has("letterSpacing")) node.setRangeLetterSpacing(start, end, style.letterSpacing);
  if (has("textCase")) node.setRangeTextCase(start, end, style.textCase);
  if (has("textDecoration")) node.setRangeTextDecoration(start, end, style.textDecoration);
  if (has("textDecorationStyle")) node.setRangeTextDecorationStyle(start, end, style.textDecorationStyle);
  if (has("textDecorationOffset")) node.setRangeTextDecorationOffset(start, end, style.textDecorationOffset);
  if (has("textDecorationThickness")) node.setRangeTextDecorationThickness(start, end, style.textDecorationThickness);
  if (has("textDecorationColor")) node.setRangeTextDecorationColor(start, end, style.textDecorationColor);
  if (has("textDecorationSkipInk")) node.setRangeTextDecorationSkipInk(start, end, style.textDecorationSkipInk);
  if (has("hyperlink")) node.setRangeHyperlink(start, end, style.hyperlink);
  if (has("textStyleId") && typeof style.textStyleId === "string") {
    await loadTextStyleFont(ctx, style.textStyleId);
    await node.setRangeTextStyleIdAsync(start, end, style.textStyleId);
  }
  if (has("fillStyleId") && typeof style.fillStyleId === "string") {
    await node.setRangeFillStyleIdAsync(start, end, style.fillStyleId);
  }
  if (has("listOptions")) node.setRangeListOptions(start, end, style.listOptions);
  if (has("listSpacing")) node.setRangeListSpacing(start, end, style.listSpacing);
  if (has("indentation")) node.setRangeIndentation(start, end, style.indentation);
  if (has("paragraphSpacing")) node.setRangeParagraphSpacing(start, end, style.paragraphSpacing);
  if (has("paragraphIndent")) node.setRangeParagraphIndent(start, end, style.paragraphIndent);
  if (has("textWrapStyle")) node.setRangeTextWrapStyle(start, end, style.textWrapStyle);
}

/** Validate that the style/variable/effect/vector refs nested in an op's node fields resolve. */
export async function preflightNodeFields(ctx: Ctx, op: Record<string, any>, type: string, opts: { parentType?: string; node?: BaseNode | null } = {}): Promise<void> {
  for (const key of Object.keys(op)) {
    if (TEXT_ONLY_SET.has(key) && type !== "TEXT") throw new Error(`"${key}" is only valid for TEXT nodes`);
    if (PAGE_ONLY_SET.has(key) && type !== "PAGE") throw new Error(`"${key}" is only valid on a PAGE node`);
    if (AUTO_LAYOUT_FIELD_SET.has(key) && !AUTO_LAYOUT_NODE_TYPES.has(type)) {
      throw new Error(`"${key}" is only valid on auto-layout frames (FRAME/COMPONENT/INSTANCE/COMPONENT_SET)`);
    }
  }
  if (hasField(op, "arcData") && type !== "ELLIPSE") throw new Error(`"arcData" is only valid for ELLIPSE nodes`);
  if (hasField(op, "description") && type !== "COMPONENT" && type !== "COMPONENT_SET") {
    throw new Error(`"description" is only valid for COMPONENT / COMPONENT_SET nodes`);
  }
  if (hasField(op, "devStatus") && opts.parentType !== undefined && opts.parentType !== "PAGE" && opts.parentType !== "SECTION") {
    throw new Error("devStatus can only be set on a node directly under a page or section");
  }
  if (type !== "PAGE" && type !== "DOCUMENT") {
    for (const key of ["fills", "strokes"]) {
      if (hasField(op, key) && !PAINT_NODE_TYPES.has(type)) throw new Error(`"${key}" is not supported on ${type} nodes`);
    }
    for (const key of ["effects", "opacity", "blendMode"]) {
      if (hasField(op, key) && !EFFECT_NODE_TYPES.has(type)) throw new Error(`"${key}" is not supported on ${type} nodes`);
    }
    for (const key of [
      "layoutSizingHorizontal",
      "layoutSizingVertical",
      "layoutGrow",
      "layoutAlign",
      "gridRowSpan",
      "gridColumnSpan",
      "gridChildHorizontalAlign",
      "gridChildVerticalAlign",
      "gridRowGap",
      "gridColumnGap",
      "gridRowCount",
      "gridColumnCount",
      "gridRowSizes",
      "gridColumnSizes",
      "gridAutoTracks",
      "gridItemsPositioning",
    ]) {
      if (hasField(op, key) && !LAYOUT_NODE_TYPES.has(type)) throw new Error(`"${key}" is not supported on ${type} nodes`);
    }
  }
  if (hasField(op, "layoutSizingHorizontal") || hasField(op, "layoutSizingVertical") || hasField(op, "layoutGrow") || hasField(op, "layoutAlign")) {
    const real = opts.node;
    const parent: any = real ? (real as any).parent : undefined;
    const parentAuto = real ? !!parent && AUTO_LAYOUT_NODE_TYPES.has(parent.type) && parent.layoutMode !== "NONE" : opts.parentType !== undefined ? AUTO_LAYOUT_NODE_TYPES.has(opts.parentType) : undefined;
    const parentNotAuto = real ? !!parent && !parentAuto : opts.parentType !== undefined && !AUTO_LAYOUT_NODE_TYPES.has(opts.parentType);
    for (const key of ["layoutSizingHorizontal", "layoutSizingVertical"]) {
      if (!hasField(op, key)) continue;
      const val = op[key];
      if (val === "FILL" && parentNotAuto) throw new Error(`"${key}: FILL" needs a parent with auto layout`);
      if (val === "HUG") {
        const selfLayoutMode = hasField(op, "layoutMode") ? op.layoutMode : real ? (real as any).layoutMode : undefined;
        const selfAuto = AUTO_LAYOUT_NODE_TYPES.has(type) && selfLayoutMode !== undefined && selfLayoutMode !== "NONE";
        const maybeAuto = selfLayoutMode === undefined && AUTO_LAYOUT_NODE_TYPES.has(type);
        const textChild = type === "TEXT" && parentAuto === true;
        if (!selfAuto && !maybeAuto && !textChild) throw new Error(`"${key}: HUG" needs an auto-layout frame or a TEXT child of one`);
      }
    }
    if (real) {
      if (hasField(op, "layoutGrow") && op.layoutGrow !== 0 && !parentAuto) throw new Error('"layoutGrow" needs a parent with auto layout');
      if (hasField(op, "layoutAlign") && op.layoutAlign === "STRETCH" && !parentAuto) throw new Error('"layoutAlign: STRETCH" needs a parent with auto layout');
    }
  }
  for (const key of ["fills", "strokes", "backgrounds", "prototypeBackgrounds"]) {
    if (hasField(op, key)) {
      await validatePaintRefs(ctx, op[key], key);
      await preflightShaderPaints(ctx, op[key], key);
    }
  }
  if (hasField(op, "fillStyleId")) await checkStyleRef(ctx, op.fillStyleId, "PAINT", "fillStyleId");
  if (hasField(op, "effects")) await prepareEffects(ctx, op.effects, "effects");
  if (hasField(op, "layoutGrids")) validateLayoutGrids(op.layoutGrids);
  if (hasField(op, "guides")) validateGuides(op.guides);
  if (hasField(op, "reactions")) await validateReactions(ctx, op.reactions);
  if (hasField(op, "vectorPaths")) {
    const v = op.vectorPaths;
    if (!Array.isArray(v) || v.some((p: any) => !isObject(p) || typeof p.data !== "string" || !["NONZERO", "EVENODD", "NONE"].includes(p.windingRule))) {
      throw new Error("vectorPaths must be an array of { windingRule: NONZERO|EVENODD|NONE, data }");
    }
  }
  if (hasField(op, "vectorNetwork")) {
    const v = op.vectorNetwork;
    if (!isObject(v) || !Array.isArray(v.vertices) || !Array.isArray(v.segments)) throw new Error("vectorNetwork must be { vertices, segments, regions? }");
  }
  if (hasField(op, "componentPropertyReferences")) {
    if (!isObject(op.componentPropertyReferences)) throw new Error("componentPropertyReferences must be an object");
    for (const [k, v] of Object.entries(op.componentPropertyReferences)) {
      if (!["visible", "characters", "mainComponent", "slotContentId"].includes(k)) throw new Error(`componentPropertyReferences.${k} is not a supported reference field`);
      if (typeof v !== "string" || !v) throw new Error(`componentPropertyReferences.${k} must be a property name`);
      if (v.startsWith("$")) {
        const entry = ctx.refs.get(v.slice(1));
        if (!entry) throw new Error(`Unknown ref "${v}" (refs must be defined by an earlier op)`);
        if (entry.type !== "PROPERTY") throw new Error(`"${v}" is not a component property (${entry.type})`);
      }
    }
  }
  if (hasField(op, "bindings")) {
    if (!isObject(op.bindings)) throw new Error("bindings must be an object");
    for (const [field, ref] of Object.entries(op.bindings)) {
      if (!(BINDABLE_TEXT_FIELDS as readonly string[]).includes(field)) throw new Error(`bindings.${field} is not a bindable text field`);
      await resolveVariable(ctx, ref, `bindings.${field}`);
      const expected = bindFieldVariableType(field);
      const actual = await resolveVariableType(ctx, ref);
      if (expected && actual && actual !== expected) throw new Error(`bindings.${field} needs a ${expected} variable (got ${actual})`);
    }
  }
}

