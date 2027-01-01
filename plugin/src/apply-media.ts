/// <reference types="@figma/plugin-typings" />

/** Media and vector ops: images, SVG, vectors, boolean ops, effects, grids. */

import {
  AUTO_LAYOUT_NODE_TYPES,
  CONTAINER_NODE_TYPES,
} from "../../src/shared/apply";
import type { ApplyOp } from "../../src/shared/protocol";
import {
  applyNodeProps,
  checkFields,
  hasField,
  isObject,
  isPending,
  loadNode,
  NODE_FIELD_SET,
  preflightNodeFields,
  prepareEffects,
  preflightImageHash,
  recordPendingNodeFields,
  registerRef,
  resolveNodeRef,
  resolveParent,
  setRefParentType,
  validateGuides,
  validateLayoutGrids,
  type Ctx,
  type OpOutcome,
} from "./apply-core";

const MEDIA_OPS = new Set([
  "uploadImage",
  "setImageFill",
  "createSvg",
  "createVector",
  "booleanOp",
  "flatten",
  "outlineStroke",
  "setEffects",
  "setLayoutGrids",
  "setGuides",
]);

export function isMediaOp(name: string): boolean {
  return MEDIA_OPS.has(name);
}

function isSceneNode(n: BaseNode | null): n is SceneNode {
  return !!n && n.type !== "DOCUMENT" && n.type !== "PAGE";
}

function decodeBase64(ctx: Ctx, data: string): Uint8Array {
  const s = data.startsWith("data:") && data.includes(",") ? data.slice(data.indexOf(",") + 1) : data;
  try {
    return ctx.api.base64Decode(s);
  } catch {
    throw new Error("base64 is not valid base64");
  }
}

function filterProblem(filters: unknown): string | undefined {
  if (!isObject(filters)) return "filters must be an object";
  const allowed = ["exposure", "contrast", "saturation", "temperature", "tint", "highlights", "shadows"];
  for (const [k, v] of Object.entries(filters)) {
    if (!allowed.includes(k)) return `unknown image filter "${k}"`;
    if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1) return `filters.${k} must be between -1 and 1`;
  }
  return undefined;
}

function validateImageFields(op: Record<string, any>): void {
  if (hasField(op, "scaleMode") && !["FILL", "FIT", "CROP", "TILE"].includes(op.scaleMode)) throw new Error("scaleMode must be FILL, FIT, CROP or TILE");
  if (hasField(op, "filters")) {
    const p = filterProblem(op.filters);
    if (p) throw new Error(p);
  }
  if (hasField(op, "imageTransform")) {
    const m = op.imageTransform;
    if (!Array.isArray(m) || m.length !== 2 || !m.every((r: unknown) => Array.isArray(r) && r.length === 3 && r.every((n: unknown) => typeof n === "number" && Number.isFinite(n)))) {
      throw new Error("imageTransform must be a 2×3 matrix of numbers");
    }
  }
  if (hasField(op, "field") && !["fills", "strokes"].includes(op.field)) throw new Error("field must be fills or strokes");
}

async function parentOfGroup(ctx: Ctx, nodes: BaseNode[], parentRef: unknown): Promise<BaseNode | undefined> {
  if (parentRef !== undefined) return resolveParent(ctx, parentRef);
  // Inputs created earlier in this batch have no real parent until execute.
  if (nodes.some(isPending)) return undefined;
  const p = nodes[0]?.parent;
  if (!p || !("appendChild" in p)) throw new Error("parent is required (the nodes have no shared parent)");
  return p;
}

function checkGroupParent(parent: BaseNode): void {
  if (parent.type !== "PAGE" && !CONTAINER_NODE_TYPES.has(parent.type)) throw new Error(`Node ${parent.id} (${parent.type}) cannot contain children`);
}

export async function preflightMedia(ctx: Ctx, opName: string, op: ApplyOp, index: number): Promise<string | undefined> {
  switch (opName) {
    case "uploadImage": {
      checkFields(op, new Set(["op", "ref", "base64", "path"]), "uploadImage");
      if (typeof op.base64 !== "string" || !op.base64) throw new Error("base64 (or path, resolved by the CLI) is required");
      decodeBase64(ctx, op.base64);
      registerRef(ctx, op.ref, "IMAGE", index);
      return undefined;
    }
    case "setImageFill": {
      checkFields(op, new Set(["op", "id", "image", "hash", "base64", "path", "scaleMode", "imageTransform", "scalingFactor", "filters", "rotation", "opacity", "blendMode", "visible", "field"]), "setImageFill");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`setImageFill needs a scene node; ${node.id} is ${node.type}`);
      validateImageFields(op);
      const sources = ["image", "hash", "base64"].filter((k) => hasField(op, k));
      if (sources.length !== 1) throw new Error("setImageFill needs exactly one of image, hash or base64/path");
      if (hasField(op, "image")) {
        if (typeof op.image !== "string" || !op.image) throw new Error("image must be an image hash or $ref");
        if (op.image.startsWith("$")) {
          const entry = ctx.refs.get(op.image.slice(1));
          if (!entry) throw new Error(`Unknown ref "${op.image}" (refs must be defined by an earlier op)`);
          if (entry.type !== "IMAGE") throw new Error(`"${op.image}" is not an uploaded image (${entry.type})`);
        } else {
          await preflightImageHash(ctx, op.image, "image");
        }
      }
      if (hasField(op, "hash")) {
        if (typeof op.hash !== "string" || !op.hash) throw new Error("hash must be a non-empty string");
        await preflightImageHash(ctx, op.hash, "hash");
      }
      const field = (op.field as string) ?? "fills";
      if (!isPending(node) && !(field in node)) throw new Error(`Node ${node.id} (${node.type}) has no ${field}`);
      if (hasField(op, "base64")) decodeBase64(ctx, String(op.base64));
      if (hasField(op, "rotation") && (typeof op.rotation !== "number" || op.rotation % 90 !== 0)) throw new Error("rotation must be a multiple of 90");
      return node.id;
    }
    case "createSvg": {
      checkFields(op, new Set(["op", "ref", "parent", "svg", "path", ...NODE_FIELD_SET]), "createSvg");
      if (typeof op.svg !== "string" || !op.svg.trim()) throw new Error("svg (or path, resolved by the CLI) is required");
      if (typeof op.parent !== "string" || !op.parent) throw new Error("parent is required (node id, page id, $ref or page:Name)");
      const parent = await resolveParent(ctx, op.parent);
      checkGroupParent(parent);
      await preflightNodeFields(ctx, op, "FRAME", { parentType: parent.type });
      registerRef(ctx, op.ref, "FRAME", index);
      setRefParentType(ctx, op.ref, parent.type);
      recordPendingNodeFields(ctx, op.ref, op);
      return undefined;
    }
    case "createVector": {
      checkFields(op, new Set(["op", "ref", "parent", "vectorPaths", "vectorNetwork", ...NODE_FIELD_SET]), "createVector");
      if (typeof op.parent !== "string" || !op.parent) throw new Error("parent is required (node id, page id, $ref or page:Name)");
      const parent = await resolveParent(ctx, op.parent);
      checkGroupParent(parent);
      if (!hasField(op, "vectorPaths") && !hasField(op, "vectorNetwork")) throw new Error("createVector needs vectorPaths or vectorNetwork");
      await preflightNodeFields(ctx, op, "VECTOR", { parentType: parent.type });
      registerRef(ctx, op.ref, "VECTOR", index);
      setRefParentType(ctx, op.ref, parent.type);
      recordPendingNodeFields(ctx, op.ref, op);
      return undefined;
    }
    case "booleanOp": {
      checkFields(op, new Set(["op", "ref", "operation", "ids", "parent", "index"]), "booleanOp");
      if (typeof op.operation !== "string" || !["union", "subtract", "intersect", "exclude"].includes(op.operation)) throw new Error("operation must be union, subtract, intersect or exclude");
      if (!Array.isArray(op.ids) || op.ids.length < 2) throw new Error("ids must be an array of at least 2 nodes");
      const nodes: BaseNode[] = [];
      for (const id of op.ids) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (!isSceneNode(n)) throw new Error(`Node ${n.id} (${n.type}) cannot be used in a boolean operation`);
        nodes.push(n);
      }
      const parent = await parentOfGroup(ctx, nodes, op.parent);
      if (parent) checkGroupParent(parent);
      if (hasField(op, "index") && (!Number.isInteger(op.index) || (op.index as number) < 0)) throw new Error("index must be a non-negative integer");
      registerRef(ctx, op.ref, "BOOLEAN_OPERATION", index);
      return undefined;
    }
    case "flatten": {
      checkFields(op, new Set(["op", "ref", "ids", "parent", "index"]), "flatten");
      if (!Array.isArray(op.ids) || !op.ids.length) throw new Error("ids must be a non-empty array");
      const nodes: BaseNode[] = [];
      for (const id of op.ids) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (!isSceneNode(n)) throw new Error(`Node ${n.id} (${n.type}) cannot be flattened`);
        nodes.push(n);
      }
      const parent = await parentOfGroup(ctx, nodes, op.parent);
      if (parent) checkGroupParent(parent);
      if (hasField(op, "index") && (!Number.isInteger(op.index) || (op.index as number) < 0)) throw new Error("index must be a non-negative integer");
      registerRef(ctx, op.ref, "VECTOR", index);
      return undefined;
    }
    case "outlineStroke": {
      checkFields(op, new Set(["op", "ref", "id", "name"]), "outlineStroke");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (!isPending(node) && typeof (node as any).outlineStroke !== "function") throw new Error(`Node ${node.id} (${node.type}) has no outlineStroke`);
      if (hasField(op, "name") && typeof op.name !== "string") throw new Error("name must be a string");
      registerRef(ctx, op.ref, "VECTOR", index);
      return node.id;
    }
    case "setEffects": {
      checkFields(op, new Set(["op", "id", "effects"]), "setEffects");
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (node.type === "PAGE" || node.type === "DOCUMENT") throw new Error(`setEffects needs a scene node; ${node.id} is ${node.type}`);
      await prepareEffects(ctx, op.effects, "effects");
      return node.id;
    }
    case "setLayoutGrids":
    case "setGuides": {
      const field = opName === "setLayoutGrids" ? "layoutGrids" : "guides";
      checkFields(op, new Set(["op", "id", field]), opName);
      const node = await resolveNodeRef(ctx, op.id, "id");
      if (!AUTO_LAYOUT_NODE_TYPES.has(node.type)) throw new Error(`${opName} needs a FRAME/COMPONENT/INSTANCE/COMPONENT_SET node (got ${node.type})`);
      if (field === "layoutGrids") validateLayoutGrids(op.layoutGrids, field);
      else validateGuides(op.guides, field);
      return node.id;
    }
    default:
      throw new Error(`Unsupported op "${opName}"`);
  }
}

export async function executeMedia(ctx: Ctx, op: ApplyOp, index: number): Promise<OpOutcome> {
  switch (op.op) {
    case "uploadImage": {
      const img = ctx.api.createImage(decodeBase64(ctx, String(op.base64)));
      registerRef(ctx, op.ref, "IMAGE", index, img.hash);
      return { id: img.hash, hash: img.hash };
    }
    case "setImageFill": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      let hash: string | undefined;
      if (hasField(op, "base64")) {
        hash = ctx.api.createImage(decodeBase64(ctx, String(op.base64))).hash;
      } else if (hasField(op, "hash")) {
        hash = String(op.hash);
      } else if (hasField(op, "image")) {
        const image = String(op.image);
        if (image.startsWith("$")) {
          const entry = ctx.refs.get(image.slice(1));
          if (!entry?.id) throw new Error(`Ref "${image}" was not created`);
          hash = entry.id;
        } else {
          hash = image;
        }
      }
      if (!hash) throw new Error("setImageFill needs an image");
      if (typeof ctx.api.getImageByHash === "function" && !ctx.api.getImageByHash(hash)) throw new Error(`Image ${hash} not found`);
      const paint: any = {
        type: "IMAGE",
        visible: op.visible !== undefined ? op.visible : true,
        opacity: op.opacity !== undefined ? op.opacity : 1,
        blendMode: op.blendMode !== undefined ? op.blendMode : "NORMAL",
        imageHash: hash,
        scaleMode: op.scaleMode ?? "FILL",
      };
      if (hasField(op, "imageTransform")) paint.imageTransform = op.imageTransform;
      if (hasField(op, "scalingFactor")) paint.scalingFactor = op.scalingFactor;
      if (hasField(op, "rotation")) paint.rotation = op.rotation;
      if (hasField(op, "filters")) paint.filters = op.filters;
      const field = (op.field as string) ?? "fills";
      if (!(field in node)) throw new Error(`Node ${node.id} (${node.type}) has no ${field}`);
      (node as any)[field] = [paint];
      return { id: node.id };
    }
    case "createSvg": {
      const parent = await resolveParent(ctx, op.parent);
      const node = ctx.api.createNodeFromSvg(String(op.svg));
      (parent as ChildrenMixin).appendChild(node);
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(op)) if (!["op", "ref", "parent", "svg", "path"].includes(k)) props[k] = op[k];
      await applyNodeProps(ctx, node, props);
      registerRef(ctx, op.ref, "FRAME", index, node.id);
      return { id: node.id };
    }
    case "createVector": {
      const parent = await resolveParent(ctx, op.parent);
      const node = ctx.api.createVector();
      (parent as ChildrenMixin).appendChild(node);
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(op)) if (!["op", "ref", "parent"].includes(k)) props[k] = op[k];
      await applyNodeProps(ctx, node, props);
      registerRef(ctx, op.ref, "VECTOR", index, node.id);
      return { id: node.id };
    }
    case "booleanOp": {
      const nodes: SceneNode[] = [];
      for (const id of op.ids as string[]) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (!isSceneNode(n)) throw new Error(`Node ${n.id} (${n.type}) cannot be used in a boolean operation`);
        nodes.push(n);
      }
      const parent = await parentOfGroup(ctx, nodes, op.parent);
      if (!parent) throw new Error("parent is required (the nodes have no shared parent)");
      const fn = (ctx.api as any)[String(op.operation)];
      if (typeof fn !== "function") throw new Error(`figma.${op.operation} is not available`);
      const result: BooleanOperationNode = fn.call(ctx.api, nodes, parent, op.index);
      registerRef(ctx, op.ref, "BOOLEAN_OPERATION", index, result.id);
      return { id: result.id };
    }
    case "flatten": {
      const nodes: SceneNode[] = [];
      for (const id of op.ids as string[]) {
        const n = await resolveNodeRef(ctx, id, "ids");
        if (!isSceneNode(n)) throw new Error(`Node ${n.id} (${n.type}) cannot be flattened`);
        nodes.push(n);
      }
      const parent = await parentOfGroup(ctx, nodes, op.parent);
      if (!parent) throw new Error("parent is required (the nodes have no shared parent)");
      const result = ctx.api.flatten(nodes, parent as BaseNode & ChildrenMixin, op.index as number | undefined);
      registerRef(ctx, op.ref, "VECTOR", index, result.id);
      return { id: result.id };
    }
    case "outlineStroke": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const result = (node as any).outlineStroke();
      if (!result) throw new Error(`Node ${node.id} (${node.type}) has no strokes to outline`);
      if (hasField(op, "name")) result.name = String(op.name);
      registerRef(ctx, op.ref, "VECTOR", index, result.id);
      return { id: result.id };
    }
    case "setEffects": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      await applyNodeProps(ctx, node, { effects: op.effects });
      return { id: node.id };
    }
    case "setLayoutGrids":
    case "setGuides": {
      const node = await resolveNodeRef(ctx, op.id, "id");
      const field = op.op === "setLayoutGrids" ? "layoutGrids" : "guides";
      await applyNodeProps(ctx, node, { [field]: op[field] });
      return { id: node.id };
    }
    default:
      throw new Error(`Unsupported op "${op.op}"`);
  }
}

// Kept for callers that want a typed node lookup.
export async function mediaNode(ctx: Ctx, id: string): Promise<BaseNode | null> {
  return loadNode(ctx, id);
}
