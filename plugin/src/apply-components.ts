/// <reference types="@figma/plugin-typings" />

/** Component, instance, variant, component-property and reaction ops. */

import {
  COMPONENT_PROPERTY_TYPES,
  CONTAINER_NODE_TYPES,
} from "../../src/shared/apply";
import type { ApplyOp } from "../../src/shared/protocol";
import {
  applyNodeProps,
  checkFields,
  effectiveName,
  ensureAllPages,
  hasField,
  isObject,
  isPending,
  loadNode,
  NODE_FIELD_SET,
  preflightNodeFields,
  propertyDefinitionsOf,
  propertyOwnerOf,
  recordPendingNodeFields,
  registerPending,
  registerRef,
  resolveComponentPropertyReferences,
  resolveNodeRef,
  resolveParent,
  resolvePropertyName,
  resolveReactions,
  resolveVariable,
  setRefParentType,
  validateReactions,
  type Ctx,
  type OpOutcome,
  type PendingProperty,
} from "./apply-core";

const COMPONENT_OPS = new Set([
  "createComponent",
  "convertToComponent",
  "createInstance",
  "importComponent",
  "importComponentSet",
  "setInstanceProperties",
  "swapComponent",
  "resetOverrides",
  "detachInstance",
  "addComponentProperty",
  "editComponentProperty",
  "deleteComponentProperty",
  "combineVariants",
  "setComponentPropertyReferences",
  "setReactions",
]);

export function isComponentOp(name: string): boolean {
  return COMPONENT_OPS.has(name);
}

async function nodeForPreflight(ctx: Ctx, value: unknown, field: string, expected?: string): Promise<BaseNode | undefined> {
  if (typeof value === "string" && value.startsWith("$")) {
    const entry = ctx.refs.get(value.slice(1));
    if (!entry) throw new Error(`Unknown ref "${value}" (refs must be defined by an earlier op)`);
    if (expected && entry.type !== expected) throw new Error(`"${value}" is ${entry.type}, not ${expected}`);
    if (ctx.phase === "preflight") return { id: value, type: entry.type, __pendingRef: true } as unknown as BaseNode;
  }
  const n = await resolveNodeRef(ctx, value, field);
  if (expected && n.type !== expected) throw new Error(`${field} ${n.id} is ${n.type}, not ${expected}`);
  return n;
}

async function findLocalByName(ctx: Ctx, name: string, type: "COMPONENT" | "COMPONENT_SET"): Promise<any> {
  await ensureAllPages(ctx);
  let comps: any[] = [];
  try {
    comps = (ctx.api.root as any).findAllWithCriteria({ types: [type] });
  } catch {
    for (const page of ctx.api.root.children) {
      try {
        comps.push(...(page as any).findAllWithCriteria({ types: [type] }));
      } catch {
        /* unloaded page */
      }
    }
  }
  const nameOf = (c: any) => effectiveName(ctx, "node", c.id, c.name);
  const exact = comps.filter((c) => nameOf(c) === name);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`Multiple local ${type === "COMPONENT" ? "components" : "component sets"} named "${name}" (${exact.map((c) => c.id).join(", ")}); use an id or key`);
  // Components created earlier in this batch exist only after preflight.
  if (ctx.phase === "preflight") {
    const pending = ctx.pending.filter((p) => p.kind === type);
    const pe = pending.filter((p) => p.name === name);
    if (pe.length === 1) return { id: "$" + name, type, __pendingRef: true };
    if (pe.length > 1) throw new Error(`Multiple local ${type === "COMPONENT" ? "components" : "component sets"} named "${name}"; use an id or key`);
  }
  const ci = comps.filter((c) => String(nameOf(c)).toLowerCase() === name.toLowerCase());
  if (ci.length === 1) return ci[0];
  if (ctx.phase === "preflight") {
    const pending = ctx.pending.filter((p) => p.kind === type);
    const pci = pending.filter((p) => p.name.toLowerCase() === name.toLowerCase());
    if (pci.length === 1) return { id: "$" + name, type, __pendingRef: true };
  }
  throw new Error(`No local ${type === "COMPONENT" ? "component" : "component set"} named "${name}". Pass an id, $ref, key or fromInstance.`);
}

async function findLocalComponentByName(ctx: Ctx, name: string): Promise<ComponentNode> {
  return (await findLocalByName(ctx, name, "COMPONENT")) as ComponentNode;
}

async function resolveComponent(ctx: Ctx, op: Record<string, any>): Promise<ComponentNode> {
  if (hasField(op, "fromInstance")) {
    const inst = await nodeForPreflight(ctx, op.fromInstance, "fromInstance", "INSTANCE");
    if (!inst || isPending(inst)) return undefined as unknown as ComponentNode;
    const main = await (inst as InstanceNode).getMainComponentAsync();
    if (!main) throw new Error(`Instance ${inst.id} has no main component`);
    return main;
  }
  if (hasField(op, "key")) {
    if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
    // Importing a library component writes to the file; preflight defers it to execute.
    if (ctx.phase === "preflight") return undefined as unknown as ComponentNode;
    const comp = await ctx.api.importComponentByKeyAsync(op.key);
    if (!comp) throw new Error(`No library component with key "${op.key}"`);
    return comp;
  }
  if (hasField(op, "componentSet")) {
    if (!isObject(op.variant)) throw new Error("componentSet needs variant { Property: Value }");
    let setNode: BaseNode | undefined;
    const value = op.componentSet;
    if (typeof value === "string" && !value.startsWith("$")) {
      const loaded = await loadNode(ctx, value);
      if (loaded) {
        if (loaded.type !== "COMPONENT_SET") throw new Error(`componentSet ${loaded.id} is ${loaded.type}, not a COMPONENT_SET`);
        setNode = loaded;
      } else {
        const found = await findLocalByName(ctx, value, "COMPONENT_SET");
        if (found.type !== "COMPONENT_SET") throw new Error(`componentSet ${found.id} is ${found.type}, not a COMPONENT_SET`);
        setNode = found;
      }
    } else {
      setNode = await nodeForPreflight(ctx, value, "componentSet", "COMPONENT_SET");
    }
    if (!setNode || isPending(setNode)) return undefined as unknown as ComponentNode;
    const kids = ((setNode as any).children ?? []) as any[];
    const matches = kids.filter((c) => c.type === "COMPONENT" && isObject(c.variantProperties) && Object.entries(op.variant).every(([k, v]) => c.variantProperties[k] === v));
    if (matches.length === 1) return matches[0] as ComponentNode;
    if (matches.length > 1) throw new Error(`Multiple variants in "${setNode.name}" match ${JSON.stringify(op.variant)}`);
    const options = kids.filter((c) => c.type === "COMPONENT").map((c) => c.name);
    throw new Error(`No variant in "${setNode.name}" matches ${JSON.stringify(op.variant)}. Variants: ${options.join(", ")}`);
  }
  if (hasField(op, "component")) {
    const value = op.component;
    if (typeof value !== "string" || !value) throw new Error("component must be a node id, name or $ref");
    if (value.startsWith("$")) {
      const entry = ctx.refs.get(value.slice(1));
      if (!entry) throw new Error(`Unknown ref "${value}" (refs must be defined by an earlier op)`);
      if (entry.type !== "COMPONENT") throw new Error(`"${value}" is ${entry.type}, not a COMPONENT`);
      if (ctx.phase === "preflight") return undefined as unknown as ComponentNode;
      const n = await resolveNodeRef(ctx, value, "component");
      return n as ComponentNode;
    }
    const node = await loadNode(ctx, value);
    if (node) {
      if (node.type !== "COMPONENT") throw new Error(`Node ${value} is ${node.type}, not a COMPONENT`);
      return node as ComponentNode;
    }
    return findLocalComponentByName(ctx, value);
  }
  throw new Error("component is required (component, key, fromInstance or componentSet+variant)");
}

function validatePreferredValues(v: unknown, path: string): void {
  if (!Array.isArray(v)) throw new Error(`${path} must be an array`);
  v.forEach((p: unknown, i: number) => {
    if (!isObject(p) || (p.type !== "COMPONENT" && p.type !== "COMPONENT_SET") || typeof p.key !== "string" || !p.key) {
      throw new Error(`${path}[${i}] must be { type: "COMPONENT" | "COMPONENT_SET", key }`);
    }
  });
}

function validateSlotSettings(v: unknown, path: string): void {
  if (!isObject(v)) throw new Error(`${path} must be an object`);
  for (const key of Object.keys(v)) {
    if (!["stretchChildOnInsert", "displayEmptyByDefault", "minChildren", "maxChildren", "allowPreferredValuesOnly"].includes(key)) {
      throw new Error(`${path}.${key} is not a slot setting`);
    }
  }
  for (const key of ["stretchChildOnInsert", "displayEmptyByDefault", "allowPreferredValuesOnly"]) {
    if (v[key] !== undefined && typeof v[key] !== "boolean") throw new Error(`${path}.${key} must be true or false`);
  }
  for (const key of ["minChildren", "maxChildren"]) {
    if (v[key] !== undefined && v[key] !== null && (typeof v[key] !== "number" || !Number.isInteger(v[key]) || v[key] < 0)) {
      throw new Error(`${path}.${key} must be a non-negative integer or null`);
    }
  }
}

function propertyOptionsOf(op: Record<string, any>): Record<string, any> {
  const opts: Record<string, any> = isObject(op.options) ? { ...op.options } : {};
  for (const key of ["preferredValues", "description", "slotSettings"]) {
    if (hasField(op, key)) opts[key] = op[key];
  }
  return opts;
}

function propertyDefOf(owner: BaseNode | undefined, prop: string): any | undefined {
  const defs = propertyDefinitionsOf(owner);
  if (!defs) return undefined;
  if (Object.prototype.hasOwnProperty.call(defs, prop)) return defs[prop];
  const matches = Object.keys(defs).filter((k) => k.split("#")[0] === prop.split("#")[0]);
  return matches.length === 1 ? defs[matches[0]!] : undefined;
}

function renamePendingProperty(ctx: Ctx, node: BaseNode, prop: string, newName: string): void {
  const list = ctx.pendingProperties.get(node.id);
  if (!list) return;
  for (const p of list) {
    if (p.name === prop || p.name.split("#")[0] === prop.split("#")[0]) p.name = newName;
  }
}

function validatePropertyOptions(op: Record<string, any>): void {
  if (hasField(op, "options") && !isObject(op.options)) throw new Error("options must be an object");
  const opts = isObject(op.options) ? op.options : {};
  for (const key of Object.keys(opts)) {
    if (!["preferredValues", "description", "slotSettings"].includes(key)) throw new Error(`options.${key} is not a component property option`);
  }
  for (const key of ["preferredValues", "slotSettings"]) {
    if (hasField(opts, key)) (key === "preferredValues" ? validatePreferredValues : validateSlotSettings)(opts[key], `options.${key}`);
  }
  if (hasField(opts, "description") && typeof opts.description !== "string") throw new Error("options.description must be a string");
  if (hasField(op, "preferredValues")) validatePreferredValues(op.preferredValues, "preferredValues");
  if (hasField(op, "slotSettings")) validateSlotSettings(op.slotSettings, "slotSettings");
  if (hasField(op, "description") && typeof op.description !== "string") throw new Error("description must be a string");
}

async function groupParent(ctx: Ctx, nodes: BaseNode[], parentRef: unknown): Promise<BaseNode> {
  if (parentRef !== undefined) return resolveParent(ctx, parentRef);
  const p = nodes[0]?.parent;
  if (!p || !("appendChild" in p)) throw new Error("parent is required (the components have no shared parent)");
  return p;
}

export async function preflightComponents(ctx: Ctx, opName: string, op: ApplyOp, index: number): Promise<string | undefined> {
  switch (opName) {
    case "createComponent": {
      checkFields(op, new Set(["op", "ref", "parent", ...NODE_FIELD_SET]), "createComponent");
      if (typeof op.parent !== "string" || !op.parent) throw new Error("parent is required (node id, page id, $ref or page:Name)");
      const parent = await resolveParent(ctx, op.parent);
      await preflightNodeFields(ctx, op, "COMPONENT", { parentType: parent.type });
      const name = typeof op.name === "string" ? op.name : undefined;
      registerRef(ctx, op.ref, "COMPONENT", index, undefined, name);
      setRefParentType(ctx, op.ref, parent.type);
      recordPendingNodeFields(ctx, op.ref, op);
      if (name) registerPending(ctx, { kind: "COMPONENT", name, id: typeof op.ref === "string" ? "$" + op.ref : `component#${index}` });
      return undefined;
    }
    case "convertToComponent": {
      checkFields(op, new Set(["op", "ref", "id"]), "convertToComponent");
      const node = await nodeForPreflight(ctx, op.id, "id");
      if (node) {
        if (node.type === "DOCUMENT" || node.type === "PAGE") throw new Error(`Cannot convert a ${node.type} node to a component`);
        if (node.type === "COMPONENT") throw new Error(`Node ${node.id} is already a COMPONENT`);
        if (node.type === "INSTANCE") throw new Error("Cannot convert an INSTANCE to a component; detach it first");
      }
      let name: string | undefined;
      if (isPending(node)) {
        name = typeof op.id === "string" && op.id.startsWith("$") ? ctx.refs.get(op.id.slice(1))?.name : undefined;
      } else if (node) {
        name = typeof (node as any).name === "string" ? (node as any).name : undefined;
      }
      registerRef(ctx, op.ref, "COMPONENT", index, undefined, name);
      if (isPending(node) && typeof op.id === "string" && op.id.startsWith("$") && typeof op.ref === "string") {
        const src = ctx.refs.get(op.id.slice(1));
        const dst = ctx.refs.get(op.ref);
        if (src && dst) {
          dst.parentType = src.parentType;
          if (src.pendingFields) dst.pendingFields = { ...src.pendingFields };
        }
      }
      if (name) registerPending(ctx, { kind: "COMPONENT", name, id: typeof op.ref === "string" ? "$" + op.ref : `component#${index}` });
      return node?.id;
    }
    case "createInstance": {
      checkFields(op, new Set(["op", "ref", "component", "key", "fromInstance", "componentSet", "variant", "parent", "x", "y", "name"]), "createInstance");
      if (typeof op.parent !== "string" || !op.parent) throw new Error("parent is required (node id, page id, $ref or page:Name)");
      const parent = await resolveParent(ctx, op.parent);
      if (parent.type !== "PAGE" && !CONTAINER_NODE_TYPES.has(parent.type)) throw new Error(`Node ${parent.id} (${parent.type}) cannot contain children`);
      const sources = ["component", "key", "fromInstance", "componentSet"].filter((k) => hasField(op, k));
      if (sources.length !== 1) throw new Error("createInstance needs exactly one of component, key, fromInstance or componentSet");
      if (hasField(op, "componentSet") && !hasField(op, "variant")) throw new Error("componentSet needs variant { Property: Value }");
      if (hasField(op, "variant") && (!isObject(op.variant) || Object.values(op.variant).some((v) => typeof v !== "string"))) throw new Error("variant must be an object of string values");
      const comp = await resolveComponent(ctx, op);
      registerRef(ctx, op.ref, "INSTANCE", index);
      setRefParentType(ctx, op.ref, parent.type);
      const instEntry = typeof op.ref === "string" ? ctx.refs.get(op.ref) : undefined;
      if (instEntry) {
        if (comp && !isPending(comp) && typeof comp.id === "string") {
          instEntry.mainComponentId = comp.id;
        } else if (typeof op.component === "string") {
          if (op.component.startsWith("$")) instEntry.mainPendingKey = op.component;
          else {
            const ent = ctx.pending.find((p) => p.kind === "COMPONENT" && p.name === op.component);
            if (ent) instEntry.mainPendingKey = ent.id;
          }
        }
      }
      return undefined;
    }
    case "importComponent": {
      checkFields(op, new Set(["op", "key", "ref"]), "importComponent");
      if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
      registerRef(ctx, op.ref, "COMPONENT", index);
      return undefined;
    }
    case "importComponentSet": {
      checkFields(op, new Set(["op", "key", "ref"]), "importComponentSet");
      if (typeof op.key !== "string" || !op.key) throw new Error("key must be a non-empty string");
      registerRef(ctx, op.ref, "COMPONENT_SET", index);
      return undefined;
    }
    case "setInstanceProperties": {
      checkFields(op, new Set(["op", "id", "properties"]), "setInstanceProperties");
      const node = await nodeForPreflight(ctx, op.id, "id", "INSTANCE");
      if (!isObject(op.properties)) throw new Error("properties must be an object");
      if (node) {
        let owner: BaseNode | undefined;
        let pendingDefs: PendingProperty[] | undefined;
        if (isPending(node)) {
          const entry = node.id.startsWith("$") ? ctx.refs.get(node.id.slice(1)) : undefined;
          if (entry?.mainComponentId) {
            const main = await loadNode(ctx, entry.mainComponentId);
            if (main) owner = await propertyOwnerOf(main);
          } else if (entry?.mainPendingKey) {
            pendingDefs = ctx.pendingProperties.get(entry.mainPendingKey) ?? [];
          }
        } else {
          owner = await propertyOwnerOf(node);
        }
        for (const [k, v] of Object.entries(op.properties)) {
          const prop = resolvePropertyName(ctx, owner, k);
          let def = propertyDefOf(owner, prop);
          if (!def && pendingDefs) {
            const matches = pendingDefs.filter((p) => p.name === prop || p.name.split("#")[0] === prop.split("#")[0]);
            if (matches.length === 1) def = { type: matches[0]!.type };
            else if (matches.length > 1) throw new Error(`Ambiguous component property "${k}"`);
            else throw new Error(`No component property "${k}". Properties: ${pendingDefs.map((p) => p.name).join(", ") || "(none)"}`);
          }
          if (def) {
            if (def.type === "SLOT") throw new Error(`properties.${k}: SLOT properties cannot be set with setProperties`);
            if (!isObject(v)) {
              if (def.type === "BOOLEAN" && typeof v !== "boolean") throw new Error(`properties.${k} must be true or false (BOOLEAN)`);
              if ((def.type === "TEXT" || def.type === "INSTANCE_SWAP" || def.type === "VARIANT") && typeof v !== "string") {
                throw new Error(`properties.${k} must be a string (${def.type})`);
              }
              if (def.type === "VARIANT" && typeof v === "string" && Array.isArray(def.variantOptions) && def.variantOptions.length && !def.variantOptions.includes(v)) {
                throw new Error(`properties.${k} must be one of: ${def.variantOptions.join(", ")}`);
              }
            }
          }
          if (isObject(v)) {
            if (typeof v.variable !== "string") throw new Error(`properties.${k}.variable must be a string`);
            await resolveVariable(ctx, v.variable, `properties.${k}.variable`);
          } else if (typeof v === "string") {
            if (v.startsWith("$") && def?.type !== "TEXT" && def?.type !== "VARIANT") {
              const entry = ctx.refs.get(v.slice(1));
              if (entry) {
                if (entry.type !== "COMPONENT") throw new Error(`properties.${k} "${v}" is not a component (${entry.type})`);
              } else if (def?.type === "INSTANCE_SWAP") {
                throw new Error(`properties.${k}: unknown ref "${v}" (refs must be defined by an earlier op)`);
              }
            }
          } else if (typeof v !== "boolean") {
            throw new Error(`properties.${k} must be a string, boolean or { variable }`);
          }
        }
      }
      return node?.id;
    }
    case "swapComponent": {
      checkFields(op, new Set(["op", "id", "component", "key", "fromInstance"]), "swapComponent");
      const node = await nodeForPreflight(ctx, op.id, "id", "INSTANCE");
      const sources = ["component", "key", "fromInstance"].filter((k) => hasField(op, k));
      if (sources.length !== 1) throw new Error("swapComponent needs exactly one of component, key or fromInstance");
      await resolveComponent(ctx, op);
      return node?.id;
    }
    case "resetOverrides": {
      checkFields(op, new Set(["op", "id"]), "resetOverrides");
      const node = await nodeForPreflight(ctx, op.id, "id", "INSTANCE");
      return node?.id;
    }
    case "detachInstance": {
      checkFields(op, new Set(["op", "ref", "id"]), "detachInstance");
      const node = await nodeForPreflight(ctx, op.id, "id", "INSTANCE");
      registerRef(ctx, op.ref, "FRAME", index);
      if (isPending(node) && typeof op.id === "string" && op.id.startsWith("$") && typeof op.ref === "string") {
        const src = ctx.refs.get(op.id.slice(1));
        const dst = ctx.refs.get(op.ref);
        if (src && dst) {
          dst.parentType = src.parentType;
          if (src.pendingFields) dst.pendingFields = { ...src.pendingFields };
        }
      }
      return node?.id;
    }
    case "addComponentProperty": {
      checkFields(op, new Set(["op", "ref", "id", "name", "type", "defaultValue", "options", "preferredValues", "description", "slotSettings"]), "addComponentProperty");
      const node = await nodeForPreflight(ctx, op.id, "id");
      if (node && node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") throw new Error(`addComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${node.type})`);
      if (typeof op.name !== "string" || !op.name) throw new Error("name must be a non-empty string");
      if (typeof op.type !== "string" || !COMPONENT_PROPERTY_TYPES.includes(op.type as any)) throw new Error(`type must be one of: ${COMPONENT_PROPERTY_TYPES.join(", ")}`);
      if (hasField(op, "defaultValue") && typeof op.defaultValue !== "string" && typeof op.defaultValue !== "boolean") throw new Error("defaultValue must be a string or boolean");
      if (op.type === "BOOLEAN" || op.type === "TEXT" || op.type === "INSTANCE_SWAP") {
        if (!hasField(op, "defaultValue")) throw new Error(`defaultValue is required for type ${op.type}`);
      } else if (hasField(op, "defaultValue")) {
        throw new Error(`defaultValue is not supported for type ${op.type}`);
      }
      if (op.type === "BOOLEAN" && hasField(op, "defaultValue") && typeof op.defaultValue !== "boolean") throw new Error("defaultValue must be true or false for BOOLEAN");
      if ((op.type === "TEXT" || op.type === "INSTANCE_SWAP") && hasField(op, "defaultValue") && typeof op.defaultValue !== "string") throw new Error(`defaultValue must be a string for ${op.type}`);
      validatePropertyOptions(op);
      registerRef(ctx, op.ref, "PROPERTY", index, undefined, String(op.name));
      if (node) {
        const list = ctx.pendingProperties.get(node.id) ?? [];
        list.push({ name: String(op.name), type: String(op.type) });
        ctx.pendingProperties.set(node.id, list);
      }
      return node?.id;
    }
    case "editComponentProperty": {
      checkFields(op, new Set(["op", "id", "property", "name", "defaultValue", "preferredValues", "description", "slotSettings"]), "editComponentProperty");
      const node = await nodeForPreflight(ctx, op.id, "id");
      if (node && node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") throw new Error(`editComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${node.type})`);
      if (typeof op.property !== "string" || !op.property) throw new Error("property is required");
      const prop = node ? resolvePropertyName(ctx, node, op.property) : undefined;
      const def = prop ? propertyDefOf(node, prop) : undefined;
      if (hasField(op, "name") && (typeof op.name !== "string" || !op.name)) throw new Error("name must be a non-empty string");
      if (hasField(op, "name") && typeof op.name === "string" && node && prop) renamePendingProperty(ctx, node, prop, op.name);
      if (hasField(op, "defaultValue") && typeof op.defaultValue !== "string" && typeof op.defaultValue !== "boolean") throw new Error("defaultValue must be a string or boolean");
      if (hasField(op, "defaultValue") && def) {
        if (def.type === "VARIANT" || def.type === "SLOT") throw new Error(`defaultValue is not supported for ${def.type} properties`);
        if (def.type === "BOOLEAN" && typeof op.defaultValue !== "boolean") throw new Error("defaultValue must be true or false for BOOLEAN");
        if ((def.type === "TEXT" || def.type === "INSTANCE_SWAP") && typeof op.defaultValue !== "string") throw new Error(`defaultValue must be a string for ${def.type}`);
      }
      if (hasField(op, "preferredValues")) {
        validatePreferredValues(op.preferredValues, "preferredValues");
        if (def && def.type !== "INSTANCE_SWAP" && def.type !== "SLOT") throw new Error(`preferredValues is not supported for ${def.type} properties`);
      }
      if (hasField(op, "slotSettings")) {
        validateSlotSettings(op.slotSettings, "slotSettings");
        if (def && def.type !== "SLOT") throw new Error(`slotSettings is only supported for SLOT properties`);
      }
      if (hasField(op, "description")) {
        if (typeof op.description !== "string") throw new Error("description must be a string");
        if (def && def.type !== "SLOT") throw new Error("description is only supported for SLOT properties");
      }
      return node?.id;
    }
    case "deleteComponentProperty": {
      checkFields(op, new Set(["op", "id", "property"]), "deleteComponentProperty");
      const node = await nodeForPreflight(ctx, op.id, "id");
      if (node && node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") throw new Error(`deleteComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${node.type})`);
      if (typeof op.property !== "string" || !op.property) throw new Error("property is required");
      const prop = node ? resolvePropertyName(ctx, node, op.property) : undefined;
      const def = prop ? propertyDefOf(node, prop) : undefined;
      if (def && def.type === "VARIANT") throw new Error("deleteComponentProperty does not support VARIANT properties");
      return node?.id;
    }
    case "combineVariants": {
      checkFields(op, new Set(["op", "ref", "ids", "parent", "index"]), "combineVariants");
      if (!Array.isArray(op.ids) || !op.ids.length) throw new Error("ids must be a non-empty array");
      const comps: BaseNode[] = [];
      for (const id of op.ids) {
        const n = await nodeForPreflight(ctx, id, "ids", "COMPONENT");
        if (n) comps.push(n);
      }
      if (comps.length) {
        // Inputs created earlier in this batch have no real parent until execute.
        if (op.parent !== undefined || !comps.some(isPending)) {
          const parent = await groupParent(ctx, comps, op.parent);
          if (parent.type !== "PAGE" && !CONTAINER_NODE_TYPES.has(parent.type)) throw new Error(`Node ${parent.id} (${parent.type}) cannot contain children`);
        }
      } else if (op.parent !== undefined) await resolveParent(ctx, op.parent);
      if (hasField(op, "index") && (!Number.isInteger(op.index) || (op.index as number) < 0)) throw new Error("index must be a non-negative integer");
      registerRef(ctx, op.ref, "COMPONENT_SET", index);
      return undefined;
    }
    case "setComponentPropertyReferences": {
      checkFields(op, new Set(["op", "id", "references"]), "setComponentPropertyReferences");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (!isObject(op.references)) throw new Error("references must be an object");
      for (const [k, v] of Object.entries(op.references)) {
        if (!["visible", "characters", "mainComponent", "slotContentId"].includes(k)) throw new Error(`references.${k} is not a supported reference field`);
        if (typeof v !== "string" || !v) throw new Error(`references.${k} must be a property name`);
      }
      await resolveComponentPropertyReferences(ctx, node, op.references);
      return node.id;
    }
    case "setReactions": {
      checkFields(op, new Set(["op", "id", "reactions"]), "setReactions");
      const node = await resolveNodeRef(ctx, op.id, "id");
      await validateReactions(ctx, op.reactions);
      if (!isPending(node) && typeof (node as any).setReactionsAsync !== "function") throw new Error(`Node ${node.id} (${node.type}) does not support reactions`);
      return node.id;
    }
    default:
      throw new Error(`Unsupported op "${opName}"`);
  }
}

export async function executeComponents(ctx: Ctx, op: ApplyOp, index: number): Promise<OpOutcome> {
  switch (op.op) {
    case "createComponent": {
      const parent = await resolveParent(ctx, op.parent);
      const node = ctx.api.createComponent();
      (parent as ChildrenMixin).appendChild(node);
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(op)) if (!["op", "ref", "parent"].includes(k)) props[k] = op[k];
      await applyNodeProps(ctx, node, props);
      registerRef(ctx, op.ref, "COMPONENT", index, node.id);
      return { id: node.id };
    }
    case "convertToComponent": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const comp = ctx.api.createComponentFromNode(node as SceneNode);
      registerRef(ctx, op.ref, "COMPONENT", index, comp.id);
      return { id: comp.id };
    }
    case "createInstance": {
      const parent = await resolveParent(ctx, op.parent);
      const comp = await resolveComponent(ctx, op);
      const inst = comp.createInstance();
      (parent as ChildrenMixin).appendChild(inst);
      const props: Record<string, unknown> = {};
      if (hasField(op, "name")) props.name = op.name;
      if (hasField(op, "x")) props.x = op.x;
      if (hasField(op, "y")) props.y = op.y;
      if (Object.keys(props).length) await applyNodeProps(ctx, inst, props);
      registerRef(ctx, op.ref, "INSTANCE", index, inst.id);
      return { id: inst.id };
    }
    case "importComponent": {
      const comp = await ctx.api.importComponentByKeyAsync(String(op.key));
      registerRef(ctx, op.ref, "COMPONENT", index, comp.id);
      return { id: comp.id };
    }
    case "importComponentSet": {
      const set = await ctx.api.importComponentSetByKeyAsync(String(op.key));
      registerRef(ctx, op.ref, "COMPONENT_SET", index, set.id);
      return { id: set.id };
    }
    case "setInstanceProperties": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "INSTANCE") throw new Error(`setInstanceProperties needs an INSTANCE node (got ${resolvedNode.type})`);
      const node = resolvedNode as InstanceNode;
      const owner = await propertyOwnerOf(node);
      const resolved: Record<string, any> = {};
      for (const [k, v] of Object.entries(op.properties as Record<string, any>)) {
        const prop = resolvePropertyName(ctx, owner, k);
        const def = propertyDefOf(owner, prop);
        if (isObject(v)) {
          const variable = await resolveVariable(ctx, v.variable, `properties.${k}.variable`);
          resolved[prop] = ctx.api.variables.createVariableAlias(variable);
        } else if (typeof v === "string" && v.startsWith("$") && def?.type !== "TEXT" && def?.type !== "VARIANT") {
          const entry = ctx.refs.get(v.slice(1));
          if (entry) {
            if (entry.type !== "COMPONENT") throw new Error(`properties.${k} "${v}" is not a component (${entry.type})`);
            if (!entry.id) throw new Error(`Ref "${v}" was not created`);
            resolved[prop] = entry.id;
          } else if (def?.type === "INSTANCE_SWAP") {
            throw new Error(`properties.${k}: unknown ref "${v}" (refs must be defined by an earlier op)`);
          } else {
            resolved[prop] = v;
          }
        } else {
          resolved[prop] = v;
        }
      }
      node.setProperties(resolved);
      return { id: node.id };
    }
    case "swapComponent": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "INSTANCE") throw new Error(`swapComponent needs an INSTANCE node (got ${resolvedNode.type})`);
      const node = resolvedNode as InstanceNode;
      const comp = await resolveComponent(ctx, op);
      node.swapComponent(comp);
      return { id: node.id };
    }
    case "resetOverrides": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "INSTANCE") throw new Error(`resetOverrides needs an INSTANCE node (got ${resolvedNode.type})`);
      const node = resolvedNode as InstanceNode;
      node.resetOverrides();
      return { id: node.id };
    }
    case "detachInstance": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "INSTANCE") throw new Error(`detachInstance needs an INSTANCE node (got ${resolvedNode.type})`);
      const node = resolvedNode as InstanceNode;
      const frame = node.detachInstance();
      registerRef(ctx, op.ref, "FRAME", index, frame.id);
      return { id: frame.id };
    }
    case "addComponentProperty": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "COMPONENT" && resolvedNode.type !== "COMPONENT_SET") throw new Error(`addComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${resolvedNode.type})`);
      const node = resolvedNode as ComponentNode | ComponentSetNode;
      const options = propertyOptionsOf(op);
      // Figma's addComponentProperty always takes a defaultValue argument, but ignores it for VARIANT/SLOT.
      const defaultValue = hasField(op, "defaultValue") ? op.defaultValue : "";
      const fullName = node.addComponentProperty(String(op.name), op.type as any, defaultValue as any, Object.keys(options).length ? options : undefined);
      registerRef(ctx, op.ref, "PROPERTY", index, fullName);
      return { id: fullName };
    }
    case "editComponentProperty": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "COMPONENT" && resolvedNode.type !== "COMPONENT_SET") throw new Error(`editComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${resolvedNode.type})`);
      const node = resolvedNode as ComponentNode | ComponentSetNode;
      const prop = resolvePropertyName(ctx, node, String(op.property));
      const changes: Record<string, any> = {};
      for (const key of ["name", "defaultValue", "preferredValues", "description", "slotSettings"]) {
        if (hasField(op, key)) changes[key] = op[key];
      }
      const newName = node.editComponentProperty(prop, changes);
      return { id: newName };
    }
    case "deleteComponentProperty": {
      const resolvedNode = await resolveNodeRef(ctx, op.id, "id");
      if (resolvedNode.type !== "COMPONENT" && resolvedNode.type !== "COMPONENT_SET") throw new Error(`deleteComponentProperty needs a COMPONENT or COMPONENT_SET node (got ${resolvedNode.type})`);
      const node = resolvedNode as ComponentNode | ComponentSetNode;
      const prop = resolvePropertyName(ctx, node, String(op.property));
      node.deleteComponentProperty(prop);
      return { id: prop };
    }
    case "combineVariants": {
      const comps: ComponentNode[] = [];
      for (const id of op.ids as string[]) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (n.type !== "COMPONENT") throw new Error(`combineVariants needs COMPONENT nodes (${n.id} is ${n.type})`);
        comps.push(n as ComponentNode);
      }
      const parent = await groupParent(ctx, comps, op.parent);
      const set = ctx.api.combineAsVariants(comps, parent as BaseNode & ChildrenMixin, op.index as number | undefined);
      registerRef(ctx, op.ref, "COMPONENT_SET", index, set.id);
      return { id: set.id };
    }
    case "setComponentPropertyReferences": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const refs = await resolveComponentPropertyReferences(ctx, node, op.references);
      (node as any).componentPropertyReferences = refs;
      return { id: node.id };
    }
    case "setReactions": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const reactions = resolveReactions(ctx, op.reactions);
      await (node as any).setReactionsAsync(reactions);
      return { id: node.id };
    }
    default:
      throw new Error(`Unsupported op "${op.op}"`);
  }
}
