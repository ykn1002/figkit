/**
 * A tiny in-memory stand-in for the Figma plugin API: enough of SceneNode,
 * styles, variables and instances for the extractor to run in Node.
 *
 * Instances are built the way Figma builds them: sublayers are clones of the
 * main component's layers with ids `I<instance>;<layer id in main>`, then
 * overrides are applied by that id path.
 */

import type { FigmaApi } from "../plugin/src/extract";
import { BINDABLE_TEXT_FIELDS } from "../src/shared/apply";

export type Spec = Record<string, any> & {
  type: string;
  name?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  children?: Spec[];
};

export const MIXED = Symbol("mixed");

/** Split text segments at [start, end) so a range style can be applied to whole segments. */
function splitSegments(segs: any[], start: number, end: number): any[] {
  const out: any[] = [];
  for (const s of segs) {
    if (s.end <= start || s.start >= end) {
      out.push(s);
      continue;
    }
    if (s.start < start) out.push({ ...s, end: start, characters: s.characters.slice(0, start - s.start) });
    const a = Math.max(s.start, start);
    const b = Math.min(s.end, end);
    out.push({ ...s, start: a, end: b, characters: s.characters.slice(a - s.start, b - s.start) });
    if (s.end > end) out.push({ ...s, start: end, end: s.end, characters: s.characters.slice(end - s.start) });
  }
  return out;
}

const BASE: Record<string, unknown> = {
  visible: true,
  opacity: 1,
  blendMode: "PASS_THROUGH",
  rotation: 0,
  effects: [],
  strokes: [],
  fills: [],
  layoutMode: "NONE",
  constraints: { horizontal: "MIN", vertical: "MIN" },
};

export function solid(hex: string, extra: Record<string, unknown> = {}) {
  const v = hex.replace("#", "");
  return {
    type: "SOLID",
    visible: true,
    opacity: 1,
    blendMode: "NORMAL",
    color: { r: parseInt(v.slice(0, 2), 16) / 255, g: parseInt(v.slice(2, 4), 16) / 255, b: parseInt(v.slice(4, 6), 16) / 255 },
    ...extra,
  };
}

export class FakeFile {
  readonly nodes = new Map<string, any>();
  readonly styles = new Map<string, any>();
  readonly variables = new Map<string, any>();
  readonly collections = new Map<string, any>();
  /** Image fills by hash: their original pixel size (for getImageByHash/getSizeAsync). */
  readonly images = new Map<string, { w: number; h: number; bytes?: Uint8Array }>();
  readonly remoteComponents = new Map<string, any>();
  readonly remoteStyles = new Map<string, any>();
  readonly remoteVariables = new Map<string, any>();
  readonly shaders: any[] = [];
  /** Fonts loaded through figma.loadFontAsync (family + style keys). */
  readonly loadedFonts: string[] = [];
  /** Fonts that figma.loadFontAsync rejects. */
  readonly unloadableFonts = new Set<string>();
  /** Library resources imported through import*ByKeyAsync (kind:key). */
  readonly imports: string[] = [];
  /** Calls recorded by the fake for assertions. */
  readonly scrolledTo: string[][] = [];
  readonly viewport = { scrollAndZoomIntoView: (nodes: any[]) => { this.scrolledTo.push(nodes.map((n) => n.id)); } };
  /** How many times figma.commitUndo() was called (one undo step per apply batch). */
  commits = 0;
  private currentPageNode?: any;
  private seq = 1;
  private styleSeq = 1;
  private propSeq = 1;
  private pageSeq = 1;
  private varSeq = 1;
  private modeSeq = 1;
  private imgSeq = 1;

  readonly api: FigmaApi & Record<string, any>;

  constructor() {
    const self = this;
    const vars = {
      getVariableByIdAsync: async (id: string) => this.variables.get(id) ?? [...this.remoteVariables.values()].find((v) => v.id === id) ?? null,
      getVariableCollectionByIdAsync: async (id: string) => this.collections.get(id) ?? null,
      getLocalVariableCollectionsAsync: async () => [...this.collections.values()],
      getLocalVariablesAsync: async (type?: string) => [...this.variables.values()].filter((v) => !type || v.resolvedType === type),
      createVariableCollection: (name: string) => self.createCollection(name),
      createVariable: (name: string, collection: any, resolvedType: string) => {
        const col = typeof collection === "string" ? self.collections.get(collection) : collection;
        if (!col) throw new Error(`Collection not found: ${collection}`);
        return self.createVariable(name, col, resolvedType);
      },
      createVariableAlias: (variable: any) => ({ type: "VARIABLE_ALIAS", id: variable.id }),
      createVariableAliasByIdAsync: async (id: string) => ({ type: "VARIABLE_ALIAS", id }),
      importVariableByKeyAsync: async (key: string) => {
        const v = self.remoteVariables.get(key);
        if (!v) throw new Error(`No library variable with key "${key}"`);
        self.imports.push(`variable:${key}`);
        return v;
      },
      setBoundVariableForPaint: (paint: any, field: string, variable: any) => self.boundCopy(paint, field, variable),
      setBoundVariableForEffect: (effect: any, field: string, variable: any) => self.boundCopy(effect, field, variable),
      setBoundVariableForLayoutGrid: (grid: any, field: string, variable: any) => self.boundCopy(grid, field, variable),
    };
    this.api = {
      mixed: MIXED,
      getNodeByIdAsync: async (id: string) => this.nodes.get(id) ?? null,
      getStyleByIdAsync: async (id: string) => this.styles.get(id) ?? this.remoteStyles.get(id) ?? null,
      getImageByHash: (hash: string) => {
        const img = this.images.get(hash);
        if (!img) return null;
        return {
          hash,
          getBytesAsync: async () => img.bytes ?? new Uint8Array(),
          getSizeAsync: async () => ({ width: img.w, height: img.h }),
        } as any;
      },
      loadAllPagesAsync: async () => {},
      loadFontAsync: async (font: any) => {
        const key = self.fontKey(font);
        if (self.unloadableFonts.has(key)) throw new Error(`Could not load font "${key}"`);
        self.loadedFonts.push(key);
      },
      get currentPage() {
        return self.currentPage;
      },
      root: {
        get children() {
          return [...self.nodes.values()].filter((n: any) => n.type === "PAGE");
        },
        findAllWithCriteria: ({ types }: { types: string[] }) => [...self.nodes.values()].filter((n: any) => types.includes(n.type)),
      } as any,
      variables: vars,
      viewport: this.viewport,
      createFrame: () => self.newNode("FRAME"),
      createRectangle: () => self.newNode("RECTANGLE"),
      createText: () => self.newNode("TEXT"),
      createEllipse: () => self.newNode("ELLIPSE"),
      createLine: () => self.newNode("LINE"),
      createPolygon: () => self.newNode("POLYGON"),
      createStar: () => self.newNode("STAR"),
      createComponent: () => self.newNode("COMPONENT"),
      createSection: () => self.newNode("SECTION"),
      createSlice: () => self.newNode("SLICE"),
      createVector: () => self.newNode("VECTOR"),
      createPage: () => {
        const page = self.newNode("PAGE");
        page.name = `Page ${self.pageSeq++}`;
        return page;
      },
      setCurrentPageAsync: async (page: any) => {
        self.currentPageNode = page;
      },
      createNodeFromSvg: (svg: string) => {
        const wm = /width="([0-9.]+)"/.exec(svg);
        const hm = /height="([0-9.]+)"/.exec(svg);
        const node = self.newNode("FRAME");
        node.width = wm ? Number(wm[1]) : 100;
        node.height = hm ? Number(hm[1]) : 100;
        node.svg = svg;
        return node;
      },
      createImage: (bytes: Uint8Array) => {
        const hash = `img-${self.imgSeq++}`;
        self.images.set(hash, { w: 0, h: 0, bytes });
        return { hash, getBytesAsync: async () => bytes, getSizeAsync: async () => ({ width: 0, height: 0 }) };
      },
      base64Decode: (data: string) => new Uint8Array(Buffer.from(data, "base64")),
      group: (nodes: any[], parent: any, index?: number) => {
        const group = self.newNode("GROUP");
        if (Array.isArray(parent.children)) parent.children.splice(index ?? parent.children.length, 0, group);
        group.parent = parent;
        for (const n of nodes) group.appendChild(n);
        return group;
      },
      ungroup: (node: any) => {
        const parent = node.parent;
        const kids = [...(node.children ?? [])];
        if (parent && Array.isArray(parent.children)) {
          const i = parent.children.indexOf(node);
          if (i >= 0) parent.children.splice(i, 1, ...kids);
          for (const k of kids) k.parent = parent;
        }
        node.parent = null;
        self.nodes.delete(node.id);
        return kids;
      },
      flatten: (nodes: any[], parent: any, index?: number) => {
        const vec = self.newNode("VECTOR");
        const p = parent ?? self.currentPage;
        if (Array.isArray(p.children)) p.children.splice(index ?? p.children.length, 0, vec);
        vec.parent = p;
        for (const n of nodes) {
          if (n.parent && Array.isArray(n.parent.children)) n.parent.children = n.parent.children.filter((c: any) => c !== n);
          self.nodes.delete(n.id);
        }
        return vec;
      },
      union: (nodes: any[], parent: any, index?: number) => self.booleanOp("UNION", nodes, parent, index),
      subtract: (nodes: any[], parent: any, index?: number) => self.booleanOp("SUBTRACT", nodes, parent, index),
      intersect: (nodes: any[], parent: any, index?: number) => self.booleanOp("INTERSECT", nodes, parent, index),
      exclude: (nodes: any[], parent: any, index?: number) => self.booleanOp("EXCLUDE", nodes, parent, index),
      combineAsVariants: (nodes: any[], parent: any, index?: number) => {
        const set = self.newNode("COMPONENT_SET");
        set.componentPropertyDefinitions = set.componentPropertyDefinitions ?? {};
        if (Array.isArray(parent.children)) parent.children.splice(index ?? parent.children.length, 0, set);
        set.parent = parent;
        for (const n of nodes) {
          n.variantProperties = n.variantProperties ?? {};
          set.appendChild(n);
        }
        return set;
      },
      createComponentFromNode: (node: any) => {
        node.type = "COMPONENT";
        node.componentPropertyDefinitions = node.componentPropertyDefinitions ?? {};
        self.attachComponentMethods(node);
        return node;
      },
      importComponentByKeyAsync: async (key: string) => {
        const c = self.remoteComponents.get(key);
        if (!c) throw new Error(`No library component with key "${key}"`);
        self.imports.push(`component:${key}`);
        return c;
      },
      importComponentSetByKeyAsync: async (key: string) => {
        const c = self.remoteComponents.get(key);
        if (!c) throw new Error(`No library component set with key "${key}"`);
        self.imports.push(`componentSet:${key}`);
        return c;
      },
      importStyleByKeyAsync: async (key: string) => {
        const s = self.remoteStyles.get(key);
        if (!s) throw new Error(`No library style with key "${key}"`);
        self.imports.push(`style:${key}`);
        return s;
      },
      listAvailableShaders: async () => self.shaders,
      importShaderById: async (id: string) => {
        const s = self.shaders.find((x) => x.id === id);
        if (!s) throw new Error(`Shader ${id} not found`);
        s.imported = true;
        return s;
      },
      createPaintStyle: () => self.createStyle("PAINT"),
      createTextStyle: () => self.createStyle("TEXT"),
      createEffectStyle: () => self.createStyle("EFFECT"),
      createGridStyle: () => self.createStyle("GRID"),
      getLocalPaintStylesAsync: async () => [...self.styles.values()].filter((s) => s.type === "PAINT"),
      getLocalTextStylesAsync: async () => [...self.styles.values()].filter((s) => s.type === "TEXT"),
      getLocalEffectStylesAsync: async () => [...self.styles.values()].filter((s) => s.type === "EFFECT"),
      getLocalGridStylesAsync: async () => [...self.styles.values()].filter((s) => s.type === "GRID"),
      commitUndo: () => {
        self.commits++;
      },
    };
  }

  private boundCopy(target: any, field: string, variable: any): any {
    const copy = { ...target, boundVariables: { ...(target.boundVariables ?? {}) } };
    if (variable) copy.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
    else delete copy.boundVariables[field];
    return copy;
  }

  private booleanOp(type: string, nodes: any[], parent: any, index?: number): any {
    const node = this.newNode("BOOLEAN_OPERATION");
    node.booleanOperation = type;
    if (Array.isArray(parent.children)) parent.children.splice(index ?? parent.children.length, 0, node);
    node.parent = parent;
    for (const n of nodes) node.appendChild(n);
    return node;
  }

  private createCollection(name: string): any {
    const id = this.collections.has(`VC:${name}`) ? `VC:${name}#${this.varSeq++}` : `VC:${name}`;
    const self = this;
    const col: any = {
      id,
      name,
      modes: [{ modeId: `${id}:default`, name: "Mode 1" }],
      defaultModeId: `${id}:default`,
      variableIds: [],
      remote: false,
      key: `VCKEY-${id}`,
      hiddenFromPublishing: false,
      addMode(modeName: string) {
        const modeId = `${id}:mode${self.modeSeq++}`;
        this.modes.push({ modeId, name: modeName });
        return modeId;
      },
      renameMode(modeId: string, newName: string) {
        const m = this.modes.find((x: any) => x.modeId === modeId);
        if (!m) throw new Error(`Mode ${modeId} not found`);
        m.name = newName;
      },
      removeMode(modeId: string) {
        if (this.modes.length <= 1) throw new Error("Cannot remove the only mode");
        this.modes = this.modes.filter((x: any) => x.modeId !== modeId);
      },
      remove() {
        for (const vid of [...this.variableIds]) self.variables.delete(vid);
        self.collections.delete(id);
      },
    };
    this.collections.set(id, col);
    return col;
  }

  private createVariable(name: string, col: any, resolvedType: string): any {
    const id = `V${this.varSeq++}`;
    const self = this;
    const v: any = {
      id,
      name,
      resolvedType,
      variableCollectionId: col.id,
      description: "",
      scopes: ["ALL_SCOPES"],
      codeSyntax: {},
      valuesByMode: {},
      remote: false,
      key: `VKEY-${id}`,
      hiddenFromPublishing: false,
      setValueForMode(modeId: string, value: any) {
        this.valuesByMode[modeId] = value;
      },
      setVariableCodeSyntax(platform: string, value: string) {
        this.codeSyntax = { ...this.codeSyntax, [platform]: value };
      },
      removeVariableCodeSyntax(platform: string) {
        const next = { ...this.codeSyntax };
        delete next[platform];
        this.codeSyntax = next;
      },
      remove() {
        self.variables.delete(id);
        const c = self.collections.get(col.id);
        if (c) c.variableIds = c.variableIds.filter((x: string) => x !== id);
      },
    };
    this.variables.set(id, v);
    col.variableIds.push(id);
    return v;
  }

  private createStyle(type: string, name = "Style"): any {
    const id = `S:${name}:${this.styleSeq++}`;
    const self = this;
    const style: any = {
      id,
      name,
      type,
      description: "",
      remote: false,
      key: `SKEY-${id}`,
      remove() {
        self.styles.delete(id);
      },
    };
    if (type === "PAINT") style.paints = [];
    if (type === "TEXT") {
      Object.assign(style, {
        fontName: { family: "Inter", style: "Regular" },
        fontSize: 12,
        lineHeight: { unit: "AUTO" },
        letterSpacing: { unit: "PIXELS", value: 0 },
        textCase: "ORIGINAL",
        textDecoration: "NONE",
        paragraphSpacing: 0,
        paragraphIndent: 0,
        leadingTrim: "NONE",
        listSpacing: 0,
        hangingPunctuation: false,
        hangingList: false,
        textWrapStyle: "AUTO",
        boundVariables: {},
        setBoundVariable(field: string, variable: any) {
          style._boundCalls = style._boundCalls ?? [];
          style._boundCalls.push({ field, variable: variable?.id ?? null });
          if (variable) style.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
          else delete style.boundVariables[field];
        },
      });
    }
    if (type === "EFFECT") style.effects = [];
    if (type === "GRID") style.layoutGrids = [];
    this.styles.set(id, style);
    return style;
  }

  /** Register a library style for importStyleByKeyAsync. */
  remoteStyle(key: string, type: string, name = key): any {
    const style = this.createStyle(type, name);
    style.key = key;
    this.styles.delete(style.id);
    this.remoteStyles.set(key, style);
    return style;
  }

  /** Register a library component (or component set) for importComponentByKeyAsync. */
  remoteComponent(key: string, name = key, type = "COMPONENT"): any {
    const comp = this.newNode(type);
    comp.name = name;
    comp.key = key;
    if (type === "COMPONENT") comp.componentPropertyDefinitions = comp.componentPropertyDefinitions ?? {};
    this.remoteComponents.set(key, comp);
    return comp;
  }

  /** Register a library variable for importVariableByKeyAsync. */
  remoteVariable(key: string, name = key, type = "COLOR"): any {
    const col = this.createCollection(`Remote ${name}`);
    const v = this.createVariable(name, col, type);
    v.key = key;
    v.remote = true;
    this.variables.delete(v.id);
    col.variableIds = [];
    this.collections.delete(col.id);
    this.remoteVariables.set(key, v);
    return v;
  }

  get currentPage(): any {
    if (!this.currentPageNode) {
      this.currentPageNode = this.node({ type: "PAGE", name: "Home", id: "0:1" } as any);
      this.currentPageNode.selection = [];
    }
    return this.currentPageNode;
  }

  /** A new unparented node, as figma.createFrame() etc. return it. */
  newNode(type: string): any {
    const sizes: Record<string, [number, number]> = { LINE: [100, 0], TEXT: [0, 0] };
    const [w, h] = sizes[type] ?? [100, 100];
    return this.node({ type, name: type.charAt(0) + type.slice(1).toLowerCase(), w, h } as any);
  }

  image(hash: string, w: number, h: number): void {
    this.images.set(hash, { w, h });
  }

  style(name: string, type = "PAINT", description?: string): string {
    const id = `S:${name}`;
    const style = this.createStyle(type, name);
    this.styles.delete(style.id);
    style.id = id;
    style.key = `SKEY-${id}`;
    if (description) style.description = description;
    this.styles.set(id, style);
    return id;
  }

  variable(name: string, collection = "Tokens", web?: string, type = "COLOR"): string {
    const cid = `VC:${collection}`;
    if (!this.collections.has(cid)) {
      const col = this.createCollection(collection);
      col.id = cid;
      col.defaultModeId = `${cid}:default`;
      col.modes = [{ modeId: `${cid}:default`, name: "Default" }];
      this.collections.delete(col.id);
      col.id = cid;
      col.key = `VCKEY-${cid}`;
      this.collections.set(cid, col);
    }
    const id = `V:${name}`;
    const v = this.createVariable(name, this.collections.get(cid), type);
    this.variables.delete(v.id);
    v.id = id;
    v.key = `VKEY-${id}`;
    if (web) v.codeSyntax = { WEB: web };
    this.variables.set(id, v);
    const col = this.collections.get(cid);
    col.variableIds = [...col.variableIds.filter((x: string) => x !== v.id), id];
    return id;
  }

  /** Give a variable collection named modes (mode ids are test-defined, e.g. "light"/"dark"). */
  setCollectionModes(collection: string, modes: { id: string; name: string }[], defaultId?: string): void {
    const cid = `VC:${collection}`;
    const existing = this.collections.get(cid) ?? this.createCollection(collection);
    existing.modes = modes.map((m) => ({ modeId: m.id, name: m.name }));
    existing.defaultModeId = defaultId ?? modes[0]!.id;
    this.collections.set(cid, existing);
  }

  /** A variable's value in one mode. */
  setVariableValue(variableId: string, modeId: string, value: any): void {
    const v = this.variables.get(variableId);
    if (v) (v.valuesByMode ??= {})[modeId] = value;
  }

  attachComponentMethods(comp: any): void {
    const self = this;
    if (comp._componentMethods) return;
    comp._componentMethods = true;
    comp.createInstance = () => self.instance(comp, null, {});
    comp.addComponentProperty = (name: string, type: string, defaultValue: any, options?: any) => {
      const defs = comp.componentPropertyDefinitions && typeof comp.componentPropertyDefinitions === "object" ? comp.componentPropertyDefinitions : (comp.componentPropertyDefinitions = {});
      const full = type === "VARIANT" ? name : `${name}#${self.propSeq++}`;
      defs[full] = {
        type,
        defaultValue,
        ...(options?.preferredValues ? { preferredValues: options.preferredValues } : {}),
        ...(options?.description !== undefined ? { description: options.description } : {}),
        ...(options?.slotSettings ? { slotSettings: options.slotSettings } : {}),
      };
      return full;
    };
    comp.editComponentProperty = (prop: string, changes: any) => {
      const defs = comp.componentPropertyDefinitions;
      if (!defs) throw new Error("No component property definitions");
      let key = prop;
      if (!Object.prototype.hasOwnProperty.call(defs, key)) {
        const m = Object.keys(defs).filter((k) => k.split("#")[0] === prop);
        if (m.length === 1) key = m[0]!;
      }
      if (!Object.prototype.hasOwnProperty.call(defs, key)) throw new Error(`Component property "${prop}" not found`);
      const def = { ...defs[key] };
      let newKey = key;
      for (const [k, v] of Object.entries(changes ?? {})) {
        if (k === "name") {
          const suffix = key.includes("#") ? `#${key.split("#").slice(1).join("#")}` : "";
          newKey = `${String(v)}${suffix}`;
          delete defs[key];
          continue;
        }
        def[k] = v;
      }
      defs[newKey] = def;
      return newKey;
    };
    comp.deleteComponentProperty = (prop: string) => {
      const defs = comp.componentPropertyDefinitions;
      if (!defs) throw new Error("No component property definitions");
      let key = prop;
      if (!Object.prototype.hasOwnProperty.call(defs, key)) {
        const m = Object.keys(defs).filter((k) => k.split("#")[0] === prop);
        if (m.length === 1) key = m[0]!;
      }
      if (!Object.prototype.hasOwnProperty.call(defs, key)) throw new Error(`Component property "${prop}" not found`);
      delete defs[key];
    };
  }

  attachInstanceMethods(inst: any, main: any): void {
    inst._main = main;
    inst.getMainComponentAsync = async () => inst._main;
    inst.setProperties = (props: any) => {
      inst._propertiesSet = [...(inst._propertiesSet ?? []), props];
      inst.componentProperties = { ...(inst.componentProperties ?? {}), ...props };
    };
    inst.swapComponent = (comp: any) => {
      inst._main = comp;
      inst._swappedTo = comp.id;
    };
    inst.resetOverrides = () => {
      inst._overridesReset = (inst._overridesReset ?? 0) + 1;
    };
    inst.detachInstance = () => {
      inst.type = "FRAME";
      delete inst.getMainComponentAsync;
      return inst;
    };
  }

  cloneNode(src: any): any {
    const copy = this.newNode(src.type);
    for (const k of Object.keys(src)) {
      if (["id", "parent", "children", "absoluteBoundingBox", "characters", "getStyledTextSegments", "_segments"].includes(k)) continue;
      const v = src[k];
      if (typeof v === "function") continue;
      try {
        copy[k] = v === undefined ? undefined : JSON.parse(JSON.stringify(v));
      } catch {
        copy[k] = v;
      }
    }
    copy.name = src.name;
    copy.width = src.width;
    copy.height = src.height;
    copy.x = src.x ?? 0;
    copy.y = src.y ?? 0;
    copy.absoluteBoundingBox = { ...(src.absoluteBoundingBox ?? { x: 0, y: 0, width: src.width, height: src.height }) };
    if (src.type === "TEXT") {
      copy.characters = src.characters;
      copy.fontName = src.fontName;
      copy.fontSize = src.fontSize;
    }
    if (src.children) {
      copy.children = src.children.map((c: any) => {
        const cc = this.cloneNode(c);
        cc.parent = copy;
        return cc;
      });
    }
    return copy;
  }

  private isDescendant(n: any, ancestor: any): boolean {
    let p = n.parent;
    while (p) {
      if (p === ancestor) return true;
      p = p.parent;
    }
    return false;
  }

  private fontKey(f: any): string {
    return `${f?.family ?? ""} ${f?.style ?? ""}`.trim();
  }

  /** Figma refuses text style/binding writes when the node's (or style's) font is not loaded. */
  private requireTextFonts(node: any, styleId?: string): void {
    const fonts: any[] = [];
    try {
      if (node.fontName && node.fontName !== MIXED) fonts.push(node.fontName);
    } catch {
      /* mixed */
    }
    try {
      for (const s of node.getStyledTextSegments?.(["fontName"]) ?? []) if (s.fontName) fonts.push(s.fontName);
    } catch {
      /* no segments */
    }
    if (styleId) {
      const style = this.styles.get(styleId) ?? this.remoteStyles.get(styleId);
      if (style?.type === "TEXT" && style.fontName) fonts.push(style.fontName);
    }
    for (const f of fonts) {
      const key = this.fontKey(f);
      if (!this.loadedFonts.includes(key)) throw new Error(`Cannot write to node with unloaded font "${key}"`);
    }
  }

  /** Create a node (and its subtree) from a spec. Absolute positions accumulate from parents. */
  node(spec: Spec, parent?: any, idOverride?: string): any {
    const id = idOverride ?? spec.id ?? `${this.seq++}:1`;
    const { children, x = 0, y = 0, w = 0, h = 0, text, segments, ...rest } = spec;
    const px = parent?.absoluteBoundingBox?.x ?? 0;
    const py = parent?.absoluteBoundingBox?.y ?? 0;
    const node: any = {
      ...BASE,
      ...rest,
      id,
      name: spec.name ?? spec.type.charAt(0) + spec.type.slice(1).toLowerCase(),
      width: w,
      height: h,
      absoluteBoundingBox: { x: px + x, y: py + y, width: w, height: h },
      parent: parent ?? null,
    };
    if (spec.type === "TEXT") {
      const initial = text ?? "";
      const segs: any[] = segments ?? [{}];
      let start = 0;
      let segList: any[] = segs.map((s, i) => {
        const chars = s.characters ?? (i === segs.length - 1 ? initial.slice(start) : "");
        const seg = {
          characters: chars,
          start,
          end: start + chars.length,
          fontName: { family: "Inter", style: "Regular" },
          fontWeight: 400,
          fontSize: 14,
          lineHeight: { unit: "PIXELS", value: 20 },
          letterSpacing: { unit: "PIXELS", value: 0 },
          fills: node.fills,
          textDecoration: "NONE",
          textCase: "ORIGINAL",
          textStyleId: "",
          fillStyleId: "",
          hyperlink: null,
          listOptions: { type: "NONE" },
          indentation: 0,
          paragraphSpacing: 0,
          paragraphIndent: 0,
          openTypeFeatures: {},
          boundVariables: {},
          ...spec.font,
          ...s,
        };
        start += chars.length;
        return seg;
      });
      let currentText = initial;
      Object.defineProperty(node, "characters", {
        enumerable: true,
        configurable: true,
        get: () => currentText,
        set: (value: string) => {
          currentText = String(value);
          const base = segList[0] ?? {
            fontName: { family: "Inter", style: "Regular" },
            fontWeight: 400,
            fontSize: 14,
            lineHeight: { unit: "PIXELS", value: 20 },
            letterSpacing: { unit: "PIXELS", value: 0 },
            fills: node.fills,
            textDecoration: "NONE",
            textCase: "ORIGINAL",
            textStyleId: "",
            fillStyleId: "",
            hyperlink: null,
            listOptions: { type: "NONE" },
            indentation: 0,
            paragraphSpacing: 0,
            paragraphIndent: 0,
            openTypeFeatures: {},
            boundVariables: {},
            textWrapStyle: "AUTO",
          };
          segList = [{ ...base, characters: currentText, start: 0, end: currentText.length }];
        },
      });
      node.getStyledTextSegments = () => segList;
      node.fontName = segList[0]!.fontName;
      node.fontSize = segList[0]!.fontSize;
      node.lineHeight = segList[0]!.lineHeight;
      node.letterSpacing = segList[0]!.letterSpacing;
      const setRange = (field: string, s: number, e: number, v: any) => {
        (node._rangeCalls ??= []).push({ field, start: s, end: e, value: v });
        segList = splitSegments(segList, s, e).map((seg: any) => (seg.start >= s && seg.end <= e ? { ...seg, [field]: v } : seg));
      };
      node.setRangeFontName = (s: number, e: number, v: any) => setRange("fontName", s, e, v);
      node.setRangeFontSize = (s: number, e: number, v: any) => setRange("fontSize", s, e, v);
      node.setRangeFills = (s: number, e: number, v: any) => setRange("fills", s, e, v);
      node.setRangeLineHeight = (s: number, e: number, v: any) => setRange("lineHeight", s, e, v);
      node.setRangeLetterSpacing = (s: number, e: number, v: any) => setRange("letterSpacing", s, e, v);
      node.setRangeTextCase = (s: number, e: number, v: any) => setRange("textCase", s, e, v);
      node.setRangeTextDecoration = (s: number, e: number, v: any) => setRange("textDecoration", s, e, v);
      node.setRangeTextDecorationStyle = (s: number, e: number, v: any) => setRange("textDecorationStyle", s, e, v);
      node.setRangeTextDecorationOffset = (s: number, e: number, v: any) => setRange("textDecorationOffset", s, e, v);
      node.setRangeTextDecorationThickness = (s: number, e: number, v: any) => setRange("textDecorationThickness", s, e, v);
      node.setRangeTextDecorationColor = (s: number, e: number, v: any) => setRange("textDecorationColor", s, e, v);
      node.setRangeTextDecorationSkipInk = (s: number, e: number, v: any) => setRange("textDecorationSkipInk", s, e, v);
      node.setRangeHyperlink = (s: number, e: number, v: any) => setRange("hyperlink", s, e, v);
      node.setRangeTextStyleIdAsync = async (s: number, e: number, v: any) => {
        this.requireTextFonts(node, v);
        setRange("textStyleId", s, e, v);
      };
      node.setRangeFillStyleIdAsync = async (s: number, e: number, v: any) => setRange("fillStyleId", s, e, v);
      node.setRangeListOptions = (s: number, e: number, v: any) => setRange("listOptions", s, e, v);
      node.setRangeListSpacing = (s: number, e: number, v: any) => setRange("listSpacing", s, e, v);
      node.setRangeIndentation = (s: number, e: number, v: any) => setRange("indentation", s, e, v);
      node.setRangeParagraphSpacing = (s: number, e: number, v: any) => setRange("paragraphSpacing", s, e, v);
      node.setRangeParagraphIndent = (s: number, e: number, v: any) => setRange("paragraphIndent", s, e, v);
      node.setRangeTextWrapStyle = (s: number, e: number, v: any) => setRange("textWrapStyle", s, e, v);
      node.setRangeBoundVariable = (s: number, e: number, field: string, variable: any) => {
        this.requireTextFonts(node);
        (node._rangeBoundCalls ??= []).push({ start: s, end: e, field, variable: variable?.id ?? null });
      };
      node.setTextStyleIdAsync = async (styleId: string) => {
        this.requireTextFonts(node, styleId);
        node.textStyleId = styleId;
      };
      node.setFillStyleIdAsync = async (styleId: string) => {
        node.fillStyleId = styleId;
      };
      node.textAutoResize ??= "WIDTH_AND_HEIGHT";
      node.textAlignHorizontal ??= "LEFT";
      node.textAlignVertical ??= "TOP";
    }
    if (spec.type === "FRAME" || spec.type === "COMPONENT" || spec.type === "INSTANCE") node.clipsContent ??= false;
    if (spec.type === "PAGE") {
      node.loadAsync = async () => {};
      node.selection ??= [];
    }
    node.remove = () => {
      const p = node.parent;
      if (p && Array.isArray(p.children)) p.children = p.children.filter((c: any) => c !== node);
      const drop = (n: any) => {
        this.nodes.delete(n.id);
        for (const c of n.children ?? []) drop(c);
      };
      drop(node);
      node.parent = null;
    };
    node.appendChild = (child: any) => {
      const old = child.parent;
      if (old && Array.isArray(old.children)) old.children = old.children.filter((c: any) => c !== child);
      if (!Array.isArray(node.children)) node.children = [];
      node.children.push(child);
      child.parent = node;
    };
    node.insertChild = (index: number, child: any) => {
      const old = child.parent;
      if (old && Array.isArray(old.children)) old.children = old.children.filter((c: any) => c !== child);
      if (!Array.isArray(node.children)) node.children = [];
      node.children.splice(index, 0, child);
      child.parent = node;
    };
    node.resize = (w: number, h: number) => {
      node.width = w;
      node.height = h;
      node.absoluteBoundingBox = { ...(node.absoluteBoundingBox ?? { x: 0, y: 0 }), width: w, height: h };
    };
    node.resizeWithoutConstraints = node.resize;
    node.clone = () => {
      const copy = this.cloneNode(node);
      const page = this.currentPage;
      if (Array.isArray(page.children)) page.children.push(copy);
      copy.parent = page;
      return copy;
    };
    node.outlineStroke = () => {
      if (!Array.isArray(node.strokes) || !node.strokes.length) return null;
      const v = this.newNode("VECTOR");
      v.parent = node.parent;
      return v;
    };
    node.setPluginData = (key: string, value: string) => {
      (node._pluginData ??= {})[key] = value;
    };
    node.getPluginData = (key: string) => (node._pluginData ?? {})[key] ?? "";
    node.setSharedPluginData = (ns: string, key: string, value: string) => {
      ((node._sharedPluginData ??= {})[ns] ??= {})[key] = value;
    };
    node.getSharedPluginData = (ns: string, key: string) => (node._sharedPluginData ?? {})[ns]?.[key] ?? "";
    node.setBoundVariable = (field: string, variable: any) => {
      if (node.type === "TEXT" && (field === "characters" || (BINDABLE_TEXT_FIELDS as readonly string[]).includes(field))) this.requireTextFonts(node);
      node._boundCalls = node._boundCalls ?? [];
      node._boundCalls.push({ field, variable: variable?.id ?? null });
      node.boundVariables = { ...(node.boundVariables ?? {}) };
      if (variable) node.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
      else delete node.boundVariables[field];
    };
    node.setExplicitVariableModeForCollection = (collection: any, modeId: string) => {
      (node._explicitModes ??= {})[collection.id] = modeId;
    };
    node.clearExplicitVariableModeForCollection = (collection: any) => {
      if (node._explicitModes) delete node._explicitModes[collection.id];
    };
    node.setReactionsAsync = async (reactions: any[]) => {
      node.reactions = reactions;
      node._reactionsCalls = (node._reactionsCalls ?? 0) + 1;
    };
    node.setVectorNetworkAsync = async (network: any) => {
      node.vectorNetwork = network;
    };
    if (spec.type !== "PAGE" && spec.type !== "DOCUMENT") {
      node.setFillStyleIdAsync = async (styleId: string) => {
        node.fillStyleId = styleId;
      };
      node.setStrokeStyleIdAsync = async (styleId: string) => {
        node.strokeStyleId = styleId;
      };
      node.setEffectStyleIdAsync = async (styleId: string) => {
        node.effectStyleId = styleId;
      };
      node.setGridStyleIdAsync = async (styleId: string) => {
        node.gridStyleId = styleId;
      };
    }
    if (spec.type === "COMPONENT" || spec.type === "COMPONENT_SET") {
      if (!("componentPropertyDefinitions" in rest)) node.componentPropertyDefinitions = {};
      this.attachComponentMethods(node);
    }
    if (spec.type === "PAGE") {
      node.findAllWithCriteria = ({ types }: { types: string[] }) => [...this.nodes.values()].filter((n: any) => types.includes(n.type) && (n === node || this.isDescendant(n, node)));
    }
    this.nodes.set(id, node);
    node.children = (children ?? []).map((c: Spec) => this.node(c, node));
    if (!children && !["FRAME", "GROUP", "COMPONENT", "INSTANCE", "COMPONENT_SET", "SECTION", "BOOLEAN_OPERATION", "PAGE"].includes(spec.type)) {
      delete node.children;
    }
    return node;
  }

  component(spec: Omit<Spec, "type"> & { type?: string }, parent?: any, variant?: Record<string, string>): any {
    const main = this.node({ ...spec, type: "COMPONENT" }, parent);
    main.key = `key-${main.id}`;
    main.description = spec.description ?? "";
    parent?.children?.push(main);
    if (parent?.type === "COMPONENT_SET") {
      main.variantProperties = variant ?? {};
      delete main.componentPropertyDefinitions;
      Object.defineProperty(main, "componentPropertyDefinitions", {
        enumerable: false,
        get() {
          throw new Error("Can only get component property definitions of a component set or non-variant component");
        },
      });
    } else main.componentPropertyDefinitions = spec.props ?? {};
    return main;
  }

  componentSet(name: string, props: Record<string, any>): any {
    const set = this.node({ type: "COMPONENT_SET", name, w: 0, h: 0 });
    set.componentPropertyDefinitions = props;
    return set;
  }

  /**
   * Instantiate `main` under `parent` at (x, y). `overrides` maps a layer id
   * in the main component to properties to replace on the clone.
   */
  instance(main: any, parent: any, at: Partial<Spec> = {}, overrides: Record<string, Record<string, any>> = {}, props: Record<string, any> = {}): any {
    const id = at.id ?? `${this.seq++}:1`;
    const inst = this.cloneInto(main, parent, id, id, overrides, at);
    inst.type = "INSTANCE";
    inst.name = at.name ?? main.name;
    this.attachInstanceMethods(inst, main);
    inst.componentProperties = props;
    delete inst.componentPropertyDefinitions;
    delete inst.key;
    parent?.children?.push(inst);
    return inst;
  }

  private cloneInto(src: any, parent: any, id: string, instId: string, overrides: Record<string, Record<string, any>>, at: Partial<Spec>): any {
    const px = parent?.absoluteBoundingBox?.x ?? 0;
    const py = parent?.absoluteBoundingBox?.y ?? 0;
    const srcParentBB = src.parent?.absoluteBoundingBox ?? { x: 0, y: 0 };
    const isRoot = id === instId;
    const relX = isRoot ? at.x ?? 0 : src.absoluteBoundingBox.x - srcParentBB.x;
    const relY = isRoot ? at.y ?? 0 : src.absoluteBoundingBox.y - srcParentBB.y;
    const key = isRoot ? "" : id.slice(`I${instId};`.length);
    const ov = overrides[key] ?? {};
    const copy: any = { ...src, ...ov, id, parent: parent ?? null };
    copy.width = ov.w ?? (isRoot ? at.w ?? src.width : src.width);
    copy.height = ov.h ?? (isRoot ? at.h ?? src.height : src.height);
    copy.absoluteBoundingBox = { x: px + relX, y: py + relY, width: copy.width, height: copy.height };
    if (isRoot) Object.assign(copy, Object.fromEntries(Object.entries(at).filter(([k]) => !["x", "y", "w", "h", "id", "name"].includes(k))));
    if (src.type === "TEXT") {
      const text = ov.text ?? src.characters;
      copy.characters = text;
      const segs = src.getStyledTextSegments().map((s: any) => ({ ...s, ...(ov.font ?? {}) }));
      if (ov.text !== undefined) {
        segs.splice(1);
        segs[0] = { ...segs[0], characters: text, start: 0, end: text.length };
      }
      if (ov.fills) for (const s of segs) s.fills = ov.fills;
      copy.getStyledTextSegments = () => segs;
    }
    this.nodes.set(id, copy);
    copy.appendChild = (child: any) => {
      const old = child.parent;
      if (old && Array.isArray(old.children)) old.children = old.children.filter((c: any) => c !== child);
      if (!Array.isArray(copy.children)) copy.children = [];
      copy.children.push(child);
      child.parent = copy;
    };
    copy.insertChild = (index: number, child: any) => {
      const old = child.parent;
      if (old && Array.isArray(old.children)) old.children = old.children.filter((c: any) => c !== child);
      if (!Array.isArray(copy.children)) copy.children = [];
      copy.children.splice(index, 0, child);
      child.parent = copy;
    };
    copy.remove = () => {
      const p = copy.parent;
      if (p && Array.isArray(p.children)) p.children = p.children.filter((c: any) => c !== copy);
      this.nodes.delete(copy.id);
      copy.parent = null;
    };
    if (src.children) {
      // A layer's id in the main already encodes its full path (`I<nested>;<id>`).
      const keyOf = (c: any) => String(c.id).replace(/^I/, "");
      copy.children = src.children
        .filter((c: any) => (overrides[keyOf(c)]?.visible ?? c.visible) !== false) // skipInvisibleInstanceChildren
        .map((c: any) => this.cloneInto(c, copy, `I${instId};${keyOf(c)}`, instId, overrides, {}));
    }
    if (src.type === "INSTANCE" && !isRoot) copy.getMainComponentAsync = src.getMainComponentAsync;
    return copy;
  }
}
