/**
 * `figkit apply`: declarative writes.
 *
 * The CLI parses and validates the JSON op list locally (exit code 2 on bad
 * input), normalises colours and reads local image/SVG files into the payload,
 * sends the ops to the plugin through the hub with the write token, and
 * formats the plugin's result.
 */

import { readFileSync } from "node:fs";
import {
  APPLY_OPS,
  BINDABLE_TEXT_FIELDS,
  COMPONENT_PROPERTY_TYPES,
  CONTENT_FIELDS,
  CREATE_NODE_TYPES,
  EFFECT_TYPES,
  NODE_FIELDS,
  RANGE_STYLE_FIELDS,
  REF_OPS,
  RUN_FIELDS,
  STYLE_KINDS,
  TEXT_NODE_FIELDS,
  TEXT_ONLY_FIELDS,
  TEXT_STYLE_FIELDS,
  VARIABLE_TYPES,
} from "../shared/apply";
import type { ApplyOp, ApplyResult } from "../shared/protocol";

export class ApplyValidationError extends Error {}

/** The plugin reported a failed apply (or a failed preflight); `output` is the formatted result. */
export class ApplyError extends Error {
  constructor(message: string, readonly output: string) {
    super(message);
  }
}

function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function has(o: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

function fail(index: number, message: string): never {
  throw new ApplyValidationError(`ops[${index}]: ${message}`);
}

const NODE_FIELD_SET = new Set<string>([...NODE_FIELDS, ...TEXT_NODE_FIELDS, ...CONTENT_FIELDS]);
const CREATE_ALLOWED = new Set<string>(["op", "ref", "type", "parent", ...NODE_FIELD_SET]);
const UPDATE_ALLOWED = new Set<string>(["op", "id", ...NODE_FIELD_SET]);
const SET_TEXT_ALLOWED = new Set<string>(["op", "id", "text", "runs", "rangeStyles", ...TEXT_NODE_FIELDS]);
const RUN_ALLOWED = new Set<string>(RUN_FIELDS);
const RANGE_ALLOWED = new Set<string>(RANGE_STYLE_FIELDS);
const TEXT_ONLY = new Set<string>(TEXT_ONLY_FIELDS);
const TEXT_STYLE_FIELD_SET = new Set<string>(TEXT_STYLE_FIELDS);

const PAINT_TYPES = ["SOLID", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND", "IMAGE", "VIDEO", "PATTERN", "SHADER"];
const FILTER_KEYS = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"];

function checkKeys(o: Record<string, unknown>, allowed: Set<string>, index: number, what: string): void {
  for (const key of Object.keys(o)) {
    if (key === "op" || allowed.has(key)) continue;
    fail(index, `unknown field "${key}" for ${what}`);
  }
}

function validateRef(value: unknown, field: string, index: number, refs: Set<string>, allowPage = false): void {
  if (typeof value !== "string" || !value) fail(index, `${field} must be a non-empty string`);
  if (value.startsWith("$")) {
    const name = value.slice(1);
    if (!name) fail(index, `${field} "$" needs a ref name`);
    if (!refs.has(name)) fail(index, `${field} "${value}" refers to a ref that is not defined by an earlier op`);
    return;
  }
  if (allowPage && value.startsWith("page:") && !value.slice("page:".length)) fail(index, `${field} "page:" needs a page name`);
}

function optionalRef(v: Record<string, any>, key: string, index: number, refs: Set<string>, allowPage = false): void {
  if (has(v, key)) validateRef(v[key], key, index, refs, allowPage);
}

/* ------------------------------------------------------------------ */
/* Colours                                                             */
/* ------------------------------------------------------------------ */

interface ParsedColor {
  r: number;
  g: number;
  b: number;
  a?: number;
}

function parseHex(value: string): ParsedColor | undefined {
  const m = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(value.trim());
  if (!m) return undefined;
  const h = m[1]!;
  const c: ParsedColor = {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
  };
  if (m[2] !== undefined) c.a = parseInt(m[2], 16) / 255;
  return c;
}

function normalizeColorValue(value: unknown, index: number, path: string): ParsedColor {
  if (typeof value === "string") {
    const c = parseHex(value);
    if (!c) fail(index, `${path} "${value}" must be #rrggbb or #rrggbbaa`);
    return c;
  }
  if (isObject(value)) {
    for (const k of ["r", "g", "b"]) {
      const v = value[k];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) fail(index, `${path}.${k} must be a number between 0 and 1`);
    }
    if (value.a !== undefined && (typeof value.a !== "number" || !Number.isFinite(value.a) || value.a < 0 || value.a > 1)) {
      fail(index, `${path}.a must be a number between 0 and 1`);
    }
    return { r: value.r, g: value.g, b: value.b, ...(value.a !== undefined ? { a: value.a } : {}) };
  }
  fail(index, `${path} must be a colour like "#rrggbb" or { r, g, b }`);
}

function readPathAsBase64(p: string, index: number, field: string): string {
  try {
    return readFileSync(p).toString("base64");
  } catch (e) {
    fail(index, `${field} "${p}" cannot be read: ${(e as Error).message}`);
  }
}

function readPathAsText(p: string, index: number, field: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch (e) {
    fail(index, `${field} "${p}" cannot be read: ${(e as Error).message}`);
  }
}

function validateFilters(filters: unknown, index: number, path: string): void {
  if (!isObject(filters)) fail(index, `${path} must be an object`);
  for (const [k, v] of Object.entries(filters)) {
    if (!FILTER_KEYS.includes(k)) fail(index, `${path}.${k} is not a known image filter (${FILTER_KEYS.join(", ")})`);
    if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1) fail(index, `${path}.${k} must be a number between -1 and 1`);
  }
}

function normalizePaint(raw: unknown, index: number, path: string, refs?: Set<string>): Record<string, any> {
  if (!isObject(raw)) fail(index, `${path} must be an object`);
  const paint: Record<string, any> = { ...raw };
  if (paint.variable !== undefined) {
    if (paint.variable !== null && typeof paint.variable !== "string") fail(index, `${path}.variable must be a variable reference or null`);
    if (typeof paint.variable === "string" && paint.variable.startsWith("$")) validateRef(paint.variable, `${path}.variable`, index, refs ?? new Set());
    if (paint.type === undefined) return paint;
    if (paint.type !== "SOLID") fail(index, `${path}.variable is only supported on SOLID paints`);
  }
  if (typeof paint.type !== "string") fail(index, `${path}.type is required`);
  if (!PAINT_TYPES.includes(paint.type)) fail(index, `${path}.type must be one of: ${PAINT_TYPES.join(", ")}`);
  if (paint.color !== undefined) {
    const c = normalizeColorValue(paint.color, index, `${path}.color`);
    if (paint.type === "SOLID") {
      paint.color = { r: c.r, g: c.g, b: c.b };
      if (c.a !== undefined) paint.opacity = (typeof paint.opacity === "number" ? paint.opacity : 1) * c.a;
    } else {
      paint.color = { r: c.r, g: c.g, b: c.b, a: c.a ?? 1 };
    }
  }
  if (paint.stops !== undefined && paint.gradientStops === undefined) {
    paint.gradientStops = paint.stops;
    delete paint.stops;
  }
  if (paint.gradientStops !== undefined) {
    if (!Array.isArray(paint.gradientStops)) fail(index, `${path}.gradientStops must be an array`);
    paint.gradientStops = paint.gradientStops.map((s: unknown, j: number) => {
      if (!isObject(s)) fail(index, `${path}.gradientStops[${j}] must be an object`);
      const c = normalizeColorValue(s.color, index, `${path}.gradientStops[${j}].color`);
      if (typeof s.position !== "number" || !Number.isFinite(s.position) || s.position < 0 || s.position > 1) {
        fail(index, `${path}.gradientStops[${j}].position must be a number between 0 and 1`);
      }
      return { ...s, color: { r: c.r, g: c.g, b: c.b, a: c.a ?? 1 } };
    });
  }
  if (paint.type === "IMAGE") {
    if (has(paint, "path")) {
      if (typeof paint.path !== "string" || !paint.path) fail(index, `${path}.path must be a file path`);
      paint.base64 = readPathAsBase64(paint.path, index, `${path}.path`);
      delete paint.path;
    }
    if (paint.base64 !== undefined && (typeof paint.base64 !== "string" || !paint.base64)) fail(index, `${path}.base64 must be a non-empty string`);
    if (paint.image !== undefined) {
      if (typeof paint.image !== "string" || !paint.image) fail(index, `${path}.image must be an image hash or $ref`);
      if (paint.image.startsWith("$")) validateRef(paint.image, `${path}.image`, index, refs ?? new Set());
    }
    if (paint.scaleMode !== undefined && !["FILL", "FIT", "CROP", "TILE"].includes(paint.scaleMode)) fail(index, `${path}.scaleMode must be FILL, FIT, CROP or TILE`);
    if (paint.filters !== undefined) validateFilters(paint.filters, index, `${path}.filters`);
    if (paint.opacity !== undefined && (typeof paint.opacity !== "number" || paint.opacity < 0 || paint.opacity > 1)) fail(index, `${path}.opacity must be between 0 and 1`);
  }
  return paint;
}

function normalizeEffect(raw: unknown, index: number, path: string): Record<string, any> {
  if (!isObject(raw)) fail(index, `${path} must be an object`);
  if (typeof raw.type !== "string") fail(index, `${path}.type is required`);
  if (!(EFFECT_TYPES as readonly string[]).includes(raw.type)) fail(index, `${path}.type must be one of: ${EFFECT_TYPES.join(", ")}`);
  const effect: Record<string, any> = { ...raw };
  for (const key of ["color", "secondaryColor"]) {
    if (effect[key] !== undefined) {
      const c = normalizeColorValue(effect[key], index, `${path}.${key}`);
      effect[key] = { r: c.r, g: c.g, b: c.b, a: c.a ?? 1 };
    }
  }
  if (effect.offset !== undefined) {
    if (!isObject(effect.offset) || typeof effect.offset.x !== "number" || typeof effect.offset.y !== "number") {
      fail(index, `${path}.offset must be { x, y }`);
    }
  }
  if (effect.type === "SHADER") {
    for (const key of ["id", "shaderId", "shaderName"]) {
      if (effect[key] !== undefined && typeof effect[key] !== "string") fail(index, `${path}.${key} must be a string`);
    }
  }
  return effect;
}

function normalizeLayoutGrid(raw: unknown, index: number, path: string): Record<string, any> {
  if (!isObject(raw)) fail(index, `${path} must be an object`);
  const grid: Record<string, any> = { ...raw };
  if (grid.color !== undefined) {
    const c = normalizeColorValue(grid.color, index, `${path}.color`);
    grid.color = { r: c.r, g: c.g, b: c.b, a: c.a ?? 1 };
  }
  if (grid.pattern === "GRID") {
    if (typeof grid.sectionSize !== "number" || !Number.isFinite(grid.sectionSize) || grid.sectionSize < 0) {
      fail(index, `${path}.sectionSize is required for GRID grids`);
    }
  } else if (grid.pattern === "ROWS" || grid.pattern === "COLUMNS") {
    if (!["MIN", "MAX", "STRETCH", "CENTER"].includes(grid.alignment)) fail(index, `${path}.alignment must be MIN, MAX, STRETCH or CENTER`);
    if (typeof grid.gutterSize !== "number" || !Number.isFinite(grid.gutterSize) || grid.gutterSize < 0) fail(index, `${path}.gutterSize must be a non-negative number`);
    if (typeof grid.count !== "number" || Number.isNaN(grid.count) || grid.count < 0) fail(index, `${path}.count must be a non-negative number`);
    // Figma's runtime validator requires these even though the typings mark them optional.
    if (grid.alignment !== "CENTER" && (typeof grid.offset !== "number" || !Number.isFinite(grid.offset))) {
      fail(index, `${path}.offset is required for ${grid.alignment} grids`);
    }
    if (grid.alignment !== "STRETCH" && (typeof grid.sectionSize !== "number" || !Number.isFinite(grid.sectionSize) || grid.sectionSize < 0)) {
      fail(index, `${path}.sectionSize is required for ${grid.alignment} grids`);
    }
  } else {
    fail(index, `${path}.pattern must be ROWS, COLUMNS or GRID`);
  }
  return grid;
}

function normalizeTextDecorationColor(target: Record<string, any>, index: number, prefix: string, refs?: Set<string>): void {
  const v = target.textDecorationColor;
  if (!isObject(v) || !("value" in v)) fail(index, `${prefix}textDecorationColor must be { value: "AUTO" } or { value: <paint> }`);
  if (v.value === "AUTO") return;
  if (!isObject(v.value)) fail(index, `${prefix}textDecorationColor.value must be "AUTO" or a paint object`);
  target.textDecorationColor = { ...v, value: normalizePaint(v.value, index, `${prefix}textDecorationColor.value`, refs) };
}

function validateFontName(v: unknown, index: number, path: string): void {
  if (!isObject(v) || typeof v.family !== "string" || !v.family) fail(index, `${path} must be { family, style? }`);
  if (v.style !== undefined && typeof v.style !== "string") fail(index, `${path}.style must be a string`);
  if (v.variationSettings !== undefined) {
    if (!isObject(v.variationSettings)) fail(index, `${path}.variationSettings must be an object of numbers`);
    for (const [k, n] of Object.entries(v.variationSettings)) {
      if (typeof n !== "number" || !Number.isFinite(n)) fail(index, `${path}.variationSettings.${k} must be a number`);
    }
  }
}

function num(t: Record<string, any>, key: string, index: number, prefix: string, min?: number, max?: number): void {
  const v = t[key];
  if (typeof v !== "number" || !Number.isFinite(v)) fail(index, `${prefix}${key} must be a number`);
  if (min !== undefined && v < min) fail(index, `${prefix}${key} must be >= ${min}`);
  if (max !== undefined && v > max) fail(index, `${prefix}${key} must be <= ${max}`);
}

function oneOf(t: Record<string, any>, key: string, index: number, prefix: string, allowed: readonly string[]): void {
  if (!allowed.includes(t[key])) fail(index, `${prefix}${key} must be one of: ${allowed.join(", ")}`);
}

function validateLineHeight(v: unknown, index: number, path: string): void {
  if (!isObject(v)) fail(index, `${path} must be { unit, value } or { unit: "AUTO" }`);
  if (v.unit === "AUTO") return;
  if (v.unit !== "PIXELS" && v.unit !== "PERCENT") fail(index, `${path}.unit must be PIXELS, PERCENT or AUTO`);
  if (typeof v.value !== "number" || !Number.isFinite(v.value) || v.value < 0) fail(index, `${path}.value must be a non-negative number`);
}

function validateSpacing(v: unknown, index: number, path: string): void {
  if (!isObject(v) || (v.unit !== "PIXELS" && v.unit !== "PERCENT")) fail(index, `${path} must be { unit: "PIXELS" | "PERCENT", value }`);
  if (typeof v.value !== "number" || !Number.isFinite(v.value)) fail(index, `${path}.value must be a number`);
}

function validateVectorPaths(v: unknown, index: number, path: string): void {
  if (!Array.isArray(v)) fail(index, `${path} must be an array`);
  v.forEach((p: unknown, i: number) => {
    if (!isObject(p)) fail(index, `${path}[${i}] must be an object`);
    if (!["NONZERO", "EVENODD", "NONE"].includes(p.windingRule)) fail(index, `${path}[${i}].windingRule must be NONZERO, EVENODD or NONE`);
    if (typeof p.data !== "string" || !p.data) fail(index, `${path}[${i}].data must be a non-empty SVG path string`);
  });
}

function validateVectorNetwork(v: unknown, index: number, path: string): void {
  if (!isObject(v)) fail(index, `${path} must be an object`);
  if (!Array.isArray(v.vertices)) fail(index, `${path}.vertices must be an array`);
  if (!Array.isArray(v.segments)) fail(index, `${path}.segments must be an array`);
  if (v.regions !== undefined && !Array.isArray(v.regions)) fail(index, `${path}.regions must be an array`);
}

function validateReactionActions(actions: unknown, index: number, path: string, refs: Set<string>): void {
  if (!Array.isArray(actions)) fail(index, `${path} must be an array`);
  actions.forEach((a: unknown, i: number) => {
    if (!isObject(a)) fail(index, `${path}[${i}] must be an object`);
    if (typeof a.type !== "string") fail(index, `${path}[${i}].type is required`);
    if (typeof a.destinationId === "string" && a.destinationId.startsWith("$")) validateRef(a.destinationId, `${path}[${i}].destinationId`, index, refs);
    if (a.destinationId !== undefined && a.destinationId !== null && typeof a.destinationId !== "string") fail(index, `${path}[${i}].destinationId must be a node id, $ref or null`);
    if (a.conditionalBlocks !== undefined) {
      if (!Array.isArray(a.conditionalBlocks)) fail(index, `${path}[${i}].conditionalBlocks must be an array`);
      a.conditionalBlocks.forEach((b: unknown, j: number) => {
        if (!isObject(b)) fail(index, `${path}[${i}].conditionalBlocks[${j}] must be an object`);
        if (b.actions !== undefined) validateReactionActions(b.actions, index, `${path}[${i}].conditionalBlocks[${j}].actions`, refs);
      });
    }
  });
}

function validateReactions(v: unknown, index: number, refs: Set<string>, path: string): void {
  if (!Array.isArray(v)) fail(index, `${path} must be an array`);
  v.forEach((r: unknown, i: number) => {
    if (!isObject(r)) fail(index, `${path}[${i}] must be an object`);
    if (r.trigger !== null && r.trigger !== undefined) {
      if (!isObject(r.trigger) || typeof r.trigger.type !== "string") fail(index, `${path}[${i}].trigger must be { type } or null`);
    }
    if (r.action !== undefined) fail(index, `${path}[${i}]: use "actions": [...] instead of the deprecated "action" field`);
    if (r.actions === undefined) fail(index, `${path}[${i}] needs actions`);
    validateReactionActions(r.actions, index, `${path}[${i}].actions`, refs);
  });
}

function validatePreferredValues(v: unknown, index: number, path: string): void {
  if (!Array.isArray(v)) fail(index, `${path} must be an array`);
  v.forEach((p: unknown, i: number) => {
    if (!isObject(p) || (p.type !== "COMPONENT" && p.type !== "COMPONENT_SET") || typeof p.key !== "string" || !p.key) {
      fail(index, `${path}[${i}] must be { type: "COMPONENT" | "COMPONENT_SET", key }`);
    }
  });
}

function validateSlotSettings(v: unknown, index: number, path: string): void {
  if (!isObject(v)) fail(index, `${path} must be an object`);
  for (const key of Object.keys(v)) {
    if (!["stretchChildOnInsert", "displayEmptyByDefault", "minChildren", "maxChildren", "allowPreferredValuesOnly"].includes(key)) {
      fail(index, `${path}.${key} is not a slot setting`);
    }
  }
  for (const key of ["stretchChildOnInsert", "displayEmptyByDefault", "allowPreferredValuesOnly"]) {
    if (v[key] !== undefined && typeof v[key] !== "boolean") fail(index, `${path}.${key} must be true or false`);
  }
  for (const key of ["minChildren", "maxChildren"]) {
    if (v[key] !== undefined && v[key] !== null && (typeof v[key] !== "number" || !Number.isInteger(v[key]) || v[key] < 0)) {
      fail(index, `${path}.${key} must be a non-negative integer or null`);
    }
  }
}

function validateVariableAliasValue(value: unknown, index: number, path: string, refs: Set<string>): void {
  if (isObject(value)) {
    if (value.alias !== undefined || value.aliasId !== undefined) {
      if (typeof value.alias === "string" && value.alias.startsWith("$")) validateRef(value.alias, `${path}.alias`, index, refs);
      if (value.alias !== undefined && typeof value.alias !== "string") fail(index, `${path}.alias must be a variable reference string`);
      if (value.aliasId !== undefined && typeof value.aliasId !== "string") fail(index, `${path}.aliasId must be a string`);
      return;
    }
    if (value.r === undefined) fail(index, `${path} must be a scalar, { alias } or { r, g, b, a? }`);
    normalizeColorValue(value, index, path);
    return;
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    fail(index, `${path} must be a string, number, boolean, alias or colour object`);
  }
}

function validateScopes(v: unknown, index: number, path: string): void {
  if (!Array.isArray(v) || v.some((s: unknown) => typeof s !== "string" || !s)) fail(index, `${path} must be an array of scope strings`);
}

function validateCodeSyntax(v: unknown, index: number, path: string): void {
  if (!isObject(v)) fail(index, `${path} must be an object`);
  for (const key of Object.keys(v)) {
    if (!["WEB", "ANDROID", "iOS"].includes(key)) fail(index, `${path}.${key} must be WEB, ANDROID or iOS`);
    if (typeof v[key] !== "string") fail(index, `${path}.${key} must be a string`);
  }
}

function validateBindings(v: unknown, index: number, path: string, refs: Set<string>): void {
  if (!isObject(v)) fail(index, `${path} must be an object`);
  for (const [field, ref] of Object.entries(v)) {
    if (!(BINDABLE_TEXT_FIELDS as readonly string[]).includes(field)) fail(index, `${path}.${field} is not a bindable text style field`);
    validateRef(ref, `${path}.${field}`, index, refs);
  }
}

/** Validate and normalise the node/text style fields present on `t` (in place). */
function normalizeFields(t: Record<string, any>, index: number, prefix: string, refs?: Set<string>): void {
  const hasKey = (k: string) => has(t, k);
  for (const k of ["fills", "strokes", "backgrounds", "prototypeBackgrounds", "paints"]) {
    if (!hasKey(k)) continue;
    if (!Array.isArray(t[k])) fail(index, `${prefix}${k} must be an array`);
    t[k] = t[k].map((p: unknown, j: number) => normalizePaint(p, index, `${prefix}${k}[${j}]`, refs));
  }
  if (hasKey("effects")) {
    if (!Array.isArray(t.effects)) fail(index, `${prefix}effects must be an array`);
    t.effects = t.effects.map((e: unknown, j: number) => normalizeEffect(e, index, `${prefix}effects[${j}]`));
  }
  if (hasKey("layoutGrids")) {
    if (!Array.isArray(t.layoutGrids)) fail(index, `${prefix}layoutGrids must be an array`);
    t.layoutGrids = t.layoutGrids.map((g: unknown, j: number) => normalizeLayoutGrid(g, index, `${prefix}layoutGrids[${j}]`));
  }
  if (hasKey("textDecorationColor")) normalizeTextDecorationColor(t, index, prefix, refs);
  if (hasKey("fontName")) validateFontName(t.fontName, index, `${prefix}fontName`);
  if (hasKey("vectorPaths")) validateVectorPaths(t.vectorPaths, index, `${prefix}vectorPaths`);
  if (hasKey("vectorNetwork")) validateVectorNetwork(t.vectorNetwork, index, `${prefix}vectorNetwork`);
  if (hasKey("reactions")) validateReactions(t.reactions, index, refs ?? new Set(), `${prefix}reactions`);
  if (hasKey("componentPropertyReferences")) {
    const r = t.componentPropertyReferences;
    if (!isObject(r)) fail(index, `${prefix}componentPropertyReferences must be an object`);
    for (const [k, v] of Object.entries(r)) {
      if (!["visible", "characters", "mainComponent", "slotContentId"].includes(k)) fail(index, `${prefix}componentPropertyReferences.${k} is not a component property reference field`);
      validateRef(v, `${prefix}componentPropertyReferences.${k}`, index, refs ?? new Set());
    }
  }
  if (hasKey("bindings")) validateBindings(t.bindings, index, `${prefix}bindings`, refs ?? new Set());

  for (const k of ["x", "y", "rotation", "itemSpacing", "counterAxisSpacing", "layoutGrow", "listSpacing", "indentation", "paragraphSpacing", "paragraphIndent", "gridRowGap", "gridColumnGap"]) {
    if (hasKey(k)) num(t, k, index, prefix);
  }
  for (const k of ["width", "height", "cornerRadius", "radius", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "cornerSmoothing", "strokeWeight", "strokeTopWeight", "strokeBottomWeight", "strokeLeftWeight", "strokeRightWeight", "miterLimit", "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]) {
    if (hasKey(k)) num(t, k, index, prefix, 0);
  }
  if (hasKey("opacity")) num(t, "opacity", index, prefix, 0, 1);
  if (hasKey("fontSize")) num(t, "fontSize", index, prefix, 1);
  for (const k of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) {
    if (!hasKey(k)) continue;
    if (t[k] !== null) num(t, k, index, prefix, 0);
  }
  if (hasKey("maxLines")) {
    if (t.maxLines !== null) {
      num(t, "maxLines", index, prefix, 1);
      if (!Number.isInteger(t.maxLines)) fail(index, `${prefix}maxLines must be an integer or null`);
    }
  }
  for (const k of ["gridRowCount", "gridColumnCount"]) {
    if (!hasKey(k)) continue;
    num(t, k, index, prefix, 0);
    if (!Number.isInteger(t[k])) fail(index, `${prefix}${k} must be an integer`);
  }
  for (const k of ["gridRowSpan", "gridColumnSpan"]) {
    if (!hasKey(k)) continue;
    num(t, k, index, prefix, 1);
    if (!Number.isInteger(t[k])) fail(index, `${prefix}${k} must be an integer`);
  }
  if (hasKey("dashPattern")) {
    if (!Array.isArray(t.dashPattern) || t.dashPattern.some((n: unknown) => typeof n !== "number" || !Number.isFinite(n) || n < 0)) {
      fail(index, `${prefix}dashPattern must be an array of non-negative numbers`);
    }
  }
  if (hasKey("lineHeight")) validateLineHeight(t.lineHeight, index, `${prefix}lineHeight`);
  if (hasKey("letterSpacing")) validateSpacing(t.letterSpacing, index, `${prefix}letterSpacing`);
  for (const k of ["textDecorationOffset", "textDecorationThickness"]) {
    if (!hasKey(k) || !isObject(t[k])) continue;
    if (t[k].unit !== "AUTO") validateSpacing(t[k], index, `${prefix}${k}`);
  }
  if (hasKey("hyperlink")) {
    const h = t.hyperlink;
    if (h !== null && (!isObject(h) || (h.type !== "URL" && h.type !== "NODE") || typeof h.value !== "string")) {
      fail(index, `${prefix}hyperlink must be null or { type: "URL" | "NODE", value }`);
    }
  }
  if (hasKey("listOptions")) {
    if (!isObject(t.listOptions) || !["ORDERED", "UNORDERED", "NONE"].includes(t.listOptions.type)) {
      fail(index, `${prefix}listOptions must be { type: "ORDERED" | "UNORDERED" | "NONE" }`);
    }
  }
  if (hasKey("devStatus")) {
    const d = t.devStatus;
    if (d !== null) {
      if (!isObject(d) || (d.type !== "READY_FOR_DEV" && d.type !== "COMPLETED")) fail(index, `${prefix}devStatus must be null or { type: "READY_FOR_DEV" | "COMPLETED", description? }`);
      if (d.description !== undefined && typeof d.description !== "string") fail(index, `${prefix}devStatus.description must be a string`);
    }
  }
  if (hasKey("relativeTransform")) {
    const m = t.relativeTransform;
    if (!Array.isArray(m) || m.length !== 2 || !m.every((row: unknown) => Array.isArray(row) && row.length === 3 && row.every((n: unknown) => typeof n === "number" && Number.isFinite(n)))) {
      fail(index, `${prefix}relativeTransform must be a 2×3 matrix of numbers`);
    }
  }
  if (hasKey("arcData")) {
    const a = t.arcData;
    if (!isObject(a) || typeof a.startingAngle !== "number" || typeof a.endingAngle !== "number" || typeof a.innerRadius !== "number") {
      fail(index, `${prefix}arcData must be { startingAngle, endingAngle, innerRadius }`);
    }
  }
  for (const k of ["visible", "locked", "clipsContent", "isMask", "hangingPunctuation", "hangingList", "itemReverseZIndex", "strokesIncludedInLayout", "resizeWithoutConstraints"]) {
    if (hasKey(k) && typeof t[k] !== "boolean") fail(index, `${prefix}${k} must be true or false`);
  }
  if (hasKey("layoutMode")) oneOf(t, "layoutMode", index, prefix, ["NONE", "HORIZONTAL", "VERTICAL", "GRID"]);
  if (hasKey("layoutSizingHorizontal")) oneOf(t, "layoutSizingHorizontal", index, prefix, ["FIXED", "HUG", "FILL"]);
  if (hasKey("layoutSizingVertical")) oneOf(t, "layoutSizingVertical", index, prefix, ["FIXED", "HUG", "FILL"]);
  if (hasKey("layoutPositioning")) oneOf(t, "layoutPositioning", index, prefix, ["AUTO", "ABSOLUTE"]);
  if (hasKey("primaryAxisSizingMode")) oneOf(t, "primaryAxisSizingMode", index, prefix, ["FIXED", "AUTO"]);
  if (hasKey("counterAxisSizingMode")) oneOf(t, "counterAxisSizingMode", index, prefix, ["FIXED", "AUTO"]);
  if (hasKey("layoutWrap")) oneOf(t, "layoutWrap", index, prefix, ["NO_WRAP", "WRAP"]);
  if (hasKey("maskType")) oneOf(t, "maskType", index, prefix, ["ALPHA", "VECTOR", "LUMINANCE"]);
  if (hasKey("textAutoResize")) oneOf(t, "textAutoResize", index, prefix, ["NONE", "WIDTH_AND_HEIGHT", "HEIGHT", "TRUNCATE"]);
  if (hasKey("textCase")) oneOf(t, "textCase", index, prefix, ["ORIGINAL", "UPPER", "LOWER", "TITLE", "SMALL_CAPS", "SMALL_CAPS_FORCED"]);
  if (hasKey("textDecoration")) oneOf(t, "textDecoration", index, prefix, ["NONE", "UNDERLINE", "STRIKETHROUGH"]);
  if (hasKey("textDecorationStyle")) oneOf(t, "textDecorationStyle", index, prefix, ["SOLID", "WAVY", "DOTTED"]);
  if (hasKey("textAlignHorizontal")) oneOf(t, "textAlignHorizontal", index, prefix, ["LEFT", "CENTER", "RIGHT", "JUSTIFIED"]);
  if (hasKey("textAlignVertical")) oneOf(t, "textAlignVertical", index, prefix, ["TOP", "CENTER", "BOTTOM"]);
  if (hasKey("textTruncation")) oneOf(t, "textTruncation", index, prefix, ["DISABLED", "ENDING"]);
  if (hasKey("leadingTrim")) oneOf(t, "leadingTrim", index, prefix, ["CAP_HEIGHT", "NONE"]);
  if (hasKey("textWrapStyle")) oneOf(t, "textWrapStyle", index, prefix, ["AUTO", "BALANCE", "PRETTY"]);
  if (hasKey("handleMirroring")) oneOf(t, "handleMirroring", index, prefix, ["NONE", "ANGLE", "ANGLE_AND_LENGTH"]);
  if (hasKey("gridItemsPositioning")) oneOf(t, "gridItemsPositioning", index, prefix, ["MANUAL", "ROW_AUTO_FLOW"]);
  if (hasKey("gridChildHorizontalAlign")) oneOf(t, "gridChildHorizontalAlign", index, prefix, ["MIN", "CENTER", "MAX", "AUTO"]);
  if (hasKey("gridChildVerticalAlign")) oneOf(t, "gridChildVerticalAlign", index, prefix, ["MIN", "CENTER", "MAX", "AUTO"]);
  for (const k of ["name", "description", "characters", "text", "blendMode", "strokeAlign", "strokeCap", "strokeJoin", "textStyleId", "fillStyleId"]) {
    if (hasKey(k) && typeof t[k] !== "string") fail(index, `${prefix}${k} must be a string`);
  }
  for (const k of ["guides", "exportSettings"]) {
    if (hasKey(k) && !Array.isArray(t[k])) fail(index, `${prefix}${k} must be an array`);
  }
  for (const k of ["constraints", "gridRowSizes", "gridColumnSizes"]) {
    if (hasKey(k) && !isObject(t[k]) && !Array.isArray(t[k])) fail(index, `${prefix}${k} must be an object`);
  }
  if (hasKey("gridAutoTracks")) oneOf(t, "gridAutoTracks", index, prefix, ["NONE", "ROWS"]);
}

function validateStyleFields(op: Record<string, any>, index: number, refs: Set<string>): void {
  normalizeFields(op, index, "", refs);
}

function validateOp(op: Record<string, any>, name: string, index: number, refs: Set<string>): void {
  switch (name) {
    case "createNode": {
      checkKeys(op, CREATE_ALLOWED, index, "createNode");
      if (op.ref !== undefined) {
        if (typeof op.ref !== "string" || !op.ref) fail(index, "ref must be a non-empty string");
        if (op.ref.startsWith("$")) fail(index, "ref must not start with $");
        if (refs.has(op.ref)) fail(index, `duplicate ref "${op.ref}"`);
      }
      if (typeof op.type !== "string" || !CREATE_NODE_TYPES.includes(op.type as any)) {
        fail(index, `type must be one of: ${CREATE_NODE_TYPES.join(", ")}`);
      }
      if (typeof op.parent !== "string" || !op.parent) fail(index, "parent is required (node id, page id, $ref or page:Name)");
      validateRef(op.parent, "parent", index, refs, true);
      if (op.type !== "TEXT") {
        for (const key of TEXT_ONLY) if (has(op, key)) fail(index, `"${key}" is only valid for TEXT nodes`);
      }
      normalizeFields(op, index, "", refs);
      return;
    }
    case "createComponent": {
      const allowed = new Set(["op", "ref", "parent", ...NODE_FIELD_SET]);
      checkKeys(op, allowed, index, "createComponent");
      if (op.ref !== undefined) {
        if (typeof op.ref !== "string" || !op.ref) fail(index, "ref must be a non-empty string");
        if (op.ref.startsWith("$")) fail(index, "ref must not start with $");
        if (refs.has(op.ref)) fail(index, `duplicate ref "${op.ref}"`);
      }
      if (typeof op.parent !== "string" || !op.parent) fail(index, "parent is required (node id, page id, $ref or page:Name)");
      validateRef(op.parent, "parent", index, refs, true);
      for (const key of TEXT_ONLY) if (has(op, key)) fail(index, `"${key}" is only valid for TEXT nodes`);
      normalizeFields(op, index, "", refs);
      return;
    }
    case "update": {
      checkKeys(op, UPDATE_ALLOWED, index, "update");
      if (typeof op.id !== "string" || !op.id) fail(index, "id is required (node id or $ref)");
      validateRef(op.id, "id", index, refs);
      normalizeFields(op, index, "", refs);
      return;
    }
    case "setText": {
      checkKeys(op, SET_TEXT_ALLOWED, index, "setText");
      if (typeof op.id !== "string" || !op.id) fail(index, "id is required (TEXT node id or $ref)");
      validateRef(op.id, "id", index, refs);
      if (has(op, "text") && has(op, "runs")) fail(index, "use either text or runs, not both");
      if (has(op, "text") && typeof op.text !== "string") fail(index, "text must be a string");
      let finalLength: number | undefined;
      if (has(op, "runs")) {
        if (!Array.isArray(op.runs) || !op.runs.length) fail(index, "runs must be a non-empty array");
        let len = 0;
        op.runs.forEach((run: unknown, j: number) => {
          if (!isObject(run)) fail(index, `runs[${j}] must be an object`);
          checkKeys(run, RUN_ALLOWED, index, `runs[${j}]`);
          if (typeof run.text !== "string") fail(index, `runs[${j}].text must be a string`);
          normalizeFields(run, index, `runs[${j}].`, refs);
          len += run.text.length;
        });
        finalLength = len;
      } else if (typeof op.text === "string") {
        finalLength = op.text.length;
      }
      if (has(op, "rangeStyles")) {
        if (!Array.isArray(op.rangeStyles)) fail(index, "rangeStyles must be an array");
        op.rangeStyles.forEach((rs: unknown, j: number) => {
          if (!isObject(rs)) fail(index, `rangeStyles[${j}] must be an object`);
          checkKeys(rs, RANGE_ALLOWED, index, `rangeStyles[${j}]`);
          if (!Number.isInteger(rs.start) || !Number.isInteger(rs.end)) fail(index, `rangeStyles[${j}] start/end must be integers`);
          if (rs.start < 0 || rs.end <= rs.start) fail(index, `rangeStyles[${j}] needs 0 <= start < end`);
          if (finalLength !== undefined && rs.end > finalLength) fail(index, `rangeStyles[${j}] end ${rs.end} exceeds the text length ${finalLength}`);
          normalizeFields(rs, index, `rangeStyles[${j}].`, refs);
        });
      }
      normalizeFields(op, index, "", refs);
      return;
    }
    case "deleteNode": {
      checkKeys(op, new Set(["op", "ids"]), index, "deleteNode");
      if (!Array.isArray(op.ids) || !op.ids.length) fail(index, "ids must be a non-empty array");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      return;
    }
    case "select": {
      checkKeys(op, new Set(["op", "ids"]), index, "select");
      if (!Array.isArray(op.ids)) fail(index, "ids must be an array (empty clears the selection)");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      return;
    }
    case "reparent": {
      checkKeys(op, new Set(["op", "id", "parent", "index", "x", "y"]), index, "reparent");
      validateRef(op.id, "id", index, refs);
      validateRef(op.parent, "parent", index, refs, true);
      if (has(op, "index")) {
        num(op, "index", index, "", 0);
        if (!Number.isInteger(op.index)) fail(index, "index must be an integer");
      }
      for (const k of ["x", "y"]) if (has(op, k)) num(op, k, index, "");
      return;
    }
    case "reorder": {
      checkKeys(op, new Set(["op", "id", "to"]), index, "reorder");
      validateRef(op.id, "id", index, refs);
      if (typeof op.to === "string") {
        if (!["front", "back", "forward", "backward"].includes(op.to)) fail(index, "to must be front, back, forward, backward or an index");
      } else if (typeof op.to === "number") {
        if (!Number.isInteger(op.to) || op.to < 0) fail(index, "to must be a non-negative integer");
      } else fail(index, "to is required (front, back, forward, backward or an index)");
      return;
    }
    case "clone": {
      checkKeys(op, new Set(["op", "ref", "id", "parent", "x", "y", "name"]), index, "clone");
      validateRef(op.id, "id", index, refs);
      optionalRef(op, "parent", index, refs, true);
      for (const k of ["x", "y"]) if (has(op, k)) num(op, k, index, "");
      if (has(op, "name") && typeof op.name !== "string") fail(index, "name must be a string");
      return;
    }
    case "group": {
      checkKeys(op, new Set(["op", "ref", "ids", "parent", "index"]), index, "group");
      if (!Array.isArray(op.ids) || !op.ids.length) fail(index, "ids must be a non-empty array");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      optionalRef(op, "parent", index, refs, true);
      if (has(op, "index")) {
        num(op, "index", index, "", 0);
        if (!Number.isInteger(op.index)) fail(index, "index must be an integer");
      }
      return;
    }
    case "ungroup": {
      checkKeys(op, new Set(["op", "id"]), index, "ungroup");
      validateRef(op.id, "id", index, refs);
      return;
    }
    case "zoomTo": {
      checkKeys(op, new Set(["op", "id"]), index, "zoomTo");
      validateRef(op.id, "id", index, refs);
      return;
    }
    case "createPage": {
      checkKeys(op, new Set(["op", "ref", "name"]), index, "createPage");
      if (has(op, "name") && typeof op.name !== "string") fail(index, "name must be a string");
      return;
    }
    case "setCurrentPage":
    case "deletePage": {
      checkKeys(op, new Set(["op", "id"]), index, name);
      validateRef(op.id, "id", index, refs, true);
      return;
    }
    case "setPluginData": {
      checkKeys(op, new Set(["op", "id", "key", "value", "sharedNamespace"]), index, "setPluginData");
      validateRef(op.id, "id", index, refs);
      if (typeof op.key !== "string" || !op.key) fail(index, "key must be a non-empty string");
      if (typeof op.value !== "string") fail(index, "value must be a string");
      if (has(op, "sharedNamespace") && (typeof op.sharedNamespace !== "string" || !op.sharedNamespace)) fail(index, "sharedNamespace must be a non-empty string");
      return;
    }
    case "uploadImage": {
      checkKeys(op, new Set(["op", "ref", "path", "base64"]), index, "uploadImage");
      if (has(op, "path")) {
        if (typeof op.path !== "string" || !op.path) fail(index, "path must be a file path");
        op.base64 = readPathAsBase64(op.path, index, "path");
        delete op.path;
      }
      if (typeof op.base64 !== "string" || !op.base64) fail(index, "base64 or path is required");
      return;
    }
    case "setImageFill": {
      checkKeys(
        op,
        new Set(["op", "id", "image", "hash", "path", "base64", "scaleMode", "imageTransform", "scalingFactor", "filters", "rotation", "opacity", "blendMode", "visible", "field"]),
        index,
        "setImageFill",
      );
      validateRef(op.id, "id", index, refs);
      if (has(op, "path")) {
        if (typeof op.path !== "string" || !op.path) fail(index, "path must be a file path");
        op.base64 = readPathAsBase64(op.path, index, "path");
        delete op.path;
      }
      const sources = ["image", "hash", "base64"].filter((k) => has(op, k));
      if (sources.length !== 1) fail(index, "setImageFill needs exactly one of image, hash or path/base64");
      if (has(op, "image")) {
        if (typeof op.image !== "string" || !op.image) fail(index, "image must be an image hash or $ref");
        if (op.image.startsWith("$")) validateRef(op.image, "image", index, refs);
      }
      if (has(op, "hash") && (typeof op.hash !== "string" || !op.hash)) fail(index, "hash must be a non-empty string");
      if (has(op, "base64") && (typeof op.base64 !== "string" || !op.base64)) fail(index, "base64 must be a non-empty string");
      if (has(op, "scaleMode")) oneOf(op, "scaleMode", index, "", ["FILL", "FIT", "CROP", "TILE"]);
      if (has(op, "imageTransform")) {
        const m = op.imageTransform;
        if (!Array.isArray(m) || m.length !== 2 || !m.every((row: unknown) => Array.isArray(row) && row.length === 3 && row.every((n: unknown) => typeof n === "number" && Number.isFinite(n)))) {
          fail(index, "imageTransform must be a 2×3 matrix of numbers");
        }
      }
      if (has(op, "scalingFactor")) num(op, "scalingFactor", index, "", 0);
      if (has(op, "rotation")) num(op, "rotation", index, "");
      if (has(op, "opacity")) num(op, "opacity", index, "", 0, 1);
      if (has(op, "filters")) validateFilters(op.filters, index, "filters");
      if (has(op, "blendMode") && typeof op.blendMode !== "string") fail(index, "blendMode must be a string");
      if (has(op, "visible") && typeof op.visible !== "boolean") fail(index, "visible must be true or false");
      if (has(op, "field")) oneOf(op, "field", index, "", ["fills", "strokes"]);
      return;
    }
    case "createSvg": {
      const allowed = new Set(["op", "ref", "parent", "svg", "path", ...NODE_FIELD_SET]);
      checkKeys(op, allowed, index, "createSvg");
      if (has(op, "path")) {
        if (typeof op.path !== "string" || !op.path) fail(index, "path must be a file path");
        op.svg = readPathAsText(op.path, index, "path");
        delete op.path;
      }
      if (typeof op.svg !== "string" || !op.svg.trim()) fail(index, "svg or path is required");
      if (typeof op.parent !== "string" || !op.parent) fail(index, "parent is required (node id, page id, $ref or page:Name)");
      validateRef(op.parent, "parent", index, refs, true);
      for (const key of TEXT_ONLY) if (has(op, key)) fail(index, `"${key}" is only valid for TEXT nodes`);
      normalizeFields(op, index, "", refs);
      return;
    }
    case "createVector": {
      const allowed = new Set(["op", "ref", "parent", "vectorPaths", "vectorNetwork", ...NODE_FIELD_SET]);
      checkKeys(op, allowed, index, "createVector");
      if (typeof op.parent !== "string" || !op.parent) fail(index, "parent is required (node id, page id, $ref or page:Name)");
      validateRef(op.parent, "parent", index, refs, true);
      if (!has(op, "vectorPaths") && !has(op, "vectorNetwork")) fail(index, "createVector needs vectorPaths or vectorNetwork");
      for (const key of TEXT_ONLY) if (has(op, key)) fail(index, `"${key}" is only valid for TEXT nodes`);
      normalizeFields(op, index, "", refs);
      return;
    }
    case "booleanOp": {
      checkKeys(op, new Set(["op", "ref", "operation", "ids", "parent", "index"]), index, "booleanOp");
      if (!["union", "subtract", "intersect", "exclude"].includes(op.operation)) fail(index, "operation must be union, subtract, intersect or exclude");
      if (!Array.isArray(op.ids) || op.ids.length < 2) fail(index, "ids must be an array of at least 2 nodes");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      optionalRef(op, "parent", index, refs, true);
      if (has(op, "index")) {
        num(op, "index", index, "", 0);
        if (!Number.isInteger(op.index)) fail(index, "index must be an integer");
      }
      return;
    }
    case "flatten": {
      checkKeys(op, new Set(["op", "ref", "ids", "parent", "index"]), index, "flatten");
      if (!Array.isArray(op.ids) || !op.ids.length) fail(index, "ids must be a non-empty array");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      optionalRef(op, "parent", index, refs, true);
      if (has(op, "index")) {
        num(op, "index", index, "", 0);
        if (!Number.isInteger(op.index)) fail(index, "index must be an integer");
      }
      return;
    }
    case "outlineStroke": {
      checkKeys(op, new Set(["op", "ref", "id", "name"]), index, "outlineStroke");
      validateRef(op.id, "id", index, refs);
      if (has(op, "name") && typeof op.name !== "string") fail(index, "name must be a string");
      return;
    }
    case "setEffects": {
      checkKeys(op, new Set(["op", "id", "effects"]), index, "setEffects");
      validateRef(op.id, "id", index, refs);
      if (!Array.isArray(op.effects)) fail(index, "effects must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "setLayoutGrids": {
      checkKeys(op, new Set(["op", "id", "layoutGrids"]), index, "setLayoutGrids");
      validateRef(op.id, "id", index, refs);
      if (!Array.isArray(op.layoutGrids)) fail(index, "layoutGrids must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "setGuides": {
      checkKeys(op, new Set(["op", "id", "guides"]), index, "setGuides");
      validateRef(op.id, "id", index, refs);
      if (!Array.isArray(op.guides)) fail(index, "guides must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "applyStyle": {
      checkKeys(op, new Set(["op", "id", "type", "style", "key", "fromNode", "detach", "range", "field"]), index, "applyStyle");
      validateRef(op.id, "id", index, refs);
      if (typeof op.type !== "string" || !STYLE_KINDS.includes(op.type.toUpperCase() as any)) fail(index, "type must be paint, text, effect or grid");
      op.type = op.type.toUpperCase();
      if (has(op, "style")) validateRef(op.style, "style", index, refs);
      if (has(op, "key") && (typeof op.key !== "string" || !op.key)) fail(index, "key must be a non-empty string");
      if (has(op, "fromNode")) validateRef(op.fromNode, "fromNode", index, refs);
      if (has(op, "detach") && typeof op.detach !== "boolean") fail(index, "detach must be true or false");
      const sources = ["style", "key", "fromNode"].filter((k) => has(op, k)).length + (op.detach === true ? 1 : 0);
      if (sources !== 1) fail(index, "applyStyle needs exactly one of style, key, fromNode or detach: true");
      if (has(op, "field")) oneOf(op, "field", index, "", ["fills", "strokes"]);
      if (has(op, "range")) {
        const r = op.range;
        if (!isObject(r) || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end <= r.start) {
          fail(index, "range must be { start, end } with integers 0 <= start < end");
        }
        if (op.type !== "TEXT") fail(index, "range is only valid for type text");
      }
      return;
    }
    case "bindVariable": {
      checkKeys(op, new Set(["op", "id", "field", "variable", "start", "end"]), index, "bindVariable");
      validateRef(op.id, "id", index, refs);
      if (typeof op.field !== "string" || !op.field) fail(index, "field is required");
      if (!has(op, "variable")) fail(index, "variable is required (a variable reference or null to unbind)");
      if (op.variable !== null) validateRef(op.variable, "variable", index, refs);
      if (op.field.startsWith("textRange.")) {
        if (!Number.isInteger(op.start) || !Number.isInteger(op.end) || op.start < 0 || op.end <= op.start) {
          fail(index, "textRange fields need integer start/end with 0 <= start < end");
        }
      }
      return;
    }
    case "createCollection": {
      checkKeys(op, new Set(["op", "ref", "name"]), index, "createCollection");
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      return;
    }
    case "renameCollection": {
      checkKeys(op, new Set(["op", "collection", "name"]), index, "renameCollection");
      validateRef(op.collection, "collection", index, refs);
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      return;
    }
    case "deleteCollection": {
      checkKeys(op, new Set(["op", "collection"]), index, "deleteCollection");
      validateRef(op.collection, "collection", index, refs);
      return;
    }
    case "addMode": {
      checkKeys(op, new Set(["op", "collection", "name"]), index, "addMode");
      validateRef(op.collection, "collection", index, refs);
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      return;
    }
    case "renameMode":
    case "removeMode": {
      checkKeys(op, new Set(name === "renameMode" ? ["op", "collection", "mode", "name"] : ["op", "collection", "mode"]), index, name);
      validateRef(op.collection, "collection", index, refs);
      if (typeof op.mode !== "string" || !op.mode) fail(index, "mode must be a mode id or name");
      if (name === "renameMode" && (typeof op.name !== "string" || !op.name)) fail(index, "name must be a non-empty string");
      return;
    }
    case "createVariable": {
      checkKeys(op, new Set(["op", "ref", "collection", "name", "type", "values", "description", "scopes", "codeSyntax"]), index, "createVariable");
      validateRef(op.collection, "collection", index, refs);
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (typeof op.type !== "string" || !VARIABLE_TYPES.includes(op.type as any)) fail(index, `type must be one of: ${VARIABLE_TYPES.join(", ")}`);
      if (!isObject(op.values) || !Object.keys(op.values).length) fail(index, "values must be an object of mode → value");
      for (const [mode, value] of Object.entries(op.values)) {
        validateVariableAliasValue(value, index, `values.${mode}`, refs);
        if (op.type === "COLOR" && !isObject(value)) {
          if (typeof value !== "string" || !parseHex(value)) fail(index, `values.${mode} must be #rrggbb/#rrggbbaa or a colour/alias object`);
        }
        if (op.type === "COLOR" && isObject(value) && value.alias === undefined && value.aliasId === undefined) {
          normalizeColorValue(value, index, `values.${mode}`);
        }
        if (op.type !== "COLOR" && isObject(value) && value.alias === undefined && value.aliasId === undefined) {
          fail(index, `values.${mode} must be a ${op.type} value or an alias object`);
        }
        if (!isObject(value)) {
          if (op.type === "FLOAT" && typeof value !== "number") fail(index, `values.${mode} must be a number`);
          if (op.type === "BOOLEAN" && typeof value !== "boolean") fail(index, `values.${mode} must be true or false`);
          if (op.type === "STRING" && typeof value !== "string") fail(index, `values.${mode} must be a string`);
        }
      }
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (has(op, "scopes")) validateScopes(op.scopes, index, "scopes");
      if (has(op, "codeSyntax")) validateCodeSyntax(op.codeSyntax, index, "codeSyntax");
      return;
    }
    case "setVariableValue": {
      checkKeys(op, new Set(["op", "variable", "mode", "value"]), index, "setVariableValue");
      validateRef(op.variable, "variable", index, refs);
      if (has(op, "mode") && (typeof op.mode !== "string" || !op.mode)) fail(index, "mode must be a mode id or name");
      if (!has(op, "value")) fail(index, "value is required");
      validateVariableAliasValue(op.value, index, "value", refs);
      return;
    }
    case "updateVariable": {
      checkKeys(op, new Set(["op", "variable", "name", "description", "scopes", "codeSyntax"]), index, "updateVariable");
      validateRef(op.variable, "variable", index, refs);
      if (has(op, "name") && (typeof op.name !== "string" || !op.name)) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (has(op, "scopes")) validateScopes(op.scopes, index, "scopes");
      if (has(op, "codeSyntax")) validateCodeSyntax(op.codeSyntax, index, "codeSyntax");
      return;
    }
    case "deleteVariable": {
      checkKeys(op, new Set(["op", "variable"]), index, "deleteVariable");
      validateRef(op.variable, "variable", index, refs);
      return;
    }
    case "importVariable": {
      checkKeys(op, new Set(["op", "key", "ref"]), index, "importVariable");
      if (typeof op.key !== "string" || !op.key) fail(index, "key must be a non-empty string");
      return;
    }
    case "setNodeMode": {
      checkKeys(op, new Set(["op", "id", "collection", "mode"]), index, "setNodeMode");
      validateRef(op.id, "id", index, refs);
      validateRef(op.collection, "collection", index, refs);
      if (typeof op.mode !== "string" || !op.mode) fail(index, "mode must be a mode id or name");
      return;
    }
    case "clearNodeMode": {
      checkKeys(op, new Set(["op", "id", "collection"]), index, "clearNodeMode");
      validateRef(op.id, "id", index, refs);
      validateRef(op.collection, "collection", index, refs);
      return;
    }
    case "createPaintStyle": {
      checkKeys(op, new Set(["op", "ref", "name", "description", "paints"]), index, "createPaintStyle");
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (!Array.isArray(op.paints)) fail(index, "paints must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "createTextStyle": {
      const allowed = new Set(["op", "ref", "name", "description", "bindings", ...TEXT_STYLE_FIELDS]);
      checkKeys(op, allowed, index, "createTextStyle");
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "createEffectStyle": {
      checkKeys(op, new Set(["op", "ref", "name", "description", "effects"]), index, "createEffectStyle");
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (!Array.isArray(op.effects)) fail(index, "effects must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "createGridStyle": {
      checkKeys(op, new Set(["op", "ref", "name", "description", "layoutGrids"]), index, "createGridStyle");
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (!Array.isArray(op.layoutGrids)) fail(index, "layoutGrids must be an array");
      normalizeFields(op, index, "", refs);
      return;
    }
    case "updateStyle": {
      const allowed = new Set(["op", "style", "type", "name", "description", "paints", "effects", "layoutGrids", "bindings", ...TEXT_STYLE_FIELDS]);
      checkKeys(op, allowed, index, "updateStyle");
      validateRef(op.style, "style", index, refs);
      if (has(op, "type")) {
        if (typeof op.type !== "string" || !STYLE_KINDS.includes(op.type.toUpperCase() as any)) fail(index, "type must be paint, text, effect or grid");
        op.type = op.type.toUpperCase();
      }
      if (has(op, "name") && (typeof op.name !== "string" || !op.name)) fail(index, "name must be a non-empty string");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (typeof op.type === "string") {
        const t = op.type.toUpperCase();
        for (const key of Object.keys(op)) {
          if (["op", "style", "type", "name", "description"].includes(key)) continue;
          const ok =
            (key === "paints" && t === "PAINT") ||
            (key === "effects" && t === "EFFECT") ||
            (key === "layoutGrids" && t === "GRID") ||
            ((key === "bindings" || (TEXT_STYLE_FIELDS as readonly string[]).includes(key)) && t === "TEXT");
          if (!ok) fail(index, `"${key}" is not valid on a ${t} style`);
        }
      }
      normalizeFields(op, index, "", refs);
      return;
    }
    case "deleteStyle": {
      checkKeys(op, new Set(["op", "style", "type"]), index, "deleteStyle");
      validateRef(op.style, "style", index, refs);
      if (has(op, "type")) {
        if (typeof op.type !== "string" || !STYLE_KINDS.includes(op.type.toUpperCase() as any)) fail(index, "type must be paint, text, effect or grid");
        op.type = op.type.toUpperCase();
      }
      return;
    }
    case "convertToComponent": {
      checkKeys(op, new Set(["op", "ref", "id"]), index, "convertToComponent");
      validateRef(op.id, "id", index, refs);
      return;
    }
    case "createInstance": {
      checkKeys(op, new Set(["op", "ref", "component", "key", "fromInstance", "componentSet", "variant", "parent", "x", "y", "name"]), index, "createInstance");
      if (typeof op.parent !== "string" || !op.parent) fail(index, "parent is required (node id, page id, $ref or page:Name)");
      validateRef(op.parent, "parent", index, refs, true);
      optionalRef(op, "component", index, refs);
      optionalRef(op, "fromInstance", index, refs);
      optionalRef(op, "componentSet", index, refs);
      if (has(op, "key") && (typeof op.key !== "string" || !op.key)) fail(index, "key must be a non-empty string");
      if (has(op, "variant")) {
        if (!isObject(op.variant) || Object.values(op.variant).some((v) => typeof v !== "string")) fail(index, "variant must be an object of string values");
      }
      const sources = ["component", "key", "fromInstance", "componentSet"].filter((k) => has(op, k));
      if (sources.length !== 1) fail(index, "createInstance needs exactly one of component, key, fromInstance or componentSet");
      if (has(op, "componentSet") && !has(op, "variant")) fail(index, "componentSet needs variant { Property: Value }");
      for (const k of ["x", "y"]) if (has(op, k)) num(op, k, index, "");
      if (has(op, "name") && typeof op.name !== "string") fail(index, "name must be a string");
      return;
    }
    case "importComponent":
    case "importComponentSet": {
      checkKeys(op, new Set(["op", "key", "ref"]), index, name);
      if (typeof op.key !== "string" || !op.key) fail(index, "key must be a non-empty string");
      return;
    }
    case "setInstanceProperties": {
      checkKeys(op, new Set(["op", "id", "properties"]), index, "setInstanceProperties");
      validateRef(op.id, "id", index, refs);
      if (!isObject(op.properties)) fail(index, "properties must be an object");
      for (const [k, v] of Object.entries(op.properties)) {
        // String values are literal text/variant/component-id values; $ref resolution depends on the property
        // definition (only INSTANCE_SWAP resolves component refs) and is validated by the plugin.
        if (typeof v === "string" || typeof v === "boolean") continue;
        if (isObject(v) && typeof v.variable === "string") {
          if (v.variable.startsWith("$")) validateRef(v.variable, `properties.${k}.variable`, index, refs);
          continue;
        }
        fail(index, `properties.${k} must be a string, boolean or { variable }`);
      }
      return;
    }
    case "swapComponent": {
      checkKeys(op, new Set(["op", "id", "component", "key", "fromInstance"]), index, "swapComponent");
      validateRef(op.id, "id", index, refs);
      optionalRef(op, "component", index, refs);
      optionalRef(op, "fromInstance", index, refs);
      if (has(op, "key") && (typeof op.key !== "string" || !op.key)) fail(index, "key must be a non-empty string");
      const sources = ["component", "key", "fromInstance"].filter((k) => has(op, k));
      if (sources.length !== 1) fail(index, "swapComponent needs exactly one of component, key or fromInstance");
      return;
    }
    case "resetOverrides": {
      checkKeys(op, new Set(["op", "id"]), index, "resetOverrides");
      validateRef(op.id, "id", index, refs);
      return;
    }
    case "detachInstance": {
      checkKeys(op, new Set(["op", "ref", "id"]), index, "detachInstance");
      validateRef(op.id, "id", index, refs);
      return;
    }
    case "addComponentProperty": {
      checkKeys(op, new Set(["op", "ref", "id", "name", "type", "defaultValue", "options", "preferredValues", "description", "slotSettings"]), index, "addComponentProperty");
      validateRef(op.id, "id", index, refs);
      if (typeof op.name !== "string" || !op.name) fail(index, "name must be a non-empty string");
      if (typeof op.type !== "string" || !COMPONENT_PROPERTY_TYPES.includes(op.type as any)) fail(index, `type must be one of: ${COMPONENT_PROPERTY_TYPES.join(", ")}`);
      if (has(op, "defaultValue") && typeof op.defaultValue !== "string" && typeof op.defaultValue !== "boolean") fail(index, "defaultValue must be a string or boolean");
      if (op.type === "BOOLEAN" || op.type === "TEXT" || op.type === "INSTANCE_SWAP") {
        if (!has(op, "defaultValue")) fail(index, `defaultValue is required for type ${op.type}`);
      } else if (has(op, "defaultValue")) {
        fail(index, `defaultValue is not supported for type ${op.type}`);
      }
      if (op.type === "BOOLEAN" && has(op, "defaultValue") && typeof op.defaultValue !== "boolean") fail(index, "defaultValue must be true or false for BOOLEAN");
      if ((op.type === "TEXT" || op.type === "INSTANCE_SWAP") && has(op, "defaultValue") && typeof op.defaultValue !== "string") fail(index, `defaultValue must be a string for ${op.type}`);
      if (has(op, "options") && !isObject(op.options)) fail(index, "options must be an object");
      const opts = isObject(op.options) ? op.options : {};
      for (const [k, v] of Object.entries(opts)) {
        if (!["preferredValues", "description", "slotSettings"].includes(k)) fail(index, `options.${k} is not a component property option`);
        if (k === "preferredValues") validatePreferredValues(v, index, `options.${k}`);
        if (k === "description" && typeof v !== "string") fail(index, `options.${k} must be a string`);
        if (k === "slotSettings") validateSlotSettings(v, index, `options.${k}`);
      }
      if (has(op, "preferredValues")) validatePreferredValues(op.preferredValues, index, "preferredValues");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (has(op, "slotSettings")) validateSlotSettings(op.slotSettings, index, "slotSettings");
      return;
    }
    case "editComponentProperty": {
      checkKeys(op, new Set(["op", "id", "property", "name", "defaultValue", "preferredValues", "description", "slotSettings"]), index, "editComponentProperty");
      validateRef(op.id, "id", index, refs);
      validateRef(op.property, "property", index, refs);
      if (has(op, "name") && (typeof op.name !== "string" || !op.name)) fail(index, "name must be a non-empty string");
      if (has(op, "defaultValue") && typeof op.defaultValue !== "string" && typeof op.defaultValue !== "boolean") fail(index, "defaultValue must be a string or boolean");
      if (has(op, "preferredValues")) validatePreferredValues(op.preferredValues, index, "preferredValues");
      if (has(op, "description") && typeof op.description !== "string") fail(index, "description must be a string");
      if (has(op, "slotSettings")) validateSlotSettings(op.slotSettings, index, "slotSettings");
      return;
    }
    case "deleteComponentProperty": {
      checkKeys(op, new Set(["op", "id", "property"]), index, "deleteComponentProperty");
      validateRef(op.id, "id", index, refs);
      validateRef(op.property, "property", index, refs);
      return;
    }
    case "combineVariants": {
      checkKeys(op, new Set(["op", "ref", "ids", "parent", "index"]), index, "combineVariants");
      if (!Array.isArray(op.ids) || !op.ids.length) fail(index, "ids must be a non-empty array");
      op.ids.forEach((id: unknown, j: number) => validateRef(id, `ids[${j}]`, index, refs));
      optionalRef(op, "parent", index, refs, true);
      if (has(op, "index")) {
        num(op, "index", index, "", 0);
        if (!Number.isInteger(op.index)) fail(index, "index must be an integer");
      }
      return;
    }
    case "setComponentPropertyReferences": {
      checkKeys(op, new Set(["op", "id", "references"]), index, "setComponentPropertyReferences");
      validateRef(op.id, "id", index, refs);
      if (!isObject(op.references)) fail(index, "references must be an object");
      for (const [k, v] of Object.entries(op.references)) {
        if (!["visible", "characters", "mainComponent", "slotContentId"].includes(k)) fail(index, `references.${k} is not a component property reference field`);
        validateRef(v, `references.${k}`, index, refs);
      }
      return;
    }
    case "setReactions": {
      checkKeys(op, new Set(["op", "id", "reactions"]), index, "setReactions");
      validateRef(op.id, "id", index, refs);
      validateReactions(op.reactions, index, refs, "reactions");
      return;
    }
    default:
      fail(index, `unsupported op "${name}" (supported: ${APPLY_OPS.join(", ")})`);
  }
}

/** Parse, validate and normalise an apply JSON document. Throws ApplyValidationError. */
export function prepareApply(raw: string): ApplyOp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ApplyValidationError(`Invalid JSON: ${(e as Error).message}`);
  }
  if (!isObject(parsed) || !Array.isArray(parsed.ops)) {
    throw new ApplyValidationError('The input must be a JSON object with an "ops" array');
  }
  const refs = new Set<string>();
  const out: ApplyOp[] = [];
  parsed.ops.forEach((rawOp: unknown, i: number) => {
    if (!isObject(rawOp)) fail(i, "must be an object");
    const op = rawOp as Record<string, any>;
    const name = op.op;
    if (typeof name !== "string" || !APPLY_OPS.includes(name as any)) {
      fail(i, `unsupported op ${typeof name === "string" ? `"${name}"` : String(name)} (supported: ${APPLY_OPS.join(", ")})`);
    }
    if (has(op, "ref")) {
      if (!REF_OPS.has(name)) fail(i, `"ref" is not supported on ${name}`);
      if (typeof op.ref !== "string" || !op.ref) fail(i, "ref must be a non-empty string");
      if (op.ref.startsWith("$")) fail(i, "ref must not start with $");
      if (refs.has(op.ref)) fail(i, `duplicate ref "${op.ref}"`);
    }
    validateOp(op, name, i, refs);
    if (typeof op.ref === "string") refs.add(op.ref);
    out.push(op as ApplyOp);
  });
  return out;
}

/** Human-readable result for the CLI (the `--json` output is the raw result). */
export function formatApplyResult(res: ApplyResult, file?: string, total?: number): string {
  const target = file ? ` in "${file}"` : "";
  const count = total ?? res.results.length;
  const lines: string[] = [];
  if (res.dryRun) {
    lines.push(res.ok ? `Dry run: ${res.results.length} op(s) validated${target}; nothing written.` : `Dry run failed${target}: nothing written.`);
  } else if (res.ok) {
    lines.push(`Applied ${res.applied} of ${count} op(s)${target}.`);
  } else {
    lines.push(`Apply failed${target}: ${res.applied} of ${count} op(s) applied.`);
  }
  for (const e of res.preflight ?? []) lines.push(`  preflight [${e.index}] ${e.op}: ${e.error}`);
  for (const r of res.results) if (!r.ok) lines.push(`  [${r.index}] ${r.op}: ${r.error ?? "failed"}`);
  for (const w of res.warnings) lines.push(`  warning: ${w}`);
  return lines.join("\n");
}
