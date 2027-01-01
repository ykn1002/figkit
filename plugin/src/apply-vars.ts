/// <reference types="@figma/plugin-typings" />

/** Variable, style, applyStyle and bindVariable ops. */

import {
  BINDABLE_TEXT_FIELDS,
  STYLE_KINDS,
  TEXT_STYLE_FIELDS,
  VARIABLE_TYPES,
  type StyleKind,
} from "../../src/shared/apply";
import type { ApplyOp } from "../../src/shared/protocol";
import {
  BINDABLE_EFFECT_SET,
  BINDABLE_GRID_SET,
  BINDABLE_NODE_SET,
  bindFieldVariableType,
  checkFields,
  effectiveName,
  ensureFont,
  hasField,
  isObject,
  isPending,
  loadNodeFonts,
  parseHexColor,
  pendingCollectionFor,
  pendingVariableFor,
  preflightShaderPaints,
  prepareEffects,
  preparePaints,
  recordRename,
  registerPending,
  registerRef,
  resolveCollection,
  resolveModeId,
  resolveNodeRef,
  resolvePropertyName,
  resolveStyle,
  resolveStyleKey,
  resolveVariable,
  resolveVariableType,
  validateLayoutGrids,
  validatePaintRefs,
  type Ctx,
  type ModeOverlay,
  type OpOutcome,
  type PendingEntity,
} from "./apply-core";

const VARS_OPS = new Set([
  "createCollection",
  "renameCollection",
  "deleteCollection",
  "addMode",
  "renameMode",
  "removeMode",
  "createVariable",
  "setVariableValue",
  "updateVariable",
  "deleteVariable",
  "importVariable",
  "setNodeMode",
  "clearNodeMode",
  "createPaintStyle",
  "createTextStyle",
  "createEffectStyle",
  "createGridStyle",
  "updateStyle",
  "deleteStyle",
  "applyStyle",
  "bindVariable",
]);

export function isVarsOp(name: string): boolean {
  return VARS_OPS.has(name);
}

const TEXT_STYLE_ASSIGN_FIELDS = [...TEXT_STYLE_FIELDS];
const TEXT_BINDABLE_SET = new Set<string>(BINDABLE_TEXT_FIELDS);

function validateVariableRaw(type: string, raw: unknown, path: string): void {
  if (isObject(raw)) {
    if (raw.alias !== undefined || raw.aliasId !== undefined) return;
    if (raw.r !== undefined) {
      if (type !== "COLOR") throw new Error(`${path} must be a ${type} value or an alias object`);
      for (const k of ["r", "g", "b"]) {
        const n = raw[k];
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${path}.${k} must be between 0 and 1`);
      }
      if (raw.a !== undefined && (typeof raw.a !== "number" || raw.a < 0 || raw.a > 1)) throw new Error(`${path}.a must be between 0 and 1`);
      return;
    }
    throw new Error(`${path} must be { alias } / { aliasId } or { r, g, b, a? }`);
  }
  if (type === "COLOR") {
    if (typeof raw !== "string" || !parseHexColor(raw)) throw new Error(`${path} must be #rrggbb/#rrggbbaa or a colour/alias object`);
    return;
  }
  if (type === "FLOAT" && typeof raw !== "number") throw new Error(`${path} must be a number`);
  if (type === "BOOLEAN" && typeof raw !== "boolean") throw new Error(`${path} must be true or false`);
  if (type === "STRING" && typeof raw !== "string") throw new Error(`${path} must be a string`);
}

async function preflightVariableValue(ctx: Ctx, type: string, raw: unknown, path: string): Promise<void> {
  validateVariableRaw(type, raw, path);
  if (isObject(raw)) {
    if (raw.aliasId !== undefined) {
      const v = await ctx.api.variables.getVariableByIdAsync(String(raw.aliasId));
      if (!v) throw new Error(`${path}.aliasId ${raw.aliasId} not found`);
      if (v.resolvedType !== type) throw new Error(`${path}: alias variable is ${v.resolvedType}, not ${type}`);
    } else if (raw.alias !== undefined) {
      await resolveVariable(ctx, raw.alias, `${path}.alias`);
      const aliasType = await resolveVariableType(ctx, raw.alias);
      if (aliasType && aliasType !== type) throw new Error(`${path}: alias variable is ${aliasType}, not ${type}`);
    }
  }
}

function validateTextStyleFields(ctx: Ctx, op: Record<string, any>, index: number): void {
  if (hasField(op, "bindings")) {
    if (!isObject(op.bindings)) throw new Error("bindings must be an object");
    for (const [field, ref] of Object.entries(op.bindings)) {
      if (!TEXT_BINDABLE_SET.has(field)) throw new Error(`bindings.${field} is not a bindable text style field`);
      if (typeof ref !== "string" || !ref) throw new Error(`bindings.${field} must be a variable reference`);
    }
  }
  void index;
  void ctx;
}

async function preflightTextStyleFields(ctx: Ctx, op: Record<string, any>): Promise<void> {
  if (hasField(op, "fontName")) {
    if (!isObject(op.fontName)) throw new Error("fontName must be an object { family, style? }");
    await ensureFont(ctx, op.fontName);
  }
  if (hasField(op, "bindings")) {
    if (!isObject(op.bindings)) throw new Error("bindings must be an object");
    for (const [field, ref] of Object.entries(op.bindings)) {
      if (!TEXT_BINDABLE_SET.has(field)) throw new Error(`bindings.${field} is not a bindable text style field`);
      await resolveVariable(ctx, ref, `bindings.${field}`);
      const expected = bindFieldVariableType(field);
      const actual = await resolveVariableType(ctx, ref);
      if (expected && actual && actual !== expected) throw new Error(`bindings.${field} needs a ${expected} variable (got ${actual})`);
    }
  }
}

function setCodeSyntax(v: any, syntax: Record<string, unknown>): void {
  for (const [platform, value] of Object.entries(syntax)) {
    if (typeof value !== "string") continue;
    if (typeof v.setVariableCodeSyntax === "function") {
      if (value === "") v.removeVariableCodeSyntax?.(platform);
      else v.setVariableCodeSyntax(platform, value);
    } else {
      v.codeSyntax = { ...(v.codeSyntax ?? {}), [platform]: value };
    }
  }
}

function styleIdOnNode(node: any, kind: StyleKind, field?: string): string | undefined {
  let id: unknown;
  if (kind === "PAINT") {
    id = (field ?? "fills") === "strokes" ? node.strokeStyleId : node.fillStyleId;
  } else if (kind === "TEXT") id = node.textStyleId;
  else if (kind === "EFFECT") id = node.effectStyleId;
  else id = node.gridStyleId;
  return typeof id === "string" && id ? id : undefined;
}

function fieldProblem(styleType: StyleKind, key: string): string | undefined {
  if (["name", "description"].includes(key)) return undefined;
  if (key === "paints") return styleType === "PAINT" ? undefined : `"paints" is only valid on a PAINT style`;
  if (key === "effects") return styleType === "EFFECT" ? undefined : `"effects" is only valid on an EFFECT style`;
  if (key === "layoutGrids") return styleType === "GRID" ? undefined : `"layoutGrids" is only valid on a GRID style`;
  if (key === "bindings") return styleType === "TEXT" ? undefined : `"bindings" is only valid on a TEXT style`;
  if ((TEXT_STYLE_FIELDS as readonly string[]).includes(key)) return styleType === "TEXT" ? undefined : `"${key}" is only valid on a TEXT style`;
  return undefined;
}

function parseBindField(field: string): { kind: "textRange" | "fills" | "strokes" | "effects" | "layoutGrids" | "componentProperties" | "node"; index?: number; sub?: string; rest?: string } {
  let m = /^(fills|strokes)\.(\d+)\.color$/.exec(field);
  if (m) return { kind: m[1] as "fills" | "strokes", index: Number(m[2]) };
  m = /^effects\.(\d+)\.(color|radius|spread|offsetX|offsetY)$/.exec(field);
  if (m) return { kind: "effects", index: Number(m[1]), sub: m[2] };
  m = /^layoutGrids\.(\d+)\.(sectionSize|count|offset|gutterSize)$/.exec(field);
  if (m) return { kind: "layoutGrids", index: Number(m[1]), sub: m[2] };
  if (field.startsWith("textRange.")) return { kind: "textRange", sub: field.slice("textRange.".length) };
  if (field.startsWith("componentProperties.")) return { kind: "componentProperties", rest: field.slice("componentProperties.".length) };
  return { kind: "node" };
}

async function checkBindField(ctx: Ctx, node: BaseNode, op: ApplyOp): Promise<void> {
  const field = String(op.field);
  const parsed = parseBindField(field);
  const n = node as any;
  if (isPending(node)) {
    const entry = node.id.startsWith("$") ? ctx.refs.get(node.id.slice(1)) : undefined;
    if (parsed.kind === "textRange") {
      if (node.type !== "TEXT") throw new Error(`textRange binding needs a TEXT node (got ${node.type})`);
      if (!TEXT_BINDABLE_SET.has(parsed.sub!)) throw new Error(`textRange.${parsed.sub} is not a bindable text field`);
      if (!Number.isInteger(op.start) || !Number.isInteger(op.end) || (op.start as number) < 0 || (op.end as number) <= (op.start as number)) {
        throw new Error("textRange binding needs integer start/end with 0 <= start < end");
      }
      const len = entry?.pendingTextLength;
      if (len !== undefined && (op.end as number) > len) throw new Error(`textRange end ${op.end} exceeds the text length ${len}`);
      return;
    }
    if (parsed.kind === "componentProperties") {
      if (node.type !== "INSTANCE") throw new Error("componentProperties binding needs an INSTANCE node");
      if (op.variable === null) throw new Error("componentProperties cannot be unbound; pass a variable");
      return;
    }
    if (parsed.kind === "fills" || parsed.kind === "strokes") {
      const arr = entry?.pendingFields?.[parsed.kind] ?? (parsed.kind === "strokes" ? [] : undefined);
      if (Array.isArray(arr)) {
        if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (${parsed.kind} has ${arr.length})`);
        if (arr[parsed.index!]?.type !== "SOLID") throw new Error(`${field}: only SOLID paints support colour variable binding`);
      }
      return;
    }
    if (parsed.kind === "effects") {
      if (!BINDABLE_EFFECT_SET.has(parsed.sub!)) throw new Error(`${field}: not a bindable effect field`);
      const arr = entry?.pendingFields?.effects ?? [];
      if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (effects has ${arr.length})`);
      return;
    }
    if (parsed.kind === "layoutGrids") {
      if (!BINDABLE_GRID_SET.has(parsed.sub!)) throw new Error(`${field}: not a bindable layout grid field`);
      const arr = entry?.pendingFields?.layoutGrids ?? [];
      if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (layoutGrids has ${arr.length})`);
      return;
    }
    if (parsed.kind === "node") {
      if (TEXT_BINDABLE_SET.has(field) || field === "characters") {
        if (node.type !== "TEXT") throw new Error(`"${field}" is only bindable on a TEXT node`);
      } else if (!BINDABLE_NODE_SET.has(field)) {
        throw new Error(`"${field}" is not a bindable node field`);
      }
    }
    return;
  }
  if (parsed.kind === "textRange") {
    if (node.type !== "TEXT") throw new Error(`textRange binding needs a TEXT node (got ${node.type})`);
    if (!TEXT_BINDABLE_SET.has(parsed.sub!)) throw new Error(`textRange.${parsed.sub} is not a bindable text field`);
    if (!Number.isInteger(op.start) || !Number.isInteger(op.end) || (op.start as number) < 0 || (op.end as number) <= (op.start as number)) {
      throw new Error("textRange binding needs integer start/end with 0 <= start < end");
    }
    if ((op.end as number) > (node as TextNode).characters.length) {
      throw new Error(`textRange end ${op.end} exceeds the text length ${(node as TextNode).characters.length}`);
    }
    return;
  }
  if (parsed.kind === "fills" || parsed.kind === "strokes") {
    const arr = n[parsed.kind];
    if (!Array.isArray(arr)) throw new Error(`Node ${node.id} (${node.type}) has no ${parsed.kind}`);
    if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (${parsed.kind} has ${arr.length})`);
    if (arr[parsed.index!]?.type !== "SOLID") throw new Error(`${field}: only SOLID paints support colour variable binding`);
    return;
  }
  if (parsed.kind === "effects") {
    const arr = n.effects;
    if (!Array.isArray(arr)) throw new Error(`Node ${node.id} (${node.type}) has no effects`);
    if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (effects has ${arr.length})`);
    if (!BINDABLE_EFFECT_SET.has(parsed.sub!)) throw new Error(`${field}: not a bindable effect field`);
    return;
  }
  if (parsed.kind === "layoutGrids") {
    const arr = n.layoutGrids;
    if (!Array.isArray(arr)) throw new Error(`Node ${node.id} (${node.type}) has no layoutGrids`);
    if (parsed.index! >= arr.length) throw new Error(`${field}: index ${parsed.index} is out of range (layoutGrids has ${arr.length})`);
    if (!BINDABLE_GRID_SET.has(parsed.sub!)) throw new Error(`${field}: not a bindable layout grid field`);
    return;
  }
  if (parsed.kind === "componentProperties") {
    if (node.type !== "INSTANCE") throw new Error("componentProperties binding needs an INSTANCE node");
    if (op.variable === null) throw new Error("componentProperties cannot be unbound; pass a variable");
    return;
  }
  if (!BINDABLE_NODE_SET.has(field)) throw new Error(`"${field}" is not a bindable node field`);
  if ((TEXT_BINDABLE_SET.has(field) || field === "characters") && node.type !== "TEXT") throw new Error(`"${field}" is only bindable on a TEXT node`);
}

async function variableValue(ctx: Ctx, variable: Variable, raw: unknown): Promise<VariableValue> {
  if (isObject(raw)) {
    if (raw.alias !== undefined || raw.aliasId !== undefined) {
      let target: Variable;
      if (raw.aliasId !== undefined) {
        const t = await ctx.api.variables.getVariableByIdAsync(String(raw.aliasId));
        if (!t) throw new Error(`Variable ${raw.aliasId} not found`);
        target = t;
      } else {
        target = await resolveVariable(ctx, raw.alias, "alias");
      }
      return ctx.api.variables.createVariableAlias(target);
    }
    return { r: Number(raw.r), g: Number(raw.g), b: Number(raw.b), a: raw.a === undefined ? 1 : Number(raw.a) } as unknown as VariableValue;
  }
  if (variable.resolvedType === "COLOR" && typeof raw === "string") {
    const c = parseHexColor(raw);
    if (!c) throw new Error(`"${raw}" is not #rrggbb or #rrggbbaa`);
    return { r: c.r, g: c.g, b: c.b, a: c.a } as unknown as VariableValue;
  }
  return raw as VariableValue;
}

async function applyBindVariable(ctx: Ctx, node: BaseNode, op: ApplyOp): Promise<void> {
  const field = String(op.field);
  let variable: Variable | null = null;
  if (op.variable !== null) variable = await resolveVariable(ctx, op.variable, "variable");
  const parsed = parseBindField(field);
  const n = node as any;
  if (parsed.kind === "textRange") {
    const text = node as TextNode;
    if (typeof text.setRangeBoundVariable !== "function") throw new Error(`Node ${text.id} (${text.type}) does not support text range variables`);
    text.setRangeBoundVariable(op.start as number, op.end as number, parsed.sub as any, variable);
    return;
  }
  if (parsed.kind === "fills" || parsed.kind === "strokes") {
    const arr = n[parsed.kind] as Paint[];
    const paint = arr[parsed.index!] as SolidPaint;
    const bound = ctx.api.variables.setBoundVariableForPaint(paint, "color", variable);
    const next = [...arr];
    next[parsed.index!] = bound;
    n[parsed.kind] = next;
    return;
  }
  if (parsed.kind === "effects") {
    const arr = n.effects as Effect[];
    const bound = ctx.api.variables.setBoundVariableForEffect(arr[parsed.index!]!, parsed.sub as any, variable);
    const next = [...arr];
    next[parsed.index!] = bound;
    n.effects = next;
    return;
  }
  if (parsed.kind === "layoutGrids") {
    const arr = n.layoutGrids as LayoutGrid[];
    const bound = ctx.api.variables.setBoundVariableForLayoutGrid(arr[parsed.index!]!, parsed.sub as any, variable);
    const next = [...arr];
    next[parsed.index!] = bound;
    n.layoutGrids = next;
    return;
  }
  if (parsed.kind === "componentProperties") {
    if (!variable) throw new Error("componentProperties needs a variable");
    const owner = node.type === "INSTANCE" ? await (async () => {
      try {
        const main = await (node as InstanceNode).getMainComponentAsync();
        return main ? (main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main) : undefined;
      } catch {
        return undefined;
      }
    })() : undefined;
    const prop = resolvePropertyName(ctx, owner, parsed.rest!);
    (node as InstanceNode).setProperties({ [prop]: ctx.api.variables.createVariableAlias(variable) });
    return;
  }
  if (typeof n.setBoundVariable !== "function") throw new Error(`Node ${node.id} (${node.type}) does not support variables`);
  n.setBoundVariable(field, variable);
}

function needsTextFonts(field: string): boolean {
  if (field === "characters") return true;
  const parsed = parseBindField(field);
  return parsed.kind === "textRange" || (parsed.kind === "node" && TEXT_BINDABLE_SET.has(field));
}

function styleKindFromRef(ctx: Ctx, ref: unknown): StyleKind | undefined {
  if (typeof ref !== "string" || !ref.startsWith("$")) return undefined;
  const entry = ctx.refs.get(ref.slice(1));
  if (!entry || !entry.type.startsWith("STYLE_")) return undefined;
  return entry.type.slice("STYLE_".length) as StyleKind;
}

/**
 * Preflight-only mode state for a collection: the real modes plus earlier
 * addMode/renameMode/removeMode ops in this batch. Collections created earlier
 * in the batch have a default mode whose name is only known once it exists, so
 * their overlay starts with an unnamed default mode.
 */
function modeOverlayFor(ctx: Ctx, col: VariableCollection | undefined, ref: unknown): { name: string; overlay: ModeOverlay } {
  if (col) {
    let ov = ctx.modeOverlays.get(col.id);
    if (!ov) {
      ov = {
        pending: false,
        modes: col.modes.map((m) => ({ id: m.modeId, name: m.name, isDefault: m.modeId === col.defaultModeId })),
      };
      ctx.modeOverlays.set(col.id, ov);
    }
    return { name: effectiveName(ctx, "collection", col.id, col.name), overlay: ov };
  }
  const ent = pendingCollectionFor(ctx, ref);
  if (!ent) throw new Error(`No variable collection "${String(ref)}"`);
  const key = `pending:${ent.id}`;
  let ov = ctx.modeOverlays.get(key);
  if (!ov) {
    ov = { pending: true, modes: [{ id: "default", name: undefined, isDefault: true }] };
    ctx.modeOverlays.set(key, ov);
  }
  return { name: ent.name, overlay: ov };
}

function findOverlayMode(ov: ModeOverlay, mode: unknown): ModeOverlay["modes"][number] | undefined {
  if (typeof mode !== "string" || !mode) return undefined;
  if (mode === "default") return ov.modes.find((m) => m.isDefault);
  const byId = ov.modes.find((m) => m.id === mode);
  if (byId) return byId;
  const exact = ov.modes.find((m) => m.name !== undefined && m.name === mode);
  if (exact) return exact;
  const ci = ov.modes.filter((m) => m.name !== undefined && m.name.toLowerCase() === mode.toLowerCase());
  if (ci.length === 1) return ci[0];
  return undefined;
}

function requireOverlayMode(collectionName: string, ov: ModeOverlay, mode: unknown): ModeOverlay["modes"][number] {
  if (typeof mode !== "string" || !mode) throw new Error("mode must be a mode id or name");
  const m = findOverlayMode(ov, mode);
  if (!m) {
    const names = ov.modes.map((x) => x.name ?? "default").join(", ");
    throw new Error(`No mode "${mode}" in collection "${collectionName}". Modes: ${names}`);
  }
  return m;
}

function pendingStyleFor(ctx: Ctx, ref: unknown, kind?: StyleKind): PendingEntity | undefined {
  if (typeof ref !== "string" || !ref) return undefined;
  const styles = ctx.pending.filter((p) => p.kind === "STYLE" && (!kind || p.resolvedType === kind));
  if (ref.startsWith("$")) return styles.find((p) => p.id === ref);
  return styles.find((p) => p.name === ref) ?? styles.find((p) => p.name.toLowerCase() === ref.toLowerCase());
}

export async function preflightVars(ctx: Ctx, opName: string, op: ApplyOp, index: number): Promise<string | undefined> {
  switch (opName) {
    case "createCollection": {
      checkFields(op, new Set(["op", "ref", "name"]), "createCollection");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      registerRef(ctx, op.ref, "COLLECTION", index, undefined, op.name);
      registerPending(ctx, {
        kind: "COLLECTION",
        name: op.name,
        id: typeof op.ref === "string" ? "$" + op.ref : `collection#${index}`,
      });
      return undefined;
    }
    case "renameCollection": {
      checkFields(op, new Set(["op", "collection", "name"]), "renameCollection");
      const col = await resolveCollection(ctx, op.collection);
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      if (col) {
        const oldName = effectiveName(ctx, "collection", col.id, col.name);
        recordRename(ctx, "collection", col.id, op.name);
        for (const p of ctx.pending) if (p.kind === "VARIABLE" && p.collectionName === oldName) p.collectionName = op.name;
      } else {
        const ent = pendingCollectionFor(ctx, op.collection);
        if (ent) {
          const old = ent.name;
          ent.name = op.name;
          for (const p of ctx.pending) if (p.kind === "VARIABLE" && p.collectionName === old) p.collectionName = op.name;
        }
      }
      return col?.id;
    }
    case "deleteCollection": {
      checkFields(op, new Set(["op", "collection"]), "deleteCollection");
      const col = await resolveCollection(ctx, op.collection);
      if (!col) {
        const ent = pendingCollectionFor(ctx, op.collection);
        if (ent) ctx.pending = ctx.pending.filter((p) => p !== ent);
      }
      return col?.id;
    }
    case "addMode": {
      checkFields(op, new Set(["op", "collection", "name"]), "addMode");
      const col = await resolveCollection(ctx, op.collection);
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      const { overlay } = modeOverlayFor(ctx, col, op.collection);
      overlay.modes.push({ id: `pending-mode:${overlay.modes.length}:${op.name}`, name: op.name, isDefault: false });
      return col?.id;
    }
    case "renameMode":
    case "removeMode": {
      checkFields(op, new Set(opName === "renameMode" ? ["op", "collection", "mode", "name"] : ["op", "collection", "mode"]), opName);
      const col = await resolveCollection(ctx, op.collection);
      if (typeof op.mode !== "string" || !op.mode) throw new Error("mode must be a mode id or name");
      if (opName === "renameMode" && (typeof op.name !== "string" || !op.name)) throw new Error("name must be a non-empty string");
      const { name, overlay } = modeOverlayFor(ctx, col, op.collection);
      const mode = requireOverlayMode(name, overlay, op.mode);
      if (opName === "renameMode") {
        mode.name = String(op.name);
      } else {
        if (overlay.modes.length <= 1) throw new Error("Cannot remove the only mode");
        overlay.modes = overlay.modes.filter((m) => m !== mode);
      }
      return col?.id;
    }
    case "createVariable": {
      checkFields(op, new Set(["op", "ref", "collection", "name", "type", "values", "description", "scopes", "codeSyntax"]), "createVariable");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      if (typeof op.type !== "string" || !VARIABLE_TYPES.includes(op.type as any)) throw new Error(`type must be one of: ${VARIABLE_TYPES.join(", ")}`);
      if (!isObject(op.values) || !Object.keys(op.values).length) throw new Error("values must be an object of mode → value");
      const col = await resolveCollection(ctx, op.collection);
      const { name: colName, overlay } = modeOverlayFor(ctx, col, op.collection);
      let defaultCovered = false;
      for (const [modeKey, raw] of Object.entries(op.values)) {
        await preflightVariableValue(ctx, op.type, raw, `values.${modeKey}`);
        const mode = requireOverlayMode(colName, overlay, modeKey);
        if (mode.isDefault) defaultCovered = true;
      }
      if (!defaultCovered) {
        const def = overlay.modes.find((m) => m.isDefault);
        const hint = def?.name ? `key "default" or "${def.name}"` : 'key "default"';
        throw new Error(`values needs a value for the default mode (${hint})`);
      }
      registerRef(ctx, op.ref, "VARIABLE", index, undefined, op.name);
      registerPending(ctx, {
        kind: "VARIABLE",
        name: op.name,
        collectionName: colName,
        id: typeof op.ref === "string" ? "$" + op.ref : `variable#${index}`,
        resolvedType: op.type,
      });
      return undefined;
    }
    case "setVariableValue": {
      checkFields(op, new Set(["op", "variable", "mode", "value"]), "setVariableValue");
      const v = await resolveVariable(ctx, op.variable, "variable");
      if (!hasField(op, "value")) throw new Error("value is required");
      if (hasField(op, "mode") && (typeof op.mode !== "string" || !op.mode)) throw new Error("mode must be a mode id or name");
      if (v) {
        const col = await ctx.api.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
        if (col) {
          const { name, overlay } = modeOverlayFor(ctx, col, col.id);
          if (hasField(op, "mode")) requireOverlayMode(name, overlay, op.mode);
        }
        await preflightVariableValue(ctx, v.resolvedType, op.value, "value");
      } else if (ctx.phase === "preflight") {
        const pv = pendingVariableFor(ctx, op.variable);
        if (pv) {
          if (hasField(op, "mode") && pv.collectionName) {
            const col = await resolveCollection(ctx, pv.collectionName);
            const { name, overlay } = modeOverlayFor(ctx, col, pv.collectionName);
            requireOverlayMode(name, overlay, op.mode);
          }
          if (pv.resolvedType) await preflightVariableValue(ctx, pv.resolvedType, op.value, "value");
        }
      }
      return v?.id;
    }
    case "updateVariable": {
      checkFields(op, new Set(["op", "variable", "name", "description", "scopes", "codeSyntax"]), "updateVariable");
      const v = await resolveVariable(ctx, op.variable, "variable");
      if (hasField(op, "name") && (typeof op.name !== "string" || !op.name)) throw new Error("name must be a non-empty string");
      if (hasField(op, "name") && typeof op.name === "string") {
        if (v) recordRename(ctx, "variable", v.id, op.name);
        else if (ctx.phase === "preflight") {
          const pv = pendingVariableFor(ctx, op.variable);
          if (pv) pv.name = op.name;
        }
      }
      return v?.id;
    }
    case "deleteVariable": {
      checkFields(op, new Set(["op", "variable"]), "deleteVariable");
      const v = await resolveVariable(ctx, op.variable, "variable");
      return v?.id;
    }
    case "importVariable": {
      checkFields(op, new Set(["op", "key", "ref"]), "importVariable");
      if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
      registerRef(ctx, op.ref, "VARIABLE", index);
      return undefined;
    }
    case "setNodeMode": {
      checkFields(op, new Set(["op", "id", "collection", "mode"]), "setNodeMode");
      const node = await resolveNodeRef(ctx, op.id, "id");
      const col = await resolveCollection(ctx, op.collection);
      if (typeof op.mode !== "string" || !op.mode) throw new Error("mode must be a mode id or name");
      const { name, overlay } = modeOverlayFor(ctx, col, op.collection);
      requireOverlayMode(name, overlay, op.mode);
      if (!isPending(node) && typeof (node as any).setExplicitVariableModeForCollection !== "function") throw new Error(`Node ${node.id} (${node.type}) does not support variable modes`);
      return node.id;
    }
    case "clearNodeMode": {
      checkFields(op, new Set(["op", "id", "collection"]), "clearNodeMode");
      const node = await resolveNodeRef(ctx, op.id, "id");
      await resolveCollection(ctx, op.collection);
      if (!isPending(node) && typeof (node as any).clearExplicitVariableModeForCollection !== "function") throw new Error(`Node ${node.id} (${node.type}) does not support variable modes`);
      return node.id;
    }
    case "createPaintStyle": {
      checkFields(op, new Set(["op", "ref", "name", "description", "paints"]), "createPaintStyle");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      if (!Array.isArray(op.paints)) throw new Error("paints must be an array");
      await validatePaintRefs(ctx, op.paints, "paints");
      await preflightShaderPaints(ctx, op.paints, "paints");
      registerRef(ctx, op.ref, "STYLE_PAINT", index, undefined, op.name);
      registerPending(ctx, { kind: "STYLE", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `style#${index}`, resolvedType: "PAINT" });
      return undefined;
    }
    case "createTextStyle": {
      checkFields(op, new Set(["op", "ref", "name", "description", "bindings", ...TEXT_STYLE_FIELDS]), "createTextStyle");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      validateTextStyleFields(ctx, op, index);
      await preflightTextStyleFields(ctx, op);
      registerRef(ctx, op.ref, "STYLE_TEXT", index, undefined, op.name);
      registerPending(ctx, { kind: "STYLE", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `style#${index}`, resolvedType: "TEXT" });
      return undefined;
    }
    case "createEffectStyle": {
      checkFields(op, new Set(["op", "ref", "name", "description", "effects"]), "createEffectStyle");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      await prepareEffects(ctx, op.effects, "effects");
      registerRef(ctx, op.ref, "STYLE_EFFECT", index, undefined, op.name);
      registerPending(ctx, { kind: "STYLE", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `style#${index}`, resolvedType: "EFFECT" });
      return undefined;
    }
    case "createGridStyle": {
      checkFields(op, new Set(["op", "ref", "name", "description", "layoutGrids"]), "createGridStyle");
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      validateLayoutGrids(op.layoutGrids, "layoutGrids");
      registerRef(ctx, op.ref, "STYLE_GRID", index, undefined, op.name);
      registerPending(ctx, { kind: "STYLE", name: op.name, id: typeof op.ref === "string" ? "$" + op.ref : `style#${index}`, resolvedType: "GRID" });
      return undefined;
    }
    case "updateStyle": {
      checkFields(op, new Set(["op", "style", "type", "name", "description", "paints", "effects", "layoutGrids", "bindings", ...TEXT_STYLE_FIELDS]), "updateStyle");
      let kind: StyleKind | undefined;
      if (hasField(op, "type")) {
        const t = String(op.type).toUpperCase();
        if (!STYLE_KINDS.includes(t as StyleKind)) throw new Error("type must be PAINT, TEXT, EFFECT or GRID");
        kind = t as StyleKind;
      }
      const style = await resolveStyle(ctx, op.style, kind);
      const styleType = kind ?? (style?.type as StyleKind | undefined) ?? styleKindFromRef(ctx, op.style);
      for (const key of Object.keys(op)) {
        if (["op", "style", "type"].includes(key)) continue;
        if (styleType) {
          const problem = fieldProblem(styleType, key);
          if (problem) throw new Error(problem);
        }
      }
      if (hasField(op, "name") && typeof op.name === "string") {
        if (style && !isPending(style)) recordRename(ctx, "style", style.id, op.name);
        else if (ctx.phase === "preflight") {
          const ps = pendingStyleFor(ctx, op.style, kind);
          if (ps) ps.name = op.name;
        }
      }
      if (hasField(op, "paints")) {
        await validatePaintRefs(ctx, op.paints, "paints");
        await preflightShaderPaints(ctx, op.paints, "paints");
      }
      if (hasField(op, "effects")) await prepareEffects(ctx, op.effects, "effects");
      if (hasField(op, "layoutGrids")) validateLayoutGrids(op.layoutGrids, "layoutGrids");
      if (hasField(op, "bindings") || hasField(op, "fontName")) await preflightTextStyleFields(ctx, op);
      return style?.id;
    }
    case "deleteStyle": {
      checkFields(op, new Set(["op", "style", "type"]), "deleteStyle");
      let kind: StyleKind | undefined;
      if (hasField(op, "type")) {
        const t = String(op.type).toUpperCase();
        if (!STYLE_KINDS.includes(t as StyleKind)) throw new Error("type must be PAINT, TEXT, EFFECT or GRID");
        kind = t as StyleKind;
      }
      const style = await resolveStyle(ctx, op.style, kind);
      return style?.id;
    }
    case "applyStyle": {
      checkFields(op, new Set(["op", "id", "type", "style", "key", "fromNode", "detach", "range", "field"]), "applyStyle");
      const node = await resolveNodeRef(ctx, op.id, "id");
      const kind = String(op.type ?? "").toUpperCase() as StyleKind;
      if (!STYLE_KINDS.includes(kind)) throw new Error("type must be paint, text, effect or grid");
      const sources = ["style", "key", "fromNode"].filter((k) => hasField(op, k)).length + (op.detach === true ? 1 : 0);
      if (sources !== 1) throw new Error("applyStyle needs exactly one of style, key, fromNode or detach: true");
      if (kind === "TEXT" && node.type !== "TEXT") throw new Error(`A text style needs a TEXT node (got ${node.type})`);
      if (hasField(op, "range")) {
        if (kind !== "TEXT") throw new Error("range is only valid for a text style");
        if (node.type !== "TEXT") throw new Error("range needs a TEXT node");
        const r = op.range as any;
        if (!isObject(r) || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end <= r.start) throw new Error("range must be { start, end }");
        if (!isPending(node) && r.end > (node as TextNode).characters.length) {
          throw new Error(`range end ${r.end} exceeds the text length ${(node as TextNode).characters.length}`);
        }
      }
      if (hasField(op, "field") && kind !== "PAINT") throw new Error("field is only valid for a paint style");
      let style: BaseStyle | undefined;
      if (hasField(op, "style")) style = await resolveStyle(ctx, op.style, kind);
      if (hasField(op, "key")) {
        if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
        if (ctx.phase === "preflight") style = await resolveStyleKey(ctx, op.key, kind);
      }
      if (hasField(op, "fromNode")) {
        const src = await resolveNodeRef(ctx, op.fromNode, "fromNode");
        if (ctx.phase === "preflight" && !isPending(src)) {
          const id = styleIdOnNode(src, kind, op.field as string | undefined);
          if (!id) throw new Error(`Node ${src.id} has no ${kind} style${op.field ? ` on ${op.field}` : ""}`);
          if (kind === "TEXT") {
            const s = await ctx.api.getStyleByIdAsync(id);
            if (s && s.type === "TEXT" && s.fontName) await ensureFont(ctx, s.fontName);
          }
        }
      }
      if (op.detach === true && hasField(op, "range") && node.type !== "TEXT") throw new Error("range needs a TEXT node");
      if (!isPending(node)) {
        const n = node as any;
        if (kind === "PAINT") {
          const field = (op.field as string | undefined) ?? "fills";
          if (field === "strokes" && typeof n.setStrokeStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no strokes`);
          if (field !== "strokes" && typeof n.setFillStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no fills`);
        } else if (kind === "EFFECT") {
          if (typeof n.setEffectStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no effects`);
        } else if (kind === "GRID") {
          if (typeof n.setGridStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no layout grids`);
        }
      }
      if (kind === "TEXT") {
        if (!isPending(node)) await loadNodeFonts(ctx, node as TextNode);
        if (style && style.type === "TEXT") {
          const fn = (style as TextStyle).fontName;
          if (fn) await ensureFont(ctx, fn);
        }
      }
      return node.id;
    }
    case "bindVariable": {
      checkFields(op, new Set(["op", "id", "field", "variable", "start", "end"]), "bindVariable");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (typeof op.field !== "string" || !op.field) throw new Error("field is required");
      if (!hasField(op, "variable")) throw new Error("variable is required (a variable reference or null to unbind)");
      if (op.variable !== null) await resolveVariable(ctx, op.variable, "variable");
      await checkBindField(ctx, node, op);
      if (op.variable !== null) {
        const expected = bindFieldVariableType(String(op.field));
        const actual = await resolveVariableType(ctx, op.variable);
        if (expected && actual && actual !== expected) {
          throw new Error(`field "${op.field}" needs a ${expected} variable (got ${actual})`);
        }
      }
      if (!isPending(node) && node.type === "TEXT" && needsTextFonts(String(op.field))) await loadNodeFonts(ctx, node as TextNode);
      return node.id;
    }
    default:
      throw new Error(`Unsupported op "${opName}"`);
  }
}

async function applyTextStyleFields(ctx: Ctx, style: TextStyle, op: Record<string, any>): Promise<void> {
  for (const k of TEXT_STYLE_ASSIGN_FIELDS) if (hasField(op, k)) (style as any)[k] = op[k];
  if (isObject(op.bindings)) {
    for (const [field, ref] of Object.entries(op.bindings)) {
      const v = await resolveVariable(ctx, ref, `bindings.${field}`);
      style.setBoundVariable(field as any, v);
    }
  }
}

export async function executeVars(ctx: Ctx, op: ApplyOp, index: number): Promise<OpOutcome> {
  switch (op.op) {
    case "createCollection": {
      const col = ctx.api.variables.createVariableCollection(String(op.name));
      registerRef(ctx, op.ref, "COLLECTION", index, col.id, String(op.name));
      return { id: col.id };
    }
    case "renameCollection": {
      const col = await resolveCollection(ctx, op.collection);
      col.name = String(op.name);
      return { id: col.id };
    }
    case "deleteCollection": {
      const col = await resolveCollection(ctx, op.collection);
      col.remove();
      return { id: col.id };
    }
    case "addMode": {
      const col = await resolveCollection(ctx, op.collection);
      const modeId = col.addMode(String(op.name));
      return { id: modeId };
    }
    case "renameMode": {
      const col = await resolveCollection(ctx, op.collection);
      const modeId = resolveModeId(col, op.mode);
      col.renameMode(modeId, String(op.name));
      return { id: modeId };
    }
    case "removeMode": {
      const col = await resolveCollection(ctx, op.collection);
      const modeId = resolveModeId(col, op.mode);
      col.removeMode(modeId);
      return { id: modeId };
    }
    case "createVariable": {
      const col = await resolveCollection(ctx, op.collection);
      const type = String(op.type);
      const pairs: [string, unknown][] = [];
      let defaultCovered = false;
      for (const [modeKey, raw] of Object.entries(op.values as Record<string, unknown>)) {
        const modeId = modeKey === "default" ? col.defaultModeId : resolveModeId(col, modeKey);
        if (modeId === col.defaultModeId) defaultCovered = true;
        pairs.push([modeId, raw]);
      }
      if (!defaultCovered) throw new Error("values needs a value for the default mode");
      const v = ctx.api.variables.createVariable(String(op.name), col, type as VariableResolvedDataType);
      if (hasField(op, "description")) v.description = String(op.description);
      if (Array.isArray(op.scopes)) v.scopes = op.scopes as any;
      if (isObject(op.codeSyntax)) setCodeSyntax(v, op.codeSyntax);
      for (const [modeId, raw] of pairs) v.setValueForMode(modeId, await variableValue(ctx, v, raw));
      registerRef(ctx, op.ref, "VARIABLE", index, v.id, String(op.name));
      return { id: v.id };
    }
    case "setVariableValue": {
      const v = await resolveVariable(ctx, op.variable, "variable");
      const col = await ctx.api.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      if (!col) throw new Error(`Collection of variable ${v.id} not found`);
      const modeId = hasField(op, "mode") ? resolveModeId(col, op.mode) : col.defaultModeId;
      v.setValueForMode(modeId, await variableValue(ctx, v, op.value));
      return { id: v.id };
    }
    case "updateVariable": {
      const v = await resolveVariable(ctx, op.variable, "variable");
      if (hasField(op, "name")) v.name = String(op.name);
      if (hasField(op, "description")) v.description = String(op.description);
      if (Array.isArray(op.scopes)) v.scopes = op.scopes as any;
      if (isObject(op.codeSyntax)) setCodeSyntax(v, op.codeSyntax);
      return { id: v.id };
    }
    case "deleteVariable": {
      const v = await resolveVariable(ctx, op.variable, "variable");
      v.remove();
      return { id: v.id };
    }
    case "importVariable": {
      const v = await ctx.api.variables.importVariableByKeyAsync(String(op.key));
      registerRef(ctx, op.ref, "VARIABLE", index, v.id);
      return { id: v.id };
    }
    case "setNodeMode": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const col = await resolveCollection(ctx, op.collection);
      const modeId = resolveModeId(col, op.mode);
      (node as any).setExplicitVariableModeForCollection(col, modeId);
      return { id: node.id };
    }
    case "clearNodeMode": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const col = await resolveCollection(ctx, op.collection);
      (node as any).clearExplicitVariableModeForCollection(col);
      return { id: node.id };
    }
    case "createPaintStyle": {
      const s = ctx.api.createPaintStyle();
      s.name = String(op.name);
      if (hasField(op, "description")) s.description = String(op.description);
      s.paints = await preparePaints(ctx, op.paints, "paints");
      registerRef(ctx, op.ref, "STYLE_PAINT", index, s.id);
      return { id: s.id };
    }
    case "createTextStyle": {
      const s = ctx.api.createTextStyle();
      s.name = String(op.name);
      if (hasField(op, "description")) s.description = String(op.description);
      if (hasField(op, "fontName")) await ensureFont(ctx, op.fontName);
      await applyTextStyleFields(ctx, s, op);
      registerRef(ctx, op.ref, "STYLE_TEXT", index, s.id);
      return { id: s.id };
    }
    case "createEffectStyle": {
      const s = ctx.api.createEffectStyle();
      s.name = String(op.name);
      if (hasField(op, "description")) s.description = String(op.description);
      s.effects = await prepareEffects(ctx, op.effects, "effects");
      registerRef(ctx, op.ref, "STYLE_EFFECT", index, s.id);
      return { id: s.id };
    }
    case "createGridStyle": {
      const s = ctx.api.createGridStyle();
      s.name = String(op.name);
      if (hasField(op, "description")) s.description = String(op.description);
      s.layoutGrids = op.layoutGrids as LayoutGrid[];
      registerRef(ctx, op.ref, "STYLE_GRID", index, s.id);
      return { id: s.id };
    }
    case "updateStyle": {
      const kind = hasField(op, "type") ? (String(op.type).toUpperCase() as StyleKind) : undefined;
      const s = await resolveStyle(ctx, op.style, kind);
      if (hasField(op, "name")) s.name = String(op.name);
      if (hasField(op, "description")) s.description = String(op.description);
      if (s.type === "PAINT") {
        if (hasField(op, "paints")) (s as PaintStyle).paints = await preparePaints(ctx, op.paints, "paints");
      } else if (s.type === "TEXT") {
        if (hasField(op, "fontName")) await ensureFont(ctx, op.fontName);
        await applyTextStyleFields(ctx, s as TextStyle, op);
      } else if (s.type === "EFFECT") {
        if (hasField(op, "effects")) (s as EffectStyle).effects = await prepareEffects(ctx, op.effects, "effects");
      } else if (s.type === "GRID") {
        if (hasField(op, "layoutGrids")) (s as GridStyle).layoutGrids = op.layoutGrids as LayoutGrid[];
      }
      return { id: s.id };
    }
    case "deleteStyle": {
      const kind = hasField(op, "type") ? (String(op.type).toUpperCase() as StyleKind) : undefined;
      const s = await resolveStyle(ctx, op.style, kind);
      s.remove();
      return { id: s.id };
    }
    case "applyStyle": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const kind = String(op.type).toUpperCase() as StyleKind;
      let style: BaseStyle | null = null;
      if (op.detach !== true) {
        if (hasField(op, "style")) style = await resolveStyle(ctx, op.style, kind, "style");
        else if (hasField(op, "key")) style = await resolveStyleKey(ctx, String(op.key), kind);
        else if (hasField(op, "fromNode")) {
          const src = await resolveNodeRef(ctx, op.fromNode, "fromNode");
          const id = styleIdOnNode(src, kind, op.field as string | undefined);
          if (!id) throw new Error(`Node ${src.id} has no ${kind} style${op.field ? ` on ${op.field}` : ""}`);
          const s = await ctx.api.getStyleByIdAsync(id);
          if (!s) throw new Error(`Style ${id} not found`);
          if (s.type !== kind) throw new Error(`Node ${src.id} style is ${s.type}, not ${kind}`);
          style = s;
        }
      }
      const id = style ? style.id : "";
      const n = node as any;
      if (kind === "PAINT") {
        if (op.field === "strokes") {
          if (typeof n.setStrokeStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no strokes`);
          await n.setStrokeStyleIdAsync(id);
        } else {
          if (typeof n.setFillStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no fills`);
          await n.setFillStyleIdAsync(id);
        }
      } else if (kind === "TEXT") {
        if (node.type !== "TEXT") throw new Error(`A text style needs a TEXT node (got ${node.type})`);
        const text = node as TextNode;
        await loadNodeFonts(ctx, text);
        if (style && style.type === "TEXT") {
          const fn = (style as TextStyle).fontName;
          if (fn) await ensureFont(ctx, fn);
        }
        if (hasField(op, "range")) {
          const r = op.range as any;
          if (r.end > text.characters.length) throw new Error(`range end ${r.end} exceeds the text length ${text.characters.length}`);
          await text.setRangeTextStyleIdAsync(r.start, r.end, id);
        } else {
          await text.setTextStyleIdAsync(id);
        }
      } else if (kind === "EFFECT") {
        if (typeof n.setEffectStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no effects`);
        await n.setEffectStyleIdAsync(id);
      } else {
        if (typeof n.setGridStyleIdAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) has no layout grids`);
        await n.setGridStyleIdAsync(id);
      }
      return { id: node.id };
    }
    case "bindVariable": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      await checkBindField(ctx, node, op);
      if (node.type === "TEXT" && needsTextFonts(String(op.field))) await loadNodeFonts(ctx, node as TextNode);
      await applyBindVariable(ctx, node, op);
      return { id: node.id };
    }
    default:
      throw new Error(`Unsupported op "${op.op}"`);
  }
}
