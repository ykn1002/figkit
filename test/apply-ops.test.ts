import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge/hub";
import { runCli } from "../src/cli";
import { ApplyValidationError, prepareApply } from "../src/tools/apply";
import { applyOps } from "../plugin/src/apply";
import { FakeFile } from "./fake-figma";
import { connectFakePlugin } from "./fake-plugin";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

function port(): number {
  return 48000 + Math.floor(Math.random() * 2000);
}

async function setup() {
  const p = port();
  const hub = new Bridge({ port: p });
  open.push(hub);
  await hub.start();
  const f = new FakeFile();
  const page = f.currentPage;
  const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Ops" });
  open.push({ close: () => plugin.close() });
  return { hub, f, page, port: p };
}

async function apply(hub: Bridge, ops: unknown[], extra: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["apply", "-", "--json", ...extra], {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    bridge: hub,
    stdin: JSON.stringify({ ops }),
  });
  const text = out.join("\n");
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { code, out: text, err: err.join("\n"), json };
}

const tmp = mkdtempSync(path.join(tmpdir(), "figkit-ops-"));
const imgPath = path.join(tmp, "pixel.png");
writeFileSync(imgPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const svgPath = path.join(tmp, "icon.svg");
writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#f00"/></svg>');

describe("media and vector ops", () => {
  it("uploads images and sets image fills with filters", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "uploadImage", ref: "pic", path: imgPath },
      { op: "createNode", ref: "card", type: "RECTANGLE", parent: "page:Home", width: 100, height: 80 },
      { op: "setImageFill", id: "$card", image: "$pic", scaleMode: "FILL", filters: { contrast: 0.2, saturation: -0.1 } },
      { op: "createNode", ref: "hero", type: "RECTANGLE", parent: "page:Home", fills: [{ type: "IMAGE", path: imgPath, scaleMode: "FIT" }] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const upload = r.json.results[0];
    expect(upload.hash).toBeTruthy();
    expect(f.images.has(upload.hash)).toBe(true);
    const card = f.nodes.get(r.json.results[1].id);
    expect(card.fills[0].type).toBe("IMAGE");
    expect(card.fills[0].imageHash).toBe(upload.hash);
    expect(card.fills[0].scaleMode).toBe("FILL");
    expect(card.fills[0].filters).toEqual({ contrast: 0.2, saturation: -0.1 });
    const hero = f.nodes.get(r.json.results[3].id);
    expect(hero.fills[0].type).toBe("IMAGE");
    expect(hero.fills[0].imageHash).toBeTruthy();
    expect(hero.fills[0].scaleMode).toBe("FIT");
  });

  it("creates SVG and vector nodes, boolean ops, flatten and outlineStroke", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createSvg", ref: "svg", parent: "page:Home", path: svgPath, name: "Icon" },
      { op: "createVector", ref: "vec", parent: "page:Home", vectorPaths: [{ windingRule: "NONZERO", data: "M 0 0 L 10 0 L 10 10 Z" }], fills: [{ type: "SOLID", color: "#00ff00" }] },
      { op: "createNode", ref: "a", type: "RECTANGLE", parent: "page:Home", x: 0, y: 0, width: 10, height: 10, strokes: [{ type: "SOLID", color: "#000000" }], strokeWeight: 1 },
      { op: "createNode", ref: "b", type: "RECTANGLE", parent: "page:Home", x: 5, y: 0, width: 10, height: 10 },
      { op: "booleanOp", ref: "bool", operation: "union", ids: ["$a", "$b"], parent: "page:Home" },
      { op: "createNode", ref: "c", type: "RECTANGLE", parent: "page:Home", width: 4, height: 4 },
      { op: "createNode", ref: "d", type: "RECTANGLE", parent: "page:Home", width: 4, height: 4 },
      { op: "flatten", ref: "flat", ids: ["$c", "$d"], parent: "page:Home" },
      { op: "outlineStroke", ref: "stroke", id: "$a", name: "Outlined" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const svg = f.nodes.get(r.json.results[0].id);
    expect(svg.type).toBe("FRAME");
    expect(svg.width).toBe(24);
    expect(svg.svg).toContain("<svg");
    const vec = f.nodes.get(r.json.results[1].id);
    expect(vec.type).toBe("VECTOR");
    expect(vec.vectorPaths[0].data).toContain("M 0 0");
    const bool = f.nodes.get(r.json.results[4].id);
    expect(bool.type).toBe("BOOLEAN_OPERATION");
    expect(bool.booleanOperation).toBe("UNION");
    expect(bool.children.map((c: any) => c.name)).toEqual([f.nodes.get(r.json.results[2].id).name, f.nodes.get(r.json.results[3].id).name]);
    const flat = f.nodes.get(r.json.results[7].id);
    expect(flat.type).toBe("VECTOR");
    const outlined = f.nodes.get(r.json.results[8].id);
    expect(outlined.type).toBe("VECTOR");
    expect(outlined.name).toBe("Outlined");
  });

  it("sets effects (including shaders), layout grids and guides", async () => {
    const { hub, f } = await setup();
    f.shaders.push({ id: "shader-1", name: "Glow", imported: false });
    const r = await apply(hub, [
      { op: "createNode", ref: "frame", type: "FRAME", parent: "page:Home", width: 100, height: 100 },
      {
        op: "setEffects",
        id: "$frame",
        effects: [
          { type: "DROP_SHADOW", color: "#00000033", offset: { x: 0, y: 4 }, radius: 8, spread: 0, blendMode: "NORMAL", visible: true },
          { type: "SHADER", shaderName: "Glow", visible: true },
        ],
      },
      { op: "setLayoutGrids", id: "$frame", layoutGrids: [{ pattern: "COLUMNS", alignment: "STRETCH", offset: 0, gutterSize: 16, count: 4, visible: true, color: "#ff000033" }] },
      { op: "setGuides", id: "$frame", guides: [{ axis: "X", offset: 12 }] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const frame = f.nodes.get(r.json.results[0].id);
    expect(frame.effects).toHaveLength(2);
    expect(frame.effects[1].type).toBe("SHADER");
    expect(frame.effects[1].id).toBe("shader-1");
    expect(f.shaders[0].imported).toBe(true);
    expect(frame.layoutGrids[0].count).toBe(4);
    expect(frame.layoutGrids[0].color.a).toBeCloseTo(0x33 / 255);
    expect(frame.guides).toEqual([{ axis: "X", offset: 12 }]);
  });
});

describe("variables, styles and bindings", () => {
  it("creates collections, modes and variables, binds and unbinds them", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "addMode", collection: "$col", name: "Dark" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#f5b700", Dark: "#ffcc00" }, scopes: ["FRAME_FILL"], codeSyntax: { WEB: "--accent" }, description: "Accent colour" },
      { op: "createVariable", ref: "aliasVar", collection: "$col", name: "accent/alias", type: "COLOR", values: { default: { alias: "$accent" } } },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "setVariableValue", variable: "$accent", mode: "Dark", value: "#00ff00" },
      { op: "updateVariable", variable: "$accent", description: "Updated", codeSyntax: { ANDROID: "accent" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 50, height: 50, fills: [{ type: "SOLID", color: "#ffffff" }], effects: [{ type: "DROP_SHADOW", color: "#00000033", offset: { x: 0, y: 2 }, radius: 4, spread: 0, blendMode: "NORMAL", visible: true }], layoutGrids: [{ pattern: "COLUMNS", alignment: "STRETCH", offset: 0, gutterSize: 8, count: 2, visible: true, color: "#000000ff" }] },
      { op: "bindVariable", id: "$box", field: "opacity", variable: "$size" },
      { op: "bindVariable", id: "$box", field: "fills.0.color", variable: "$accent" },
      { op: "bindVariable", id: "$box", field: "effects.0.color", variable: "$accent" },
      { op: "bindVariable", id: "$box", field: "layoutGrids.0.sectionSize", variable: "$size" },
      { op: "createNode", ref: "label", type: "TEXT", parent: "page:Home", characters: "Hello", fontSize: 14 },
      { op: "bindVariable", id: "$label", field: "textRange.fontSize", variable: "$size", start: 0, end: 5 },
      { op: "bindVariable", id: "$label", field: "fontSize", variable: "$size" },
      { op: "setNodeMode", id: "$box", collection: "$col", mode: "Dark" },
      { op: "clearNodeMode", id: "$box", collection: "$col" },
      { op: "bindVariable", id: "$box", field: "opacity", variable: null },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const col = [...f.collections.values()].find((c) => c.name === "Memo");
    expect(col).toBeTruthy();
    expect(col.modes.map((m: any) => m.name)).toEqual(["Mode 1", "Dark"]);
    const accent = [...f.variables.values()].find((v) => v.name === "accent");
    expect(accent.valuesByMode[col.defaultModeId]).toEqual({ r: 245 / 255, g: 183 / 255, b: 0, a: 1 });
    const darkMode = col.modes.find((m: any) => m.name === "Dark");
    expect(accent.valuesByMode[darkMode.modeId]).toEqual({ r: 0, g: 1, b: 0, a: 1 });
    expect(accent.description).toBe("Updated");
    expect(accent.codeSyntax).toEqual({ WEB: "--accent", ANDROID: "accent" });
    expect(accent.scopes).toEqual(["FRAME_FILL"]);
    const alias = [...f.variables.values()].find((v) => v.name === "accent/alias");
    expect(alias.valuesByMode[col.defaultModeId]).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
    const box = f.nodes.get(r.json.results[7].id);
    expect(box.fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
    expect(box.effects[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
    const size = [...f.variables.values()].find((v) => v.name === "size");
    expect(box.layoutGrids[0].boundVariables.sectionSize).toEqual({ type: "VARIABLE_ALIAS", id: size.id });
    expect(box._boundCalls).toEqual([
      { field: "opacity", variable: size.id },
      { field: "opacity", variable: null },
    ]);
    expect(box._explicitModes).toEqual({});
    const label = f.nodes.get(r.json.results[12].id);
    expect(label._rangeBoundCalls).toEqual([{ start: 0, end: 5, field: "fontSize", variable: size.id }]);
    expect(label.boundVariables.fontSize).toEqual({ type: "VARIABLE_ALIAS", id: size.id });
  });

  it("renames/removes modes, variables and collections and imports library variables", async () => {
    const { hub, f } = await setup();
    f.remoteVariable("var-key", "remote/accent", "FLOAT");
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Temp" },
      { op: "addMode", collection: "$col", name: "Alt" },
      { op: "renameCollection", collection: "$col", name: "Renamed" },
      { op: "renameMode", collection: "$col", mode: "Alt", name: "Alternate" },
      { op: "createVariable", ref: "v", collection: "$col", name: "x", type: "FLOAT", values: { default: 1, Alternate: 2 } },
      { op: "deleteVariable", variable: "$v" },
      { op: "removeMode", collection: "$col", mode: "Alternate" },
      { op: "importVariable", key: "var-key", ref: "remote" },
      { op: "createNode", ref: "n", type: "RECTANGLE", parent: "page:Home" },
      { op: "bindVariable", id: "$n", field: "width", variable: "$remote" },
      { op: "deleteCollection", collection: "$col" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect([...f.collections.values()].some((c) => c.name === "Renamed")).toBe(false);
    expect([...f.variables.values()].some((v) => v.name === "x")).toBe(false);
    const n = f.nodes.get(r.json.results[8].id);
    const remote = [...f.remoteVariables.values()][0];
    expect(n.boundVariables.width).toEqual({ type: "VARIABLE_ALIAS", id: remote.id });
  });

  it("creates, updates, applies and deletes styles", async () => {
    const { hub, f } = await setup();
    f.remoteStyle("text-key", "TEXT", "Library/Body");
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Styles" },
      { op: "createVariable", ref: "size", collection: "$col", name: "body", type: "FLOAT", values: { default: 14 } },
      { op: "createPaintStyle", ref: "ps", name: "Brand/Fill", description: "Brand colour", paints: [{ type: "SOLID", color: "#123456" }] },
      { op: "createTextStyle", ref: "ts", name: "Body", fontName: { family: "Inter", style: "Regular" }, fontSize: 14, lineHeight: { unit: "PIXELS", value: 20 }, bindings: { fontSize: "$size" } },
      { op: "createEffectStyle", ref: "es", name: "Shadow", effects: [{ type: "DROP_SHADOW", color: "#00000033", offset: { x: 0, y: 2 }, radius: 4, spread: 0, blendMode: "NORMAL", visible: true }] },
      { op: "createGridStyle", ref: "gs", name: "Grid", layoutGrids: [{ pattern: "COLUMNS", alignment: "STRETCH", offset: 0, gutterSize: 16, count: 4, visible: true, color: "#ff000033" }] },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 100, height: 100 },
      { op: "createNode", ref: "text", type: "TEXT", parent: "page:Home", characters: "Hello world" },
      { op: "applyStyle", id: "$box", type: "paint", style: "Brand/Fill" },
      { op: "applyStyle", id: "$box", type: "effect", style: "$es" },
      { op: "applyStyle", id: "$box", type: "grid", style: "Grid" },
      { op: "applyStyle", id: "$text", type: "text", style: "Body", range: { start: 0, end: 5 } },
      { op: "applyStyle", id: "$text", type: "text", key: "text-key" },
      { op: "createNode", ref: "other", type: "FRAME", parent: "page:Home" },
      { op: "applyStyle", id: "$other", type: "paint", fromNode: "$box" },
      { op: "applyStyle", id: "$other", type: "paint", detach: true },
      { op: "updateStyle", style: "$ps", name: "Brand/Primary", paints: [{ type: "SOLID", color: "#abcdef" }] },
      { op: "createPaintStyle", ref: "temp", name: "Temp", paints: [] },
      { op: "deleteStyle", style: "$temp" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const ps = f.styles.get(r.json.results[2].id);
    expect(ps.name).toBe("Brand/Primary");
    expect(ps.paints[0].color).toEqual({ r: 0xab / 255, g: 0xcd / 255, b: 0xef / 255 });
    const ts = f.styles.get(r.json.results[3].id);
    expect(ts._boundCalls[0].field).toBe("fontSize");
    const es = f.styles.get(r.json.results[4].id);
    expect(es.effects[0].type).toBe("DROP_SHADOW");
    const gs = f.styles.get(r.json.results[5].id);
    expect(gs.layoutGrids[0].count).toBe(4);
    const box = f.nodes.get(r.json.results[6].id);
    expect(box.fillStyleId).toBe(ps.id);
    expect(box.effectStyleId).toBe(es.id);
    expect(box.gridStyleId).toBe(gs.id);
    const text = f.nodes.get(r.json.results[7].id);
    expect(text._rangeCalls.some((c: any) => c.field === "textStyleId" && c.start === 0 && c.end === 5 && c.value === ts.id)).toBe(true);
    expect(text.textStyleId).toBe(f.remoteStyles.get("text-key")!.id);
    const other = f.nodes.get(r.json.results[13].id);
    expect(other.fillStyleId).toBe("");
    expect(f.styles.has(ts.id)).toBe(true);
    expect(f.styles.has(r.json.results[18].id)).toBe(false);
  });
});

describe("components and prototypes", () => {
  it("creates components, properties, references, instances and applies instance properties", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createComponent", ref: "btn", parent: "page:Home", name: "Button", width: 120, height: 40 },
      { op: "createNode", ref: "label", type: "TEXT", parent: "$btn", characters: "Label" },
      { op: "addComponentProperty", id: "$btn", name: "Label", type: "TEXT", defaultValue: "Button", ref: "labelProp" },
      { op: "setComponentPropertyReferences", id: "$label", references: { characters: "$labelProp" } },
      { op: "editComponentProperty", id: "$btn", property: "$labelProp", name: "Title", description: "Button title" },
      { op: "createInstance", ref: "inst", component: "$btn", parent: "page:Home", x: 10, y: 20 },
      { op: "setInstanceProperties", id: "$inst", properties: { Title: "Buy now" } },
      { op: "createInstance", ref: "inst2", component: "Button", parent: "page:Home" },
      { op: "createInstance", ref: "inst3", fromInstance: "$inst", parent: "page:Home" },
      { op: "swapComponent", id: "$inst2", component: "$btn" },
      { op: "resetOverrides", id: "$inst2" },
      { op: "detachInstance", id: "$inst3", ref: "detached" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const btn = f.nodes.get(r.json.results[0].id);
    expect(btn.type).toBe("COMPONENT");
    const label = f.nodes.get(r.json.results[1].id);
    expect(label.componentPropertyReferences.characters.startsWith("Label#")).toBe(true);
    const propKeys = Object.keys(btn.componentPropertyDefinitions);
    expect(propKeys[0]!.startsWith("Title#")).toBe(true);
    expect(btn.componentPropertyDefinitions[propKeys[0]!].description).toBe("Button title");
    const inst = f.nodes.get(r.json.results[5].id);
    expect(inst.type).toBe("INSTANCE");
    expect(inst._propertiesSet[0]).toEqual({ [propKeys[0]!]: "Buy now" });
    const inst2 = f.nodes.get(r.json.results[7].id);
    expect(inst2._swappedTo).toBe(btn.id);
    expect(inst2._overridesReset).toBe(1);
    const inst3 = f.nodes.get(r.json.results[8].id);
    expect(inst3.type).toBe("FRAME");
    expect(inst3.getMainComponentAsync).toBeUndefined();
  });

  it("imports library components, matches variants, combines variants and converts frames", async () => {
    const { hub, f } = await setup();
    const set = f.componentSet("ButtonSet", { Variant: { type: "VARIANT", defaultValue: "Primary", variantOptions: ["Primary", "Secondary"] } });
    f.component({ name: "Variant=Primary", w: 10, h: 10 }, set, { Variant: "Primary" });
    f.component({ name: "Variant=Secondary", w: 10, h: 10 }, set, { Variant: "Secondary" });
    f.remoteComponent("comp-key", "Remote/Icon");
    f.remoteComponent("set-key", "Remote/Set", "COMPONENT_SET");
    const r = await apply(hub, [
      { op: "importComponent", key: "comp-key", ref: "remoteComp" },
      { op: "importComponentSet", key: "set-key", ref: "remoteSet" },
      { op: "createInstance", component: "$remoteComp", parent: "page:Home" },
      { op: "createInstance", componentSet: "ButtonSet", variant: { Variant: "Secondary" }, parent: "page:Home" },
      { op: "createNode", ref: "f1", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "convertToComponent", id: "$f1", ref: "comp1" },
      { op: "createComponent", ref: "v1", parent: "page:Home", name: "Variant=One" },
      { op: "createComponent", ref: "v2", parent: "page:Home", name: "Variant=Two" },
      { op: "combineVariants", ref: "vset", ids: ["$v1", "$v2"], parent: "page:Home" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const inst = f.nodes.get(r.json.results[2].id);
    expect(inst.getMainComponentAsync).toBeTruthy();
    const variantInst = f.nodes.get(r.json.results[3].id);
    const main = await variantInst.getMainComponentAsync();
    expect(main.variantProperties).toEqual({ Variant: "Secondary" });
    const comp1 = f.nodes.get(r.json.results[5].id);
    expect(comp1.type).toBe("COMPONENT");
    const vset = f.nodes.get(r.json.results[8].id);
    expect(vset.type).toBe("COMPONENT_SET");
    expect(vset.children.map((c: any) => c.name)).toEqual(["Variant=One", "Variant=Two"]);
  });

  it("sets reactions with $ref destinations, and manages pages, tree ops and plugin data", async () => {
    const { hub, f, page } = await setup();
    const r = await apply(hub, [
      { op: "createPage", ref: "p2", name: "Screen 2" },
      { op: "createNode", ref: "target", type: "FRAME", parent: "$p2", name: "Target", width: 50, height: 50 },
      { op: "setCurrentPage", id: "$p2" },
      { op: "createNode", ref: "btn", type: "RECTANGLE", parent: "$p2", width: 20, height: 20 },
      { op: "setReactions", id: "$btn", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "$target", navigation: "OVERLAY", transition: { type: "MOVE_IN", direction: "LEFT", matchLayers: false, duration: 0.3, easing: { type: "EASE_OUT" } } }] }] },
      { op: "select", ids: ["$btn"] },
      { op: "reparent", id: "$btn", parent: "page:Home", x: 30, y: 40 },
      { op: "clone", id: "$btn", ref: "copy", parent: "page:Home", name: "Copy" },
      { op: "group", ref: "grp", ids: ["$btn", "$copy"], parent: "page:Home" },
      { op: "reorder", id: "$btn", to: "front" },
      { op: "zoomTo", id: "$btn" },
      { op: "setPluginData", id: "$btn", key: "memo", value: "hello" },
      { op: "setPluginData", id: "$btn", key: "shared", value: "yes", sharedNamespace: "figkit" },
      { op: "ungroup", id: "$grp" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const btn = f.nodes.get(r.json.results[3].id);
    const target = f.nodes.get(r.json.results[1].id);
    expect(btn.reactions[0].actions[0].destinationId).toBe(target.id);
    expect(btn._reactionsCalls).toBe(1);
    expect(f.nodes.get(r.json.results[0].id).type).toBe("PAGE");
    expect(f.nodes.get(r.json.results[6].id).parent).toBe(page);
    expect(f.nodes.get(r.json.results[6].id).x).toBe(30);
    const copy = f.nodes.get(r.json.results[7].id);
    expect(copy.name).toBe("Copy");
    expect(btn._pluginData.memo).toBe("hello");
    expect(btn._sharedPluginData.figkit.shared).toBe("yes");
    expect(f.scrolledTo).toEqual([[btn.id]]);
    expect(f.nodes.get(r.json.results[8].id)).toBeUndefined();
  });
});

describe("preflight and batch consistency", () => {
  it("runs booleanOp and flatten on same-batch refs without an explicit parent", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createNode", ref: "a", type: "RECTANGLE", parent: "page:Home", width: 10, height: 10 },
      { op: "createNode", ref: "b", type: "RECTANGLE", parent: "page:Home", width: 10, height: 10 },
      { op: "booleanOp", ref: "u", operation: "union", ids: ["$a", "$b"] },
      { op: "createNode", ref: "c", type: "RECTANGLE", parent: "page:Home", width: 4, height: 4 },
      { op: "createNode", ref: "d", type: "RECTANGLE", parent: "page:Home", width: 4, height: 4 },
      { op: "flatten", ref: "v", ids: ["$c", "$d"] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.nodes.get(r.json.results[2].id).type).toBe("BOOLEAN_OPERATION");
    expect(f.nodes.get(r.json.results[5].id).type).toBe("VECTOR");
  });

  it("validates createVariable modes against same-batch addMode/renameMode and pending collections", async () => {
    const { hub, f } = await setup();
    f.setCollectionModes("Memo", [{ id: "light", name: "Light" }]);
    const r = await apply(hub, [
      { op: "addMode", collection: "Memo", name: "Dark" },
      { op: "createVariable", collection: "Memo", name: "accent", type: "COLOR", values: { default: "#ffffff", Dark: "#000000" } },
      { op: "renameMode", collection: "Memo", mode: "Light", name: "Base" },
      { op: "createVariable", collection: "Memo", name: "muted", type: "COLOR", values: { Base: "#888888" } },
      { op: "createCollection", ref: "fresh", name: "Fresh" },
      { op: "addMode", collection: "$fresh", name: "Night" },
      { op: "createVariable", collection: "$fresh", name: "ok", type: "FLOAT", values: { default: 1, Night: 2 } },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const memo = f.collections.get("VC:Memo")!;
    const dark = memo.modes.find((m: any) => m.name === "Dark")!;
    const accent = [...f.variables.values()].find((v) => v.name === "accent")!;
    expect(accent.valuesByMode[dark.modeId]).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    const muted = [...f.variables.values()].find((v) => v.name === "muted")!;
    expect(muted.valuesByMode.light).toEqual({ r: 0x88 / 255, g: 0x88 / 255, b: 0x88 / 255, a: 1 });
    const fresh = [...f.collections.values()].find((c) => c.name === "Fresh")!;
    const night = fresh.modes.find((m: any) => m.name === "Night")!;
    const ok = [...f.variables.values()].find((v) => v.name === "ok")!;
    expect(ok.valuesByMode[night.modeId]).toBe(2);
  });

  it("rejects bad modes and a missing default mode before writing anything", async () => {
    const { hub, f } = await setup();
    f.setCollectionModes("Memo", [{ id: "light", name: "Light" }]);
    const badMode = await apply(hub, [
      { op: "addMode", collection: "Memo", name: "Dark" },
      { op: "createVariable", collection: "Memo", name: "x", type: "COLOR", values: { default: "#ffffff", Bogus: "#000000" } },
    ]);
    expect(badMode.code).toBe(1);
    expect(badMode.err).toMatch(/No mode "Bogus"/);
    expect([...f.variables.values()].some((v) => v.name === "x")).toBe(false);

    const noDefault = await apply(hub, [
      { op: "createCollection", ref: "fresh", name: "Fresh" },
      { op: "addMode", collection: "$fresh", name: "Night" },
      { op: "createVariable", collection: "$fresh", name: "x", type: "COLOR", values: { Night: "#000000" } },
    ]);
    expect(noDefault.code).toBe(1);
    expect(noDefault.err).toMatch(/default mode/);
    expect([...f.collections.values()].some((c) => c.name === "Fresh")).toBe(false);
    expect(f.commits).toBe(0);
  });

  it("resolves same-batch variables, collections and pages by name in preflight", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ffffff" } },
      { op: "createVariable", ref: "size", collection: "Memo", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "bindVariable", id: "$box", field: "fills.0.color", variable: "Memo/accent" },
      { op: "bindVariable", id: "$box", field: "width", variable: "size" },
      { op: "addMode", collection: "Memo", name: "Dark" },
      { op: "createVariable", collection: "Memo", name: "muted", type: "COLOR", values: { default: "#111111", Dark: "#222222" } },
      { op: "createPage", ref: "p2", name: "Screen 2" },
      { op: "createNode", ref: "onP2", type: "FRAME", parent: "page:Screen 2", width: 20, height: 20 },
      { op: "createPage", name: "Screen 3" },
      { op: "createNode", ref: "onP3", type: "FRAME", parent: "page:Screen 3", width: 30, height: 30 },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const box = f.nodes.get(r.json.results[3].id);
    const accent = [...f.variables.values()].find((v) => v.name === "accent")!;
    expect(box.fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
    const size = [...f.variables.values()].find((v) => v.name === "size")!;
    expect(box.boundVariables.width).toEqual({ type: "VARIABLE_ALIAS", id: size.id });
    const p2 = f.nodes.get(r.json.results[8].id);
    expect(p2.name).toBe("Screen 2");
    expect(f.nodes.get(r.json.results[9].id).parent).toBe(p2);
    const p3 = f.nodes.get(r.json.results[10].id);
    expect(p3.name).toBe("Screen 3");
    expect(f.nodes.get(r.json.results[11].id).parent).toBe(p3);
  });

  it("loads node and style fonts before applying text styles and binding text variables", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hello", w: 100, h: 20, font: { fontName: { family: "Memo Sans", style: "Regular" } } }, page);
    const styleId = f.style("Memo/Body", "TEXT");
    f.styles.get(styleId)!.fontName = { family: "Memo Serif", style: "Bold" };
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Tok" },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "applyStyle", id: node.id, type: "text", style: styleId },
      { op: "applyStyle", id: node.id, type: "text", style: styleId, range: { start: 0, end: 2 } },
      { op: "bindVariable", id: node.id, field: "textRange.fontSize", variable: "$size", start: 0, end: 2 },
      { op: "bindVariable", id: node.id, field: "fontSize", variable: "$size" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const sizeId = r.json.results[1].id;
    expect(node.textStyleId).toBe(styleId);
    expect(node._rangeCalls.some((c: any) => c.field === "textStyleId" && c.start === 0 && c.end === 2 && c.value === styleId)).toBe(true);
    expect(node._rangeBoundCalls).toEqual([{ start: 0, end: 2, field: "fontSize", variable: sizeId }]);
    expect(node._boundCalls).toEqual([{ field: "fontSize", variable: sizeId }]);
    expect(f.loadedFonts).toContain("Memo Sans Regular");
    expect(f.loadedFonts).toContain("Memo Serif Bold");
  });

  it("does not load text fonts when an update only touches non-text fields", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hi", w: 100, h: 20, font: { fontName: { family: "Missing Sans", style: "Regular" } } }, page);
    f.unloadableFonts.add("Missing Sans Regular");
    const r = await apply(hub, [{ op: "update", id: node.id, name: "Renamed", visible: false }]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(node.name).toBe("Renamed");
    expect(f.loadedFonts).not.toContain("Missing Sans Regular");
    const r2 = await apply(hub, [{ op: "update", id: node.id, characters: "Changed" }]);
    expect(r2.code).toBe(1);
    expect(r2.err).toMatch(/Could not load font/);
    expect(node.characters).toBe("Hi");
  });

  it("fails preflight for invalid effects, shaders, grids and guides without writing", async () => {
    const { hub, f } = await setup();
    const cases: { ops: unknown[]; re: RegExp }[] = [
      { ops: [{ op: "createNode", ref: "f1", type: "FRAME", parent: "page:Home" }, { op: "setEffects", id: "$f1", effects: [{ type: "SHADER", shaderName: "Missing" }] }], re: /SHADER needs id/ },
      { ops: [{ op: "createNode", ref: "f1", type: "FRAME", parent: "page:Home" }, { op: "setGuides", id: "$f1", guides: [{ axis: "Z", offset: 1 }] }], re: /axis must be/ },
      { ops: [{ op: "createEffectStyle", name: "Bad", effects: [{ type: "SHADER", shaderName: "Missing" }] }], re: /SHADER needs id/ },
      { ops: [{ op: "createNode", ref: "f1", type: "FRAME", parent: "page:Home", fills: [{ type: "SHADER", shaderName: "Missing" }] }], re: /SHADER needs id/ },
    ];
    for (const c of cases) {
      const before = f.nodes.size;
      const r = await apply(hub, c.ops);
      expect(r.code, r.out + r.err).toBe(1);
      expect(r.err).toMatch(c.re);
      expect(f.nodes.size).toBe(before);
      expect(f.styles.size).toBe(0);
      expect(f.commits).toBe(0);
    }
  });

  it("accepts VARIANT and SLOT component properties without a defaultValue", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createComponent", ref: "btn", parent: "page:Home", name: "Button", width: 100, height: 40 },
      { op: "addComponentProperty", id: "$btn", name: "State", type: "VARIANT" },
      { op: "addComponentProperty", id: "$btn", name: "Slot", type: "SLOT", slotSettings: { stretchChildOnInsert: true } },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const btn = f.nodes.get(r.json.results[0].id);
    expect(btn.componentPropertyDefinitions.State.type).toBe("VARIANT");
    const slotKey = Object.keys(btn.componentPropertyDefinitions).find((k) => k.startsWith("Slot#"))!;
    expect(btn.componentPropertyDefinitions[slotKey].type).toBe("SLOT");
    expect(btn.componentPropertyDefinitions[slotKey].slotSettings).toEqual({ stretchChildOnInsert: true });
  });

  it("binds paint-level variables and normalises their colours", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Palette" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#ff0000", variable: "$accent" }, { variable: "$accent" }] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const box = f.nodes.get(r.json.results[2].id);
    const accent = [...f.variables.values()].find((v) => v.name === "accent")!;
    expect(box.fills[0].color).toEqual({ r: 1, g: 0, b: 0 });
    expect(box.fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
    expect(box.fills[1].type).toBe("SOLID");
    expect(box.fills[1].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
  });

  it("rejects updateStyle fields that do not match a same-batch $ref style's type", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createTextStyle", ref: "ts", name: "Body", fontSize: 14 },
      { op: "updateStyle", style: "$ts", paints: [{ type: "SOLID", color: "#ffffff" }] },
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/only valid on a PAINT style/);
    expect(f.styles.size).toBe(0);
    expect(f.commits).toBe(0);
  });

  it("sets string gridAutoTracks on a grid frame", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [{ op: "createNode", ref: "grid", type: "FRAME", parent: "page:Home", width: 100, height: 100, layoutMode: "GRID", gridAutoTracks: "ROWS" }]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.nodes.get(r.json.results[0].id).gridAutoTracks).toBe("ROWS");
  });

  it("does not import library resources during dry-run or a failed preflight", async () => {
    const { hub, f } = await setup();
    f.remoteVariable("var-key", "remote/accent", "FLOAT");
    f.remoteComponent("comp-key", "Remote/Icon");
    f.remoteComponent("set-key", "Remote/Set", "COMPONENT_SET");
    f.remoteStyle("text-key", "TEXT", "Library/Body");
    const before = f.nodes.size;
    const ops = [
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "createNode", ref: "text", type: "TEXT", parent: "page:Home", characters: "Hi" },
      { op: "importVariable", key: "var-key", ref: "remoteVar" },
      { op: "importComponent", key: "comp-key", ref: "remoteComp" },
      { op: "importComponentSet", key: "set-key", ref: "remoteSet" },
      { op: "createInstance", component: "$remoteComp", parent: "page:Home" },
      { op: "applyStyle", id: "$text", type: "text", key: "text-key" },
      { op: "bindVariable", id: "$box", field: "width", variable: "$remoteVar" },
    ];
    const dry = await apply(hub, ops, ["--dry-run"]);
    expect(dry.code, dry.out + dry.err).toBe(0);
    expect(f.imports).toEqual([]);
    expect(f.nodes.size).toBe(before);

    const failed = await apply(hub, [...ops, { op: "update", id: "99:99", name: "Missing" }]);
    expect(failed.code).toBe(1);
    expect(f.imports).toEqual([]);
    expect(f.nodes.size).toBe(before);

    const real = await apply(hub, ops);
    expect(real.code, real.out + real.err).toBe(0);
    expect(f.imports.sort()).toEqual(["component:comp-key", "componentSet:set-key", "style:text-key", "variable:var-key"]);
  });

  it("loads text fonts when resizing a text node that switches textAutoResize", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hi", w: 50, h: 20, font: { fontName: { family: "Resize Sans", style: "Regular" } } }, page);
    node.textAutoResize = "WIDTH_AND_HEIGHT";
    const r = await apply(hub, [{ op: "update", id: node.id, width: 200 }]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(node.textAutoResize).toBe("HEIGHT");
    expect(node.width).toBe(200);
    expect(f.loadedFonts).toContain("Resize Sans Regular");

    f.unloadableFonts.add("Resize Sans Regular");
    const bad = f.node({ type: "TEXT", name: "Other", text: "Hi", w: 50, h: 20, font: { fontName: { family: "Resize Sans", style: "Regular" } } }, page);
    bad.textAutoResize = "WIDTH_AND_HEIGHT";
    const r2 = await apply(hub, [{ op: "update", id: bad.id, width: 100 }]);
    expect(r2.code).toBe(1);
    expect(r2.err).toMatch(/Could not load font/);
    expect(bad.width).toBe(50);
  });

  it("allows select on a page switched to earlier in the same batch", async () => {
    const { hub, f } = await setup();
    const p2 = f.node({ type: "PAGE", name: "Screen 2" } as any);
    const child = f.node({ type: "RECTANGLE", name: "R", w: 10, h: 10 }, p2);
    const r = await apply(hub, [
      { op: "setCurrentPage", id: p2.id },
      { op: "select", ids: [child.id] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.currentPage.id).toBe(p2.id);
    expect(f.currentPage.selection).toEqual([child]);
  });

  it("rejects non-node refs used as node targets in preflight", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "uploadImage", ref: "img", path: imgPath },
      { op: "select", ids: ["$img"] },
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not a node/);
    expect(f.images.size).toBe(0);
    expect(f.commits).toBe(0);
  });

  it("validates component ops on same-batch $ref targets during preflight", async () => {
    const { hub, f } = await setup();
    const add = await apply(hub, [
      { op: "createNode", ref: "f", type: "FRAME", parent: "page:Home" },
      { op: "addComponentProperty", id: "$f", name: "x", type: "TEXT", defaultValue: "x" },
    ]);
    expect(add.code).toBe(1);
    expect(add.err).toMatch(/needs a COMPONENT or COMPONENT_SET node/);
    expect(f.nodes.size).toBe(1);

    const set = await apply(hub, [
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$box", properties: { Label: "Hi" } },
    ]);
    expect(set.code).toBe(1);
    expect(set.err).toMatch(/not INSTANCE/);
    expect(f.nodes.size).toBe(1);

    const missingVar = await apply(hub, [
      { op: "createComponent", ref: "comp", parent: "page:Home", name: "Btn" },
      { op: "addComponentProperty", id: "$comp", name: "Label", type: "TEXT", defaultValue: "x" },
      { op: "createInstance", ref: "inst", component: "$comp", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$inst", properties: { Label: { variable: "NoSuchVar" } } },
    ]);
    expect(missingVar.code).toBe(1);
    expect(missingVar.err).toMatch(/No variable "NoSuchVar"/);
    expect(f.nodes.size).toBe(1);
  });

  it("validates setVariableValue on a variable created in the same batch", async () => {
    const { hub, f } = await setup();
    const badMode = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "v", collection: "$col", name: "x", type: "FLOAT", values: { default: 1 } },
      { op: "setVariableValue", variable: "$v", mode: "Bogus", value: 2 },
    ]);
    expect(badMode.code).toBe(1);
    expect(badMode.err).toMatch(/No mode "Bogus"/);
    expect([...f.collections.values()].some((c) => c.name === "Memo")).toBe(false);

    const badValue = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "v", collection: "$col", name: "x", type: "FLOAT", values: { default: 1 } },
      { op: "setVariableValue", variable: "$v", value: "abc" },
    ]);
    expect(badValue.code).toBe(1);
    expect(badValue.err).toMatch(/value must be a number/);
    expect([...f.collections.values()].some((c) => c.name === "Memo")).toBe(false);
  });

  it("rejects unknown modes on a new collection and supports the default mode keyword", async () => {
    const { hub, f } = await setup();
    const bad = await apply(hub, [
      { op: "createCollection", ref: "c", name: "New" },
      { op: "addMode", collection: "$c", name: "Dark" },
      { op: "createVariable", collection: "$c", name: "x", type: "COLOR", values: { default: "#ffffff", Light: "#000000" } },
    ]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/No mode "Light"/);
    expect([...f.collections.values()].some((c) => c.name === "New")).toBe(false);

    const ok = await apply(hub, [
      { op: "createCollection", ref: "c", name: "New" },
      { op: "renameMode", collection: "$c", mode: "default", name: "Light" },
      { op: "addMode", collection: "$c", name: "Dark" },
      { op: "createVariable", collection: "$c", name: "x", type: "COLOR", values: { Light: "#ffffff", Dark: "#000000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home" },
      { op: "setNodeMode", id: "$box", collection: "New", mode: "default" },
    ]);
    expect(ok.code, ok.out + ok.err).toBe(0);
    const col = [...f.collections.values()].find((c) => c.name === "New")!;
    expect(col.modes.map((m: any) => m.name)).toEqual(["Light", "Dark"]);
    const box = f.nodes.get(ok.json.results[4].id);
    expect(box._explicitModes[col.id]).toBe(col.defaultModeId);
  });

  it("allows adding children to an instance in the same batch", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createComponent", ref: "btn", parent: "page:Home", name: "Button", width: 100, height: 40 },
      { op: "createInstance", ref: "inst", component: "$btn", parent: "page:Home" },
      { op: "createNode", ref: "label", type: "TEXT", parent: "$inst", characters: "Hi" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const inst = f.nodes.get(r.json.results[1].id);
    const label = f.nodes.get(r.json.results[2].id);
    expect(label.parent).toBe(inst);
    expect(inst.children).toContain(label);
  });

  it("rejects non-component $refs in setInstanceProperties during preflight", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home" },
      { op: "createComponent", ref: "comp", parent: "page:Home", name: "Btn" },
      { op: "addComponentProperty", id: "$comp", name: "Icon", type: "INSTANCE_SWAP", defaultValue: "" },
      { op: "createInstance", ref: "inst", component: "$comp", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$inst", properties: { Icon: "$box" } },
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not a component/);
    expect(f.nodes.size).toBe(1);
  });

  it("resolves a same-batch variable in an existing collection as Collection/Name", async () => {
    const { hub, f } = await setup();
    f.setCollectionModes("Memo", [{ id: "light", name: "Light" }]);
    const r = await apply(hub, [
      { op: "createVariable", collection: "Memo", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "bindVariable", id: "$box", field: "fills.0.color", variable: "Memo/accent" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const box = f.nodes.get(r.json.results[1].id);
    const accent = [...f.variables.values()].find((v) => v.name === "accent")!;
    expect(box.fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: accent.id });
  });

  it("fails preflight for unknown named variables, image hashes and style ids", async () => {
    const { hub, f } = await setup();
    const cases: { ops: unknown[]; re: RegExp }[] = [
      { ops: [{ op: "createNode", ref: "n", type: "FRAME", parent: "page:Home", fills: [{ type: "SOLID", color: "#000000", variable: "Missing" }] }], re: /No variable "Missing"/ },
      { ops: [{ op: "createNode", ref: "n", type: "FRAME", parent: "page:Home", fills: [{ type: "IMAGE", image: "no-such-hash" }] }], re: /image no-such-hash not found/ },
      { ops: [{ op: "createNode", ref: "n", type: "FRAME", parent: "page:Home" }, { op: "setImageFill", id: "$n", hash: "no-such-hash" }], re: /image no-such-hash not found/ },
      { ops: [{ op: "createNode", ref: "n", type: "TEXT", parent: "page:Home", characters: "Hi", textStyleId: "S:missing" }], re: /textStyleId: style S:missing not found/ },
      { ops: [{ op: "createNode", ref: "n", type: "TEXT", parent: "page:Home", characters: "Hi", fillStyleId: "S:missing" }], re: /fillStyleId: style S:missing not found/ },
    ];
    for (const c of cases) {
      const before = f.nodes.size;
      const r = await apply(hub, c.ops);
      expect(r.code, r.out + r.err).toBe(1);
      expect(r.err).toMatch(c.re);
      expect(f.nodes.size).toBe(before);
      expect(f.commits).toBe(0);
    }
  });

  it("rejects applyStyle on nodes without fills during preflight", async () => {
    const { hub, f, page } = await setup();
    const styleId = f.style("Brand", "PAINT");
    const r = await apply(hub, [{ op: "applyStyle", id: page.id, type: "paint", style: styleId }]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/has no fills/);
  });

  it("loads text fonts before binding characters", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Label", text: "Hello", w: 100, h: 20, font: { fontName: { family: "Bind Sans", style: "Regular" } } }, page);
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Tok" },
      { op: "createVariable", ref: "label", collection: "$col", name: "label", type: "STRING", values: { default: "Hi" } },
      { op: "bindVariable", id: node.id, field: "characters", variable: "$label" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.loadedFonts).toContain("Bind Sans Regular");
    expect(node._boundCalls).toEqual([{ field: "characters", variable: r.json.results[1].id }]);
  });

  it("finds styles and components created without a ref by name in the same batch", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createPaintStyle", name: "Brand/Fill", paints: [{ type: "SOLID", color: "#123456" }] },
      { op: "createComponent", name: "Btn", parent: "page:Home", width: 40, height: 20 },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "applyStyle", id: "$box", type: "paint", style: "Brand/Fill" },
      { op: "createInstance", component: "Btn", parent: "page:Home" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const box = f.nodes.get(r.json.results[2].id);
    expect(box.fillStyleId).toBe(r.json.results[0].id);
    expect(f.nodes.get(r.json.results[4].id).type).toBe("INSTANCE");
  });

  it("rejects non-node refs in update and deleteNode during preflight", async () => {
    const { hub, f } = await setup();
    const up = await apply(hub, [
      { op: "uploadImage", ref: "img", path: imgPath },
      { op: "update", id: "$img", name: "x" },
    ]);
    expect(up.code).toBe(1);
    expect(up.err).toMatch(/is not a node/);
    expect(f.images.size).toBe(0);
    const del = await apply(hub, [
      { op: "uploadImage", ref: "img", path: imgPath },
      { op: "deleteNode", ids: ["$img"] },
    ]);
    expect(del.code).toBe(1);
    expect(del.err).toMatch(/is not a node/);
    expect(f.images.size).toBe(0);
  });

  it("rejects an out-of-range applyStyle range in preflight", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hi!", w: 50, h: 20 }, page);
    const styleId = f.style("Memo/Body", "TEXT");
    const r = await apply(hub, [{ op: "applyStyle", id: node.id, type: "text", style: styleId, range: { start: 0, end: 100 } }]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/exceeds the text length 3/);
    expect(node.textStyleId).toBeFalsy();
    expect(node._rangeCalls ?? []).toEqual([]);
  });

  it("rejects colour objects for non-COLOR variables in plugin preflight", async () => {
    const f = new FakeFile();
    f.setCollectionModes("C", [{ id: "d", name: "Default" }]);
    const res = await applyOps(f.api as any, {
      ops: [{ op: "createVariable", collection: "C", name: "x", type: "FLOAT", values: { default: { r: 1, g: 0, b: 0 } } }] as any,
    });
    expect(res.ok).toBe(false);
    expect(res.preflight?.[0]?.error).toMatch(/must be a FLOAT value/);
  });

  it("resolves same-batch renames by name in preflight", async () => {
    const { hub, f, page } = await setup();
    f.setCollectionModes("OldCol", [{ id: "light", name: "Light" }]);
    const varId = f.variable("accent", "Tok", undefined, "FLOAT");
    const styleId = f.style("OldStyle", "PAINT");
    const r = await apply(hub, [
      { op: "update", id: page.id, name: "Renamed Page" },
      { op: "createNode", ref: "n", type: "FRAME", parent: "page:Renamed Page", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "createVariable", collection: "OldCol", name: "kept", type: "FLOAT", values: { default: 5 } },
      { op: "renameCollection", collection: "OldCol", name: "NewCol" },
      { op: "createVariable", collection: "NewCol", name: "fresh", type: "COLOR", values: { default: "#ffffff" } },
      { op: "bindVariable", id: "$n", field: "opacity", variable: "NewCol/kept" },
      { op: "updateVariable", variable: varId, name: "primary" },
      { op: "bindVariable", id: "$n", field: "width", variable: "primary" },
      { op: "updateStyle", style: styleId, name: "NewStyle" },
      { op: "applyStyle", id: "$n", type: "paint", style: "NewStyle" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(page.name).toBe("Renamed Page");
    const n = f.nodes.get(r.json.results[1].id);
    expect(n.parent).toBe(page);
    expect(f.collections.get("VC:OldCol").name).toBe("NewCol");
    expect(n.boundVariables.opacity).toEqual({ type: "VARIABLE_ALIAS", id: [...f.variables.values()].find((v) => v.name === "kept")!.id });
    expect(f.variables.get(varId).name).toBe("primary");
    expect(f.styles.get(styleId).name).toBe("NewStyle");
    expect(n.fillStyleId).toBe(styleId);
  });

  it("rejects variable type mismatches in preflight", async () => {
    const { hub, f } = await setup();
    const alias = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "createVariable", ref: "bad", collection: "$col", name: "bad", type: "COLOR", values: { default: { alias: "$size" } } },
    ]);
    expect(alias.code).toBe(1);
    expect(alias.err).toMatch(/alias variable is FLOAT, not COLOR/);
    expect([...f.collections.values()].some((c) => c.name === "Memo")).toBe(false);

    const bind = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "bindVariable", id: "$box", field: "width", variable: "$accent" },
    ]);
    expect(bind.code).toBe(1);
    expect(bind.err).toMatch(/field "width" needs a FLOAT variable \(got COLOR\)/);
    expect(f.nodes.size).toBe(1);

    const paint = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", fills: [{ type: "SOLID", color: "#000000", variable: "$size" }] },
    ]);
    expect(paint.code).toBe(1);
    expect(paint.err).toMatch(/must be a COLOR variable \(got FLOAT\)/);
    expect(f.nodes.size).toBe(1);

    const style = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createTextStyle", name: "Body", bindings: { fontSize: "$accent" } },
    ]);
    expect(style.code).toBe(1);
    expect(style.err).toMatch(/bindings\.fontSize needs a FLOAT variable \(got COLOR\)/);
    expect(f.styles.size).toBe(0);
  });

  it("validates bindVariable fields and devStatus on same-batch $ref nodes", async () => {
    const { hub, f } = await setup();
    const textField = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "createNode", ref: "card", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "bindVariable", id: "$card", field: "fontSize", variable: "$size" },
    ]);
    expect(textField.code).toBe(1);
    expect(textField.err).toMatch(/"fontSize" is only bindable on a TEXT node/);
    expect(f.nodes.size).toBe(1);

    const index = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "card", type: "FRAME", parent: "page:Home", fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "bindVariable", id: "$card", field: "fills.9.color", variable: "$accent" },
    ]);
    expect(index.code).toBe(1);
    expect(index.err).toMatch(/index 9 is out of range/);
    expect(f.nodes.size).toBe(1);

    const dev = await apply(hub, [
      { op: "createNode", ref: "parent", type: "FRAME", parent: "page:Home" },
      { op: "createNode", ref: "child", type: "RECTANGLE", parent: "$parent", width: 5, height: 5 },
      { op: "update", id: "$child", devStatus: { type: "READY_FOR_DEV" } },
    ]);
    expect(dev.code).toBe(1);
    expect(dev.err).toMatch(/devStatus can only be set on a node directly under a page or section/);
    expect(f.nodes.size).toBe(1);
  });

  it("validates component properties on real components in preflight", async () => {
    const { hub, f } = await setup();
    const comp = f.component({
      name: "Btn",
      w: 40,
      h: 20,
      props: {
        Ready: { type: "BOOLEAN", defaultValue: false },
        Slot: { type: "SLOT", defaultValue: "" },
        VariantProp: { type: "VARIANT", defaultValue: "A", variantOptions: ["A", "B"] },
      },
    });
    const inst = f.instance(comp, f.currentPage);
    const cases: { ops: unknown[]; re: RegExp }[] = [
      { ops: [{ op: "setInstanceProperties", id: inst.id, properties: { Readyy: true } }], re: /No component property "Readyy"/ },
      { ops: [{ op: "setInstanceProperties", id: inst.id, properties: { Slot: "x" } }], re: /SLOT properties cannot be set/ },
      { ops: [{ op: "setInstanceProperties", id: inst.id, properties: { Ready: "yes" } }], re: /must be true or false \(BOOLEAN\)/ },
      { ops: [{ op: "setInstanceProperties", id: inst.id, properties: { VariantProp: "C" } }], re: /must be one of: A, B/ },
      { ops: [{ op: "deleteComponentProperty", id: comp.id, property: "VariantProp" }], re: /does not support VARIANT/ },
      { ops: [{ op: "editComponentProperty", id: comp.id, property: "Ready", defaultValue: "yes" }], re: /must be true or false for BOOLEAN/ },
    ];
    const before = f.nodes.size;
    for (const c of cases) {
      const r = await apply(hub, c.ops);
      expect(r.code, r.out + r.err).toBe(1);
      expect(r.err).toMatch(c.re);
      expect(f.nodes.size).toBe(before);
    }
    const ok = await apply(hub, [{ op: "setInstanceProperties", id: inst.id, properties: { Ready: true } }]);
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect(inst._propertiesSet).toEqual([{ Ready: true }]);
  });

  it("allows rangeStyles on a same-batch $ref text node without repeating text", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createNode", ref: "title", type: "TEXT", parent: "page:Home", characters: "Hello" },
      { op: "setText", id: "$title", rangeStyles: [{ start: 0, end: 5, fontSize: 20 }] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const title = f.nodes.get(r.json.results[0].id);
    expect(title._rangeCalls.some((c: any) => c.field === "fontSize" && c.start === 0 && c.end === 5 && c.value === 20)).toBe(true);
  });

  it("surfaces shader import failures during execute", async () => {
    const { hub, f } = await setup();
    f.shaders.push({ id: "shader-1", name: "Glow", imported: false });
    (f.api as any).importShaderById = async () => {
      throw new Error("shader import failed");
    };
    const r = await apply(hub, [
      { op: "createNode", ref: "frame", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "setEffects", id: "$frame", effects: [{ type: "SHADER", shaderName: "Glow", visible: true }] },
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/shader import failed/);
  });

  it("tracks fields set by update on a same-batch $ref node", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10 },
      { op: "update", id: "$box", fills: [{ type: "SOLID", color: "#000000" }] },
      { op: "bindVariable", id: "$box", field: "fills.0.color", variable: "$accent" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const box = f.nodes.get(r.json.results[2].id);
    expect(box.fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: r.json.results[1].id });
  });

  it("applies text content before sizing and uses HEIGHT for width-only text nodes", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [{ op: "createNode", ref: "t", type: "TEXT", parent: "page:Home", characters: "Hello world", width: 100 }]);
    expect(r.code, r.out + r.err).toBe(0);
    const node = f.nodes.get(r.json.results[0].id);
    expect(node.characters).toBe("Hello world");
    expect(node.width).toBe(100);
    expect(node.textAutoResize).toBe("HEIGHT");
  });

  it("validates pending node paint defaults and text length in bindVariable", async () => {
    const { hub, f } = await setup();
    const effects = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "accent", collection: "$col", name: "accent", type: "COLOR", values: { default: "#ff0000" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home" },
      { op: "bindVariable", id: "$box", field: "effects.0.color", variable: "$accent" },
    ]);
    expect(effects.code).toBe(1);
    expect(effects.err).toMatch(/index 0 is out of range \(effects has 0\)/);
    expect(f.nodes.size).toBe(1);

    const text = await apply(hub, [
      { op: "createCollection", ref: "col", name: "Memo" },
      { op: "createVariable", ref: "size", collection: "$col", name: "size", type: "FLOAT", values: { default: 12 } },
      { op: "createNode", ref: "title", type: "TEXT", parent: "page:Home", characters: "Hello" },
      { op: "bindVariable", id: "$title", field: "textRange.fontSize", variable: "$size", start: 0, end: 9 },
    ]);
    expect(text.code).toBe(1);
    expect(text.err).toMatch(/textRange end 9 exceeds the text length 5/);
    expect(f.nodes.size).toBe(1);
  });

  it("sets literal $ strings on TEXT properties and validates INSTANCE_SWAP refs", async () => {
    const { hub, f } = await setup();
    const comp = f.component({
      name: "Row",
      w: 40,
      h: 20,
      props: {
        Price: { type: "TEXT", defaultValue: "" },
        Icon: { type: "INSTANCE_SWAP", defaultValue: "" },
      },
    });
    const inst = f.instance(comp, f.currentPage);
    const ok = await apply(hub, [{ op: "setInstanceProperties", id: inst.id, properties: { Price: "$10" } }]);
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect(inst._propertiesSet).toEqual([{ Price: "$10" }]);
    const bad = await apply(hub, [{ op: "setInstanceProperties", id: inst.id, properties: { Icon: "$missing" } }]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/unknown ref "\$missing"/);
  });

  it("rejects node properties unsupported by the target node type", async () => {
    const { hub, f, page } = await setup();
    const group = f.node({ type: "GROUP", name: "G", w: 10, h: 10 }, page);
    const g = await apply(hub, [{ op: "update", id: group.id, name: "X", fills: [{ type: "SOLID", color: "#000000" }] }]);
    expect(g.code).toBe(1);
    expect(g.err).toMatch(/"fills" is not supported on GROUP nodes/);
    expect(group.name).toBe("G");

    const slice = await apply(hub, [{ op: "createNode", type: "SLICE", parent: "page:Home", fills: [{ type: "SOLID", color: "#000000" }] }]);
    expect(slice.code).toBe(1);
    expect(slice.err).toMatch(/"fills" is not supported on SLICE nodes/);

    const sliceNode = f.node({ type: "SLICE", name: "S", w: 10, h: 10 }, page);
    const sliceFx = await apply(hub, [{ op: "update", id: sliceNode.id, effects: [{ type: "DROP_SHADOW", offset: { x: 0, y: 2 }, radius: 4, color: "#00000033" }] }]);
    expect(sliceFx.code).toBe(1);
    expect(sliceFx.err).toMatch(/"effects" is not supported on SLICE nodes/);

    const parent = f.node({ type: "FRAME", name: "Parent", w: 100, h: 100 }, page);
    const child = f.node({ type: "RECTANGLE", name: "Child", w: 10, h: 10 }, parent);
    const fill = await apply(hub, [{ op: "update", id: child.id, layoutSizingHorizontal: "FILL" }]);
    expect(fill.code).toBe(1);
    expect(fill.err).toMatch(/layoutSizingHorizontal: FILL" needs a parent with auto layout/);
  });

  it("allows clearing text and fill style ids with an empty string", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hi", w: 50, h: 20 }, page);
    const styleId = f.style("Memo/Body", "TEXT");
    node.textStyleId = styleId;
    const r = await apply(hub, [{ op: "update", id: node.id, textStyleId: "" }]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(node.textStyleId).toBe("");
  });

  it("validates setText fillStyleId in preflight", async () => {
    const { hub, f, page } = await setup();
    const node = f.node({ type: "TEXT", name: "Body", text: "Hi", w: 50, h: 20 }, page);
    const r = await apply(hub, [{ op: "setText", id: node.id, text: "new", fillStyleId: "S:missing" }]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/fillStyleId: style S:missing not found/);
    expect(node.characters).toBe("Hi");
  });

  it("creates one image for TEXT image fills", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [{ op: "createNode", ref: "t", type: "TEXT", parent: "page:Home", characters: "x", fills: [{ type: "IMAGE", path: imgPath }] }]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.images.size).toBe(1);
  });

  it("finds components created with createNode type COMPONENT by name in the same batch", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createNode", ref: "btn", type: "COMPONENT", name: "Btn", parent: "page:Home", width: 40, height: 20 },
      { op: "createInstance", component: "Btn", parent: "page:Home" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.nodes.get(r.json.results[1].id).type).toBe("INSTANCE");
  });

  it("validates properties on same-batch pending component instances in preflight", async () => {
    const { hub, f } = await setup();
    const slot = await apply(hub, [
      { op: "createComponent", ref: "c", parent: "page:Home", name: "C" },
      { op: "addComponentProperty", id: "$c", name: "Slot", type: "SLOT", ref: "slotProp" },
      { op: "createInstance", ref: "i", component: "$c", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$i", properties: { Slot: "x" } },
    ]);
    expect(slot.code).toBe(1);
    expect(slot.err).toMatch(/SLOT properties cannot be set/);
    expect(f.nodes.size).toBe(1);

    const typo = await apply(hub, [
      { op: "createComponent", ref: "c", parent: "page:Home", name: "C" },
      { op: "addComponentProperty", id: "$c", name: "Title", type: "TEXT", defaultValue: "x", ref: "titleProp" },
      { op: "createInstance", ref: "i", component: "$c", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$i", properties: { Titlee: "x" } },
    ]);
    expect(typo.code).toBe(1);
    expect(typo.err).toMatch(/No component property "Titlee"/);
    expect(f.nodes.size).toBe(1);

    const ok = await apply(hub, [
      { op: "createComponent", ref: "c", parent: "page:Home", name: "C" },
      { op: "addComponentProperty", id: "$c", name: "Title", type: "TEXT", defaultValue: "x", ref: "titleProp" },
      { op: "createInstance", ref: "i", component: "$c", parent: "page:Home" },
      { op: "setInstanceProperties", id: "$i", properties: { Title: "Hello" } },
    ]);
    expect(ok.code, ok.out + ok.err).toBe(0);
  });

  it("resolves same-batch slash-named variables by full name", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", ref: "c", name: "Tokens" },
      { op: "createVariable", ref: "v", collection: "$c", name: "size/lg", type: "FLOAT", values: { default: 12 } },
      { op: "updateVariable", variable: "size/lg", name: "size/xl" },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home" },
      { op: "bindVariable", id: "$box", field: "width", variable: "Tokens/size/xl" },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    expect(f.nodes.get(r.json.results[3].id).boundVariables.width).toBeTruthy();
  });

  it("resolves Collection/Name when the collection name itself contains a slash", async () => {
    const { hub, f } = await setup();
    const r = await apply(hub, [
      { op: "createCollection", name: "Memo Color/Light" },
      { op: "createCollection", name: "Memo Color/Dark" },
      { op: "createVariable", collection: "Memo Color/Light", name: "bg/canvas", type: "COLOR", values: { default: "#f6f5f2" } },
      { op: "createVariable", collection: "Memo Color/Dark", name: "bg/canvas", type: "COLOR", values: { default: "#111113" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000", variable: "Memo Color/Light/bg/canvas" }] },
      { op: "createNode", ref: "box2", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000", variable: "Memo Color/Dark/bg/canvas" }] },
    ]);
    expect(r.code, r.out + r.err).toBe(0);
    const light = [...f.variables.values()].find((v) => v.name === "bg/canvas" && v.variableCollectionId === "VC:Memo Color/Light")!;
    const dark = [...f.variables.values()].find((v) => v.name === "bg/canvas" && v.variableCollectionId === "VC:Memo Color/Dark")!;
    expect(f.nodes.get(r.json.results[4].id).fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: light.id });
    expect(f.nodes.get(r.json.results[5].id).fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: dark.id });

    const pend = await apply(hub, [
      { op: "createCollection", name: "Brand/Colors" },
      { op: "createVariable", collection: "Brand/Colors", name: "text/primary", type: "COLOR", values: { default: "#1c1c1e" } },
      { op: "createNode", ref: "card", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000", variable: "Brand/Colors/text/primary" }] },
    ]);
    expect(pend.code, pend.out + pend.err).toBe(0);
    const v = [...f.variables.values()].find((x) => x.name === "text/primary")!;
    expect(f.nodes.get(pend.json.results[2].id).fills[0].boundVariables.color).toEqual({ type: "VARIABLE_ALIAS", id: v.id });
  });

  it("rejects Collection/Name references that match more than one collection split", async () => {
    const { hub, f } = await setup();
    const before = f.nodes.size;
    const r = await apply(hub, [
      { op: "createCollection", name: "A" },
      { op: "createCollection", name: "A/B" },
      { op: "createVariable", collection: "A", name: "B/C", type: "COLOR", values: { default: "#000000" } },
      { op: "createVariable", collection: "A/B", name: "C", type: "COLOR", values: { default: "#ffffff" } },
      { op: "createNode", ref: "box", type: "FRAME", parent: "page:Home", width: 10, height: 10, fills: [{ type: "SOLID", color: "#000000", variable: "A/B/C" }] },
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Multiple variables match "A\/B\/C"/);
    expect(f.nodes.size).toBe(before);
  });
});

describe("apply validation for new ops", () => {
  it("rejects bad image, svg, variable, style, component and reaction fields", () => {
    const bad = (ops: unknown[], re: RegExp) => {
      expect(() => prepareApply(JSON.stringify({ ops }))).toThrow(ApplyValidationError);
      expect(() => prepareApply(JSON.stringify({ ops }))).toThrow(re);
    };
    bad([{ op: "uploadImage", path: "/nonexistent/image.png" }], /cannot be read/);
    bad([{ op: "setImageFill", id: "1:1", scaleMode: "FILL" }], /exactly one of image, hash or path/);
    bad([{ op: "setImageFill", id: "1:1", hash: "h", filters: { blur: 1 } }], /not a known image filter/);
    bad([{ op: "createSvg", parent: "page:Home", path: "/nonexistent/a.svg" }], /cannot be read/);
    bad([{ op: "createVector", parent: "page:Home", vectorPaths: [{ windingRule: "BAD", data: "M0 0" }] }], /windingRule/);
    bad([{ op: "booleanOp", operation: "union", ids: ["1:1"] }], /at least 2/);
    bad([{ op: "createCollection", name: "" }], /name must be/);
    bad([{ op: "createVariable", collection: "C", name: "x", type: "COLOR", values: { default: "red" } }], /#rrggbb/);
    bad([{ op: "createVariable", collection: "C", name: "x", type: "FLOAT", values: { default: 1 }, ref: "v", bogus: 1 }], /unknown field "bogus"/);
    bad([{ op: "bindVariable", id: "1:1", field: "textRange.fontSize", variable: "v" }], /start\/end/);
    bad([{ op: "applyStyle", id: "1:1", type: "paint" }], /exactly one of style/);
    bad([{ op: "addComponentProperty", id: "1:1", name: "x", type: "SLOT", slotSettings: { bogus: true } }], /not a slot setting/);
    bad([{ op: "setReactions", id: "1:1", reactions: [{ trigger: { type: "ON_CLICK" } }] }], /needs actions/);
    bad([{ op: "setReactions", id: "1:1", reactions: [{ trigger: { type: "ON_CLICK" }, action: { type: "BACK" } }] }], /use "actions"/);
    bad([{ op: "setReactions", id: "1:1", reactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "$missing" }] }] }], /not defined by an earlier op/);
    bad([{ op: "createInstance", parent: "page:Home" }], /exactly one of component/);
    bad([{ op: "updateStyle", style: "S", type: "PAINT", fontSize: 12 }], /not valid on a PAINT style/);
    bad([{ op: "deleteStyle", style: "S", type: "BAD" }], /type must be/);
    expect(() => prepareApply(JSON.stringify({ ops: [{ op: "setInstanceProperties", id: "1:1", properties: { Price: "$10" } }] }))).not.toThrow();
    bad([{ op: "createVariable", collection: "C", name: "x", type: "FLOAT", values: { default: { r: 1, g: 0, b: 0 } } }], /must be a FLOAT value/);
    bad([{ op: "createVariable", collection: "C", name: "x", type: "FLOAT", values: { default: "abc" } }], /must be a number/);
    bad([{ op: "createVariable", collection: "C", name: "x", type: "BOOLEAN", values: { default: 1 } }], /must be true or false/);
    bad([{ op: "createVariable", collection: "C", name: "x", type: "STRING", values: { default: 1 } }], /must be a string/);
    bad([{ op: "setVariableValue", variable: "v", value: { foo: 1 } }], /must be a scalar/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", layoutGrids: [{ pattern: "BAD" }] }], /pattern must be ROWS/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", layoutGrids: [{ pattern: "COLUMNS", alignment: "STRETCH", gutterSize: 8, count: 2 }] }], /offset is required for STRETCH/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", layoutGrids: [{ pattern: "COLUMNS", alignment: "MIN", gutterSize: 8, count: 2, offset: 0 }] }], /sectionSize is required for MIN/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", layoutGrids: [{ pattern: "GRID" }] }], /sectionSize is required for GRID/);
  });
});
