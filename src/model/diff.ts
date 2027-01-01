/**
 * Design diff: what changed between a saved baseline snapshot and the current
 * one, by Figma node id. Used by `figkit diff` so an agent can update only the
 * layers affected when a design is edited.
 */

import type { RawPropertyDefinition, RawSnapshot } from "../shared/raw";
import { Builder, isDefaultName, propName, type IRNode, type Run } from "./build";
import { n } from "./css";
import { slotDefText } from "./props";
import type { Registry } from "./tokens";

export interface DiffChange {
  key: string;
  from?: string;
  to?: string;
}

export interface DiffNode {
  id: string;
  kind: string;
  name: string;
  /** The component whose definition this layer belongs to, when not under the target roots. */
  component?: string;
  changes: DiffChange[];
}

export interface DiffBrief {
  id: string;
  kind: string;
  name: string;
  w: number;
  h: number;
  text?: string;
  hidden?: boolean;
  /** Layers in this subtree, when more than one (an added/removed container). */
  layers?: number;
  /** The component whose definition this layer belongs to, when not under the target roots. */
  component?: string;
}

/** A design token (variable or style) whose value or code syntax changed. */
export interface DiffToken {
  ref: string;
  field: "value" | "web";
  from?: string;
  to?: string;
  /** Layers in the new snapshot whose lines use the token. */
  layers: string[];
}

/** A component's API (props, description, name) that changed between the snapshots. */
export interface DiffComponent {
  id: string;
  name: string;
  /** Present when the component exists only in the new (added) or old (removed) snapshot. */
  status?: "added" | "removed";
  changes: DiffChange[];
}

export interface DiffResult {
  changed: DiffNode[];
  added: DiffBrief[];
  removed: DiffBrief[];
  tokens: DiffToken[];
  components: DiffComponent[];
  /** Things the comparison could not cover (e.g. a baseline saved without component trees). */
  warnings: string[];
  layers: { old: number; new: number };
}

export interface DiffData extends DiffResult {
  /** File › page › ancestry › root ids. */
  title: string;
  baseline: { file: string; savedAt: string };
  /** Set when the baseline was refreshed with --update. */
  updated?: string;
}

interface Flat {
  node: IRNode;
  parentId?: string;
  prevId?: string;
  componentId?: string;
}

interface FlatTree {
  map: Map<string, Flat>;
  list: Flat[];
  reg: Registry;
}

function flatten(snap: RawSnapshot, componentIds: string[] = []): FlatTree {
  const builder = new Builder(snap);
  const map = new Map<string, Flat>();
  const list: Flat[] = [];
  const walk = (ir: IRNode, parentId: string | undefined, prevId: string | undefined, componentId?: string) => {
    if (map.has(ir.id)) return;
    const flat: Flat = { node: ir, parentId, prevId, componentId };
    list.push(flat);
    map.set(ir.id, flat);
    let prev: string | undefined;
    for (const kid of ir.children) {
      walk(kid, ir.id, prev, componentId);
      prev = kid.id;
    }
  };
  let prev: string | undefined;
  for (const root of snap.roots) {
    walk(builder.node(root, undefined), undefined, prev);
    prev = root.id;
  }
  // Component definitions too: hidden layers or props inside a component change without
  // touching any instance's subtree.
  for (const id of componentIds) {
    if (!snap.components[id]?.tree) continue;
    const ir = builder.def(id);
    if (ir) walk(ir, undefined, undefined, id);
  }
  return { map, list, reg: builder.reg };
}

const clip = (s: string, max = 200): string => (s.length > max ? `${s.slice(0, max)}…` : s);
const jsonClip = (v: unknown, max = 160): string => clip(JSON.stringify(v) ?? "undefined", max);

function normMap(reg: Registry, m: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) out[k] = reg.normalize(v);
  return out;
}

function normRuns(reg: Registry, runs: Run[] | undefined): { text: string; props: Record<string, string> }[] | undefined {
  return runs?.map((r) => ({ text: r.text, props: normMap(reg, r.props) }));
}

function diffMap(out: DiffChange[], a: Record<string, string>, b: Record<string, string>, prefix = ""): void {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (a[k] === b[k]) continue;
    out.push({ key: `${prefix}${k}`, ...(a[k] !== undefined ? { from: a[k] } : {}), ...(b[k] !== undefined ? { to: b[k] } : {}) });
  }
}

function componentLabel(snap: RawSnapshot, id: string | undefined): string {
  if (!id) return "(none)";
  const c = snap.components[id];
  if (!c) return `#${id}`;
  const variant = c.variant && Object.keys(c.variant).length ? `{${Object.entries(c.variant).map(([k, v]) => `${k}=${v}`).join(",")}}` : "";
  return `${c.setName ?? c.name}${variant} #${id}`;
}

function nodeLabel(flat: Flat | undefined): string {
  if (!flat) return "(root)";
  const x = flat.node;
  return `${x.kind}${isDefaultName(x.name) ? "" : ` ${JSON.stringify(x.name)}`} #${x.id}`;
}

function countLayers(node: IRNode): number {
  let count = 1;
  for (const kid of node.children) count += countLayers(kid);
  return count;
}

function briefOf(flat: Flat, componentName?: string): DiffBrief {
  const x = flat.node;
  const brief: DiffBrief = { id: x.id, kind: x.kind, name: x.name, w: x.w, h: x.h };
  if (x.hidden) brief.hidden = true;
  if (x.text !== undefined) brief.text = clip(x.text, 120);
  const layers = countLayers(x);
  if (layers > 1) brief.layers = layers;
  if (componentName) brief.component = componentName;
  return brief;
}

function changesOf(base: RawSnapshot, next: RawSnapshot, a: Flat, b: Flat, oldTree: FlatTree, newTree: FlatTree): DiffChange[] {
  const x = a.node;
  const y = b.node;
  const out: DiffChange[] = [];
  if (x.kind !== y.kind || x.type !== y.type) out.push({ key: "type", from: `${x.kind}/${x.type}`, to: `${y.kind}/${y.type}` });
  if (x.name !== y.name) out.push({ key: "name", from: JSON.stringify(x.name), to: JSON.stringify(y.name) });
  if (x.w !== y.w || x.h !== y.h) out.push({ key: "size", from: `${n(x.w)}×${n(x.h)}`, to: `${n(y.w)}×${n(y.h)}` });
  if (!!x.hidden !== !!y.hidden) out.push({ key: "hidden", from: String(!!x.hidden), to: String(!!y.hidden) });
  if (a.parentId !== b.parentId) {
    out.push({
      key: "parent",
      from: nodeLabel(a.parentId ? oldTree.map.get(a.parentId) : undefined),
      to: nodeLabel(b.parentId ? newTree.map.get(b.parentId) : undefined),
    });
  } else if (a.prevId !== b.prevId) {
    out.push({
      key: "order",
      from: a.prevId ? `after #${a.prevId}` : "first",
      to: b.prevId ? `after #${b.prevId}` : "first",
    });
  }
  // Hidden layers are stubs with no styling: compare only what the stub carries.
  if (x.raw.stub || y.raw.stub) return out;

  // Typography (T1) and effect (E1) ids are assigned in encounter order: compare their values.
  diffMap(out, normMap(oldTree.reg, x.geo), normMap(newTree.reg, y.geo));
  diffMap(out, normMap(oldTree.reg, x.layout), normMap(newTree.reg, y.layout));
  diffMap(out, normMap(oldTree.reg, x.style), normMap(newTree.reg, y.style));
  // A collapsed vector graphic carries a hash of its drawing (colours and size are compared above).
  // Baselines from before the hash existed lack it: skip rather than report every icon as changed.
  const glyphA = x.raw.graphic?.geometry;
  const glyphB = y.raw.graphic?.geometry;
  if (glyphA !== undefined && glyphB !== undefined && glyphA !== glyphB) out.push({ key: "glyph" });
  if (x.text !== y.text) {
    out.push({
      key: "text",
      ...(x.text !== undefined ? { from: JSON.stringify(clip(x.text, 120)) } : {}),
      ...(y.text !== undefined ? { to: JSON.stringify(clip(y.text, 120)) } : {}),
    });
  }
  const rx = normRuns(oldTree.reg, x.runs);
  const ry = normRuns(newTree.reg, y.runs);
  if (JSON.stringify(rx ?? null) !== JSON.stringify(ry ?? null)) {
    out.push({ key: "runs", ...(rx ? { from: jsonClip(rx) } : {}), ...(ry ? { to: jsonClip(ry) } : {}) });
  }
  const xi = x.inst;
  const yi = y.inst;
  if ((xi?.mainId ?? "") !== (yi?.mainId ?? "")) {
    out.push({ key: "component", from: componentLabel(base, xi?.mainId), to: componentLabel(next, yi?.mainId) });
  }
  diffMap(out, xi?.variant ?? {}, yi?.variant ?? {}, "variant ");
  diffMap(out, xi?.props ?? {}, yi?.props ?? {}, "prop ");
  if (JSON.stringify(x.propRefs ?? null) !== JSON.stringify(y.propRefs ?? null)) {
    out.push({
      key: "bound",
      ...(x.propRefs ? { from: jsonClip(x.propRefs) } : {}),
      ...(y.propRefs ? { to: jsonClip(y.propRefs) } : {}),
    });
  }
  if (JSON.stringify(x.notes) !== JSON.stringify(y.notes)) {
    out.push({
      key: "notes",
      ...(x.notes.length ? { from: clip(x.notes.join(" | ")) } : {}),
      ...(y.notes.length ? { to: clip(y.notes.join(" | ")) } : {}),
    });
  }
  return out;
}

/** `$name` tokens used by each layer (collected from their normalized lines). */
function tokensUsed(tree: FlatTree): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  const scan = (nodeId: string, text: string) => {
    for (const m of tree.reg.normalize(text).matchAll(/\$[^\s,;()=@]+/g)) {
      const ref = m[0];
      if (!tree.reg.hasToken(ref)) continue;
      let set = used.get(ref);
      if (!set) used.set(ref, (set = new Set()));
      set.add(nodeId);
    }
  };
  for (const f of tree.list) {
    const x = f.node;
    if (x.raw.stub) continue;
    for (const v of Object.values(x.geo)) scan(x.id, v);
    for (const v of Object.values(x.layout)) scan(x.id, v);
    for (const v of Object.values(x.style)) scan(x.id, v);
    for (const r of x.runs ?? []) for (const v of Object.values(r.props)) scan(x.id, v);
  }
  return used;
}

const TOKEN_FIELDS: DiffToken["field"][] = ["value", "web"];

function diffTokens(oldTree: FlatTree, newTree: FlatTree): DiffToken[] {
  const before = tokensUsed(oldTree);
  const after = tokensUsed(newTree);
  const out: DiffToken[] = [];
  for (const [ref, layers] of after) {
    if (!before.has(ref)) continue;
    const a = oldTree.reg.tokenMeta(ref);
    const b = newTree.reg.tokenMeta(ref);
    if (!a || !b) continue;
    const list = [...layers];
    if (a.value !== b.value) out.push({ ref, field: "value", from: a.value, to: b.value, layers: list });
    if ((a.web ?? "") !== (b.web ?? "")) {
      out.push({ ref, field: "web", ...(a.web ? { from: a.web } : {}), ...(b.web ? { to: b.web } : {}), layers: list });
    }
  }
  return out.sort((x, y) => x.ref.localeCompare(y.ref) || TOKEN_FIELDS.indexOf(x.field) - TOKEN_FIELDS.indexOf(y.field));
}

type PropDef = RawPropertyDefinition;

interface CompMember {
  id: string;
  name: string;
  description?: string;
  props: Map<string, PropDef>;
}

interface CompGroup {
  id: string;
  name: string;
  isSet: boolean;
  setDescription?: string;
  members: Map<string, CompMember>;
}

function propDefText(d: PropDef): string {
  if (d.type === "VARIANT") return `variant: ${(d.variantOptions ?? []).map((o) => (o === d.defaultValue ? `${o}*` : o)).join("|")}`;
  if (d.type === "TEXT") return `text=${JSON.stringify(d.defaultValue ?? "")}`;
  if (d.type === "BOOLEAN") return `bool=${d.defaultValue}`;
  if (d.type === "INSTANCE_SWAP") return `instance=${String(d.defaultValue)}`;
  if (d.type === "SLOT") return slotDefText(d);
  return d.type.toLowerCase();
}

/** Component/set metadata from a snapshot, grouped by set id (or the component's own id). */
function componentGroups(snap: RawSnapshot): Map<string, CompGroup> {
  const out = new Map<string, CompGroup>();
  for (const c of Object.values(snap.components)) {
    const gid = c.setId ?? c.id;
    let group = out.get(gid);
    if (!group) {
      group = { id: gid, name: c.setName ?? c.name, isSet: !!c.setId, members: new Map() };
      out.set(gid, group);
    }
    if (c.setId && c.setDescription && !group.setDescription) group.setDescription = c.setDescription;
    const own = c.setId ? c.ownDescription : (c.ownDescription ?? c.description);
    const member: CompMember = { id: c.id, name: c.name, ...(own ? { description: own } : {}), props: new Map() };
    for (const [k, d] of Object.entries(c.propertyDefinitions ?? {})) {
      const name = propName(k);
      if (!member.props.has(name)) member.props.set(name, d);
    }
    group.members.set(c.id, member);
  }
  return out;
}

function diffComponents(base: RawSnapshot, next: RawSnapshot, reportPresence = false): DiffComponent[] {
  const before = componentGroups(base);
  const after = componentGroups(next);
  const out: DiffComponent[] = [];
  for (const [gid, nb] of after) {
    const na = before.get(gid);
    if (!na) continue;
    const changes: DiffChange[] = [];
    const seen = new Set<string>();
    const push = (ch: DiffChange) => {
      const key = `${ch.key}\0${ch.from ?? ""}\0${ch.to ?? ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      changes.push(ch);
    };
    if (na.name !== nb.name) push({ key: "name", from: JSON.stringify(na.name), to: JSON.stringify(nb.name) });
    if ((na.setDescription ?? "") !== (nb.setDescription ?? "")) {
      push({
        key: "description",
        ...(na.setDescription ? { from: JSON.stringify(clip(na.setDescription, 120)) } : {}),
        ...(nb.setDescription ? { to: JSON.stringify(clip(nb.setDescription, 120)) } : {}),
      });
    }
    for (const [mid, mb] of nb.members) {
      const ma = na.members.get(mid);
      if (!ma) {
        push({ key: `variant ${mb.name}`, to: `#${mid}` });
        continue;
      }
      if (ma.name !== mb.name) push({ key: nb.isSet ? `variant #${mid}` : "name", from: JSON.stringify(ma.name), to: JSON.stringify(mb.name) });
      if ((ma.description ?? "") !== (mb.description ?? "")) {
        push({
          key: nb.isSet ? `description #${mid}` : "description",
          ...(ma.description ? { from: JSON.stringify(clip(ma.description, 120)) } : {}),
          ...(mb.description ? { to: JSON.stringify(clip(mb.description, 120)) } : {}),
        });
      }
      for (const k of new Set([...ma.props.keys(), ...mb.props.keys()])) {
        const pa = ma.props.get(k);
        const pb = mb.props.get(k);
        if (!pa && pb) push({ key: `prop ${k}`, to: propDefText(pb) });
        else if (pa && !pb) push({ key: `prop ${k}`, from: propDefText(pa) });
        else if (pa && pb && propDefText(pa) !== propDefText(pb)) {
          push({ key: `prop ${k}`, from: propDefText(pa), to: propDefText(pb) });
        }
      }
    }
    for (const [mid, ma] of na.members) {
      if (!nb.members.has(mid)) push({ key: `variant ${ma.name}`, from: `#${mid}` });
    }
    if (changes.length) out.push({ id: gid, name: nb.name, changes });
  }
  if (reportPresence) {
    for (const [gid, g] of after) {
      if (!before.has(gid)) out.push({ id: gid, name: g.name, status: "added", changes: [] });
    }
    for (const [gid, g] of before) {
      if (!after.has(gid)) out.push({ id: gid, name: g.name, status: "removed", changes: [] });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Compare two snapshots of the same design, matching layers by Figma node id. */
export function diffSnapshots(
  base: RawSnapshot,
  next: RawSnapshot,
  opts: { allComponents?: boolean; baselineAllComponents?: boolean } = {},
): DiffResult {
  // Definitions present in both snapshots are compared as extra layer trees.
  const sharedTrees = Object.keys(next.components).filter((id) => base.components[id]?.tree && next.components[id]?.tree);
  const warnings: string[] = [];
  const all = opts.allComponents === true;
  const baseAll = opts.baselineAllComponents === true;
  const onlyNext = Object.keys(next.components).filter((id) => !base.components[id]);
  const onlyBase = Object.keys(base.components).filter((id) => !next.components[id]);
  const missingTrees = Object.keys(next.components).filter((id) => next.components[id]?.tree && base.components[id] && !base.components[id]?.tree);
  if (all && !baseAll) {
    warnings.push("the baseline was saved without --all-components: components outside the target were not compared (re-save it with figkit design --save --all-components)");
  } else if (missingTrees.length) {
    warnings.push(
      `the baseline has no component definitions for ${missingTrees.length} component${missingTrees.length > 1 ? "s" : ""}: their definition layers were not compared (re-save the baseline with figkit design --save)`,
    );
  }
  if (onlyBase.length && !all) {
    warnings.push(
      `${onlyBase.length} component${onlyBase.length > 1 ? "s" : ""} in the baseline are not in the current snapshot (removed, or the snapshot was not taken with --all-components)`,
    );
  }
  if (base.stats.truncated || next.stats.truncated) {
    warnings.push("a snapshot hit the node limit: some layers or component definitions were not loaded");
  }
  for (const w of [...(base.warnings ?? []), ...(next.warnings ?? [])]) if (!warnings.includes(w)) warnings.push(w);
  const oldTree = flatten(base, sharedTrees);
  const newTree = flatten(next, sharedTrees);
  const compName = (snap: RawSnapshot, id: string | undefined): string | undefined => {
    if (!id) return undefined;
    const c = snap.components[id];
    return c ? (c.setName ?? c.name) : id;
  };
  const changed: DiffNode[] = [];
  for (const b of newTree.list) {
    const a = oldTree.map.get(b.node.id);
    if (!a) continue;
    const changes = changesOf(base, next, a, b, oldTree, newTree);
    if (changes.length) {
      changed.push({
        id: b.node.id,
        kind: b.node.kind,
        name: b.node.name,
        ...(b.componentId ? { component: compName(next, b.componentId) } : {}),
        changes,
      });
    }
  }
  const added: DiffBrief[] = [];
  const addedIds = new Set<string>();
  for (const b of newTree.list) {
    if (oldTree.map.has(b.node.id) || (b.parentId && addedIds.has(b.parentId))) continue;
    addedIds.add(b.node.id);
    added.push(briefOf(b, compName(next, b.componentId)));
  }
  const removed: DiffBrief[] = [];
  const removedIds = new Set<string>();
  for (const a of oldTree.list) {
    if (newTree.map.has(a.node.id) || (a.parentId && removedIds.has(a.parentId))) continue;
    removedIds.add(a.node.id);
    removed.push(briefOf(a, compName(base, a.componentId)));
  }
  return {
    changed,
    added,
    removed,
    tokens: diffTokens(oldTree, newTree),
    components: diffComponents(base, next, all && baseAll),
    warnings,
    layers: { old: oldTree.list.length, new: newTree.list.length },
  };
}
