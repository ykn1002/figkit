import { describe, expect, it } from "vitest";
import { snapshot } from "../plugin/src/extract";
import { diffSnapshots } from "../src/model/diff";
import { renderSnapshot } from "../src/model/render";
import { formatDiff } from "../src/tools/format";
import { FakeFile, solid } from "./fake-figma";

async function scene() {
  const f = new FakeFile();
  const frame = f.node({
    type: "FRAME",
    name: "Card",
    w: 200,
    h: 100,
    layoutMode: "VERTICAL",
    fills: [solid("#ffffff")],
    children: [
      { type: "TEXT", name: "Title", text: "Hello", w: 80, h: 20, fills: [solid("#101828")] },
      { type: "RECTANGLE", name: "Dot", w: 8, h: 8, fills: [solid("#ff0000")] },
      { type: "TEXT", name: "Old", text: "Old", w: 40, h: 16, fills: [solid("#666666")] },
    ],
  });
  const snap = (root: any) => snapshot(f.api, [root], { ids: [root.id] }, { fileName: "Shop", pageName: "Home" });
  return { f, frame, snap };
}

describe("design diff", () => {
  it("reports changed, added and removed layers by node id", async () => {
    const { f, frame, snap } = await scene();
    const base = await snap(frame);
    const [title, dot, old] = frame.children;
    title.characters = "Hello world";
    title.width = 120;
    dot.fills = [solid("#00ff00")];
    frame.children = [title, dot];
    frame.height = 120;
    const note = f.node({ type: "TEXT", name: "Note", text: "New", w: 40, h: 16, fills: [solid("#000000")] }, frame);
    frame.children.push(note);
    const next = await snap(frame);

    const d = diffSnapshots(base, next);
    expect(d.layers).toEqual({ old: 4, new: 4 });
    const frameChange = d.changed.find((c) => c.id === frame.id)!;
    expect(frameChange.changes).toEqual([{ key: "size", from: "200×100", to: "200×120" }]);
    const titleChange = d.changed.find((c) => c.id === title.id)!;
    expect(titleChange.changes).toEqual([
      { key: "size", from: "80×20", to: "120×20" },
      { key: "text", from: '"Hello"', to: '"Hello world"' },
    ]);
    const dotChange = d.changed.find((c) => c.id === dot.id)!;
    expect(dotChange.changes).toEqual([{ key: "bg", from: "#ff0000", to: "#00ff00" }]);
    expect(d.added).toEqual([{ id: note.id, kind: "text", name: "Note", w: 40, h: 16, text: "New" }]);
    expect(d.removed).toEqual([{ id: old.id, kind: "text", name: "Old", w: 40, h: 16, text: "Old" }]);

    const text = formatDiff({ ...d, title: "Shop › Home #13:1", baseline: { file: "/tmp/base.json", savedAt: "2026-12-30T00:00:00.000Z" } });
    expect(text).toContain("changed 3, added 1, removed 1 (4 → 4 layers; baseline saved 2026-12-30T00:00:00.000Z)");
    expect(text).toContain('~ #' + frame.id + " frame");
    expect(text).toContain("    size: 200×100 → 200×120");
    expect(text).toContain('~ #' + title.id + ' text "Title"');
    expect(text).toContain('    text: "Hello" → "Hello world"');
    expect(text).toContain(`+ #${note.id} text "Note" 40×16 "New"`);
    expect(text).toContain(`- #${old.id} text "Old" 40×16 "Old"`);
  });

  it("reports no changes for identical snapshots", async () => {
    const { frame, snap } = await scene();
    const base = await snap(frame);
    const next = await snap(frame);
    const d = diffSnapshots(base, next);
    expect(d).toEqual({ changed: [], added: [], removed: [], tokens: [], components: [], warnings: [], layers: { old: 4, new: 4 } });
    const text = formatDiff({ ...d, title: "Shop › Home #13:1", baseline: { file: "/tmp/base.json", savedAt: "now" } });
    expect(text).toContain("no changes (4 layers compared; baseline saved now)");
  });

  it("reports a bound token whose value changed, with the layers that use it", async () => {
    const f = new FakeFile();
    const bg = f.variable("color/bg", "Theme");
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 100,
      h: 40,
      fills: [solid("#ffffff", { boundVariables: { color: { type: "VARIABLE_ALIAS", id: bg } } })],
    });
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    frame.fills = [solid("#000000", { boundVariables: { color: { type: "VARIABLE_ALIAS", id: bg } } })];
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.changed).toEqual([]);
    expect(d.tokens).toEqual([{ ref: "$color/bg", field: "value", from: "#ffffff", to: "#000000", layers: [frame.id] }]);
    const text = formatDiff({ ...d, title: "Shop › Home #" + frame.id, baseline: { file: "/tmp/b.json", savedAt: "now" } });
    expect(text).toContain("tokens 1");
    expect(text).toContain("## tokens");
    expect(text).toContain(`$color/bg: #ffffff → #000000 — layers: #${frame.id}`);
  });

  it("reports token code syntax changes, but not description-only changes", async () => {
    const f = new FakeFile();
    const bg = f.variable("color/bg", "Theme", "var(--old)");
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 100,
      h: 40,
      fills: [solid("#ffffff", { boundVariables: { color: { type: "VARIABLE_ALIAS", id: bg } } })],
    });
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    const v = f.variables.get(bg)!;
    v.description = "Card background";
    expect(diffSnapshots(base, await snap()).tokens).toEqual([]);
    v.codeSyntax = { WEB: "var(--new)" };
    const d = diffSnapshots(base, await snap());
    expect(d.tokens).toEqual([{ ref: "$color/bg", field: "web", from: "var(--old)", to: "var(--new)", layers: [frame.id] }]);
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain("$color/bg web: var(--old) → var(--new)");
  });

  it("compares resolved typography and effects, not encounter-order token ids", async () => {
    const f = new FakeFile();
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 200,
      h: 80,
      layoutMode: "VERTICAL",
      children: [
        { type: "TEXT", name: "Title", text: "Hi", w: 60, h: 20, fills: [solid("#000000")], font: { fontSize: 14 } },
        {
          type: "FRAME",
          name: "Box",
          w: 20,
          h: 20,
          fills: [solid("#ffffff")],
          effects: [{ type: "DROP_SHADOW", visible: true, color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 2 }, radius: 4, spread: 0, blendMode: "NORMAL" }],
        },
      ],
    });
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    const title = frame.children[0];
    title.getStyledTextSegments()[0].fontSize = 18;
    frame.children[1].effects[0].radius = 8;
    const next = await snap();
    const d = diffSnapshots(base, next);
    const font = d.changed.find((c) => c.id === title.id)!.changes.find((ch) => ch.key === "font")!;
    expect(font.from).toBe("Inter 400 14/20");
    expect(font.to).toBe("Inter 400 18/20");
    const shadow = d.changed.find((c) => c.id === frame.children[1].id)!.changes.find((ch) => ch.key === "shadow")!;
    expect(shadow.from).toContain("4px");
    expect(shadow.to).toContain("8px");
  });

  it("detects vector drawing changes inside a collapsed graphic", async () => {
    const f = new FakeFile();
    const icon = f.node({
      type: "FRAME",
      name: "Icon",
      w: 16,
      h: 16,
      children: [{ type: "VECTOR", name: "Path", w: 16, h: 16, fills: [solid("#000000")], vectorPaths: [{ windingRule: "NONZERO", data: "M0 0h16v16z" }] }],
    });
    const snap = () => snapshot(f.api, [icon], { ids: [icon.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    expect(base.roots[0]!.graphic?.geometry).toBeTruthy();
    icon.children[0].vectorPaths = [{ windingRule: "NONZERO", data: "M0 0h8v8z" }];
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.changed).toEqual([{ id: icon.id, kind: "svg", name: "Icon", changes: [{ key: "glyph" }] }]);
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain("glyph: changed");
    // A baseline saved before the hash existed: no spurious glyph change.
    delete base.roots[0]!.graphic!.geometry;
    expect(diffSnapshots(base, next).changed).toEqual([]);
  });

  it("ignores root rotation/opacity changes for the glyph hash, but reports gradient changes", async () => {
    const f = new FakeFile();
    const gradient = (a: number, b: number) => ({
      type: "GRADIENT_LINEAR",
      visible: true,
      opacity: 1,
      blendMode: "NORMAL",
      gradientTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      gradientStops: [
        { position: 0, color: { r: a, g: 0, b: 0, a: 1 } },
        { position: 1, color: { r: 0, g: 0, b: b, a: 1 } },
      ],
    });
    const icon = f.node({
      type: "FRAME",
      name: "Icon",
      w: 16,
      h: 16,
      children: [{ type: "VECTOR", name: "Path", w: 16, h: 16, fills: [gradient(1, 0)], vectorPaths: [{ windingRule: "NONZERO", data: "M0 0h16v16z" }] }],
    });
    const snap = () => snapshot(f.api, [icon], { ids: [icon.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    icon.rotation = 15;
    icon.opacity = 0.5;
    const moved = await snap();
    const dMoved = diffSnapshots(base, moved);
    const movedKeys = dMoved.changed.flatMap((c) => c.changes.map((ch) => ch.key));
    expect(movedKeys).toContain("opacity");
    expect(movedKeys).not.toContain("glyph");
    icon.children[0].fills = [gradient(0.5, 0.5)];
    const recolored = await snap();
    const dColor = diffSnapshots(moved, recolored);
    expect(dColor.changed).toHaveLength(1);
    expect(dColor.changed[0]!.changes).toEqual([
      { key: "color", from: "linear-gradient(90deg, #ff0000 0%, #000000 100%)", to: "linear-gradient(90deg, #800000 0%, #000080 100%)" },
      { key: "glyph" },
    ]);
  });

  it("reports sibling order changes", async () => {
    const f = new FakeFile();
    const frame = f.node({
      type: "FRAME",
      name: "Row",
      w: 100,
      h: 20,
      layoutMode: "HORIZONTAL",
      children: [
        { type: "TEXT", name: "A", text: "A", w: 10, h: 10, fills: [solid("#000000")] },
        { type: "TEXT", name: "B", text: "B", w: 10, h: 10, fills: [solid("#000000")] },
      ],
    });
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    const a = frame.children[0];
    const b = frame.children[1];
    frame.children = [b, a];
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.changed.find((c) => c.id === a.id)!.changes).toContainEqual({ key: "order", from: "first", to: `after #${b.id}` });
    expect(d.changed.find((c) => c.id === b.id)!.changes).toContainEqual({ key: "order", from: `after #${a.id}`, to: "first" });
  });

  it("reports component prop and description changes", async () => {
    const f = new FakeFile();
    const set = f.componentSet("Button", {
      "Variant": { type: "VARIANT", defaultValue: "Primary", variantOptions: ["Primary", "Secondary"] },
      "Label#1:0": { type: "TEXT", defaultValue: "Button" },
    });
    const primary = f.component(
      { name: "Variant=Primary", w: 80, h: 32, children: [{ type: "TEXT", name: "Label", text: "Button", w: 30, h: 16, fills: [solid("#000000")] }] },
      set,
      { Variant: "Primary" },
    );
    const frame = f.node({ type: "FRAME", name: "Screen", w: 200, h: 100, children: [] });
    f.instance(primary, frame);
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    set.componentPropertyDefinitions = {
      "Variant": { type: "VARIANT", defaultValue: "Primary", variantOptions: ["Primary", "Secondary", "Ghost"] },
      "Label#1:0": { type: "TEXT", defaultValue: "Submit" },
      "Disabled#2:0": { type: "BOOLEAN", defaultValue: false },
    };
    set.description = "Primary action";
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.components).toHaveLength(1);
    expect(d.components[0]!.id).toBe(set.id);
    expect(d.components[0]!.name).toBe("Button");
    expect(d.components[0]!.changes).toEqual(
      expect.arrayContaining([
        { key: "prop Label", from: 'text="Button"', to: 'text="Submit"' },
        { key: "prop Disabled", to: "bool=false" },
        { key: "prop Variant", from: "variant: Primary*|Secondary", to: "variant: Primary*|Secondary|Ghost" },
        { key: "description", to: '"Primary action"' },
      ]),
    );
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain("components 1");
    expect(text).toContain(`~ #${set.id} component "Button"`);
  });

  it("reports component definition changes hidden behind an instance override", async () => {
    const f = new FakeFile();
    const button = f.component({
      name: "Button",
      w: 80,
      h: 32,
      children: [{ type: "TEXT", name: "Label", text: "Button", w: 30, h: 16, fills: [solid("#000000")] }],
    });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 200, h: 100, children: [] });
    f.instance(button, frame, {}, { [button.children[0].id]: { text: "Submit" } });
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    button.children[0].characters = "Go";
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.layers).toEqual({ old: 5, new: 5 });
    const defChange = d.changed.find((c) => c.id === button.children[0].id);
    expect(defChange?.changes).toContainEqual({ key: "text", from: '"Button"', to: '"Go"' });
    expect(defChange?.component).toBe("Button");
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain('(in component "Button")');
  });

  it("reports a set description change even when variants have their own descriptions", async () => {
    const f = new FakeFile();
    const set = f.componentSet("Button", {});
    const a = f.component({ name: "Variant=A", w: 80, h: 32, description: "Variant A" }, set, { Variant: "A" });
    const b = f.component({ name: "Variant=B", w: 80, h: 32, description: "Variant B" }, set, { Variant: "B" });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 200, h: 100, children: [] });
    f.instance(a, frame);
    f.instance(b, frame);
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    set.description = "Primary action";
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.components).toHaveLength(1);
    expect(d.components[0]!.changes).toEqual([{ key: "description", to: '"Primary action"' }]);
  });

  it("distinguishes set description from a variant's own description", async () => {
    const f = new FakeFile();
    const set = f.componentSet("Button", {});
    const primary = f.component({ name: "Variant=Primary", w: 80, h: 32, description: "Own" }, set, { Variant: "Primary" });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 100, h: 40, children: [] });
    f.instance(primary, frame);
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    set.description = "Set desc";
    primary.description = "Own changed";
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.components[0]!.changes).toEqual(
      expect.arrayContaining([
        { key: "description", to: '"Set desc"' },
        { key: `description #${primary.id}`, from: '"Own"', to: '"Own changed"' },
      ]),
    );
  });

  it("includes components outside the target when allComponents is requested", async () => {
    const f = new FakeFile();
    const unused = f.component({
      name: "Unused",
      w: 80,
      h: 32,
      props: { "Label#1:0": { type: "TEXT", defaultValue: "Go" } },
      children: [{ type: "TEXT", name: "Label", text: "Go", w: 20, h: 16, fills: [solid("#000000")] }],
    });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 100, h: 50, fills: [solid("#ffffff")] });
    const snap = (all: boolean) => snapshot(f.api, [frame], { ids: [frame.id], allComponents: all }, { fileName: "Shop", pageName: "Home" });
    expect((await snap(false)).components[unused.id]).toBeUndefined();
    const base = await snap(true);
    expect(base.components[unused.id]?.name).toBe("Unused");
    unused.componentPropertyDefinitions = { "Label#1:0": { type: "TEXT", defaultValue: "Save" } };
    const next = await snap(true);
    const d = diffSnapshots(base, next);
    expect(d.components.some((c) => c.id === unused.id && c.changes.some((ch) => ch.key === "prop Label"))).toBe(true);
  });

  it("resolves instances nested in allComponents component trees", async () => {
    const f = new FakeFile();
    const inner = f.component({ name: "Inner", w: 20, h: 10, children: [{ type: "TEXT", name: "T", text: "x", w: 10, h: 10, fills: [solid("#000000")] }] });
    const outer = f.component({ name: "Outer", w: 40, h: 20, children: [] });
    f.instance(inner, outer, { x: 0, y: 0 });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 100, h: 50, fills: [solid("#ffffff")] });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], allComponents: true }, { fileName: "Shop", pageName: "Home" });
    const nested = snap.components[outer.id]?.tree?.children?.[0];
    expect(nested?.mainComponentId).toBe(inner.id);
    expect(snap.components[inner.id]?.name).toBe("Inner");
  });

  it("reports components added and removed between allComponents snapshots", async () => {
    const f = new FakeFile();
    const frame = f.node({ type: "FRAME", name: "Screen", w: 100, h: 50, fills: [solid("#ffffff")] });
    const a = f.component({ name: "A", w: 20, h: 10, children: [{ type: "TEXT", name: "T", text: "x", w: 5, h: 5, fills: [solid("#000000")] }] });
    const snap = (all: boolean) => snapshot(f.api, [frame], { ids: [frame.id], allComponents: all }, { fileName: "Shop", pageName: "Home" });
    const base = await snap(true);
    f.nodes.delete(a.id);
    const b = f.component({ name: "B", w: 20, h: 10, children: [{ type: "TEXT", name: "T", text: "y", w: 5, h: 5, fills: [solid("#000000")] }] });
    const next = await snap(true);
    const d = diffSnapshots(base, next, { allComponents: true, baselineAllComponents: true });
    expect(d.components.find((c) => c.id === a.id)).toMatchObject({ name: "A", status: "removed", changes: [] });
    expect(d.components.find((c) => c.id === b.id)).toMatchObject({ name: "B", status: "added", changes: [] });
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain(`- #${a.id} component "A"`);
    expect(text).toContain(`+ #${b.id} component "B"`);
    // A target-scoped snapshot lacks the baseline's extra components: warn instead of silently ignoring.
    const scoped = await snap(false);
    const d2 = diffSnapshots(base, scoped);
    expect(d2.warnings.some((w) => w.includes("in the baseline are not in the current snapshot"))).toBe(true);
    base.stats.truncated = true;
    expect(diffSnapshots(base, next, { allComponents: true, baselineAllComponents: true }).warnings.some((w) => w.includes("hit the node limit"))).toBe(true);
    // Baseline saved without --all-components, diff run with it: no misleading "added" components.
    base.stats.truncated = false;
    const d3 = diffSnapshots(base, next, { allComponents: true, baselineAllComponents: false });
    expect(d3.components.some((c) => c.status === "added")).toBe(false);
    expect(d3.warnings.some((w) => w.includes("baseline was saved without --all-components"))).toBe(true);
  });

  it("surfaces allComponents load failures as snapshot warnings", async () => {
    const f = new FakeFile();
    (f.api as any).loadAllPagesAsync = async () => {
      throw new Error("boom");
    };
    const frame = f.node({ type: "FRAME", name: "Screen", w: 100, h: 50, fills: [solid("#ffffff")] });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], allComponents: true }, { fileName: "Shop", pageName: "Home" });
    expect(snap.warnings).toEqual(["allComponents could not load all pages: boom"]);
    expect(renderSnapshot(snap).text).toContain("warning: allComponents could not load all pages: boom");
  });

  it("warns when the baseline lacks component definitions", async () => {
    const f = new FakeFile();
    const button = f.component({ name: "Button", w: 80, h: 32, children: [{ type: "TEXT", name: "Label", text: "Go", w: 30, h: 16, fills: [solid("#000000")] }] });
    const frame = f.node({ type: "FRAME", name: "Screen", w: 200, h: 100, children: [] });
    f.instance(button, frame);
    const snap = () => snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    for (const c of Object.values(base.components)) delete c.tree;
    const next = await snap();
    const d = diffSnapshots(base, next);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]).toMatch(/baseline has no component definitions for 1 component/);
    const text = formatDiff({ ...d, title: "t", baseline: { file: "b", savedAt: "now" } });
    expect(text).toContain("warning: the baseline has no component definitions");
  });

  it("lists only the top-most added or removed container", async () => {
    const { f, frame, snap } = await scene();
    const base = await snap(frame);
    const group = f.node(
      { type: "FRAME", name: "Group", w: 60, h: 40, children: [{ type: "TEXT", name: "Inner", text: "x", w: 20, h: 10, fills: [solid("#000000")] }] },
      frame,
    );
    frame.children.push(group);
    const next = await snap(frame);
    const d = diffSnapshots(base, next);
    expect(d.added).toHaveLength(1);
    expect(d.added[0]).toMatchObject({ id: group.id, kind: "frame", layers: 2 });
  });

  it("notes moved layers and instance property changes", async () => {
    const f = new FakeFile();
    const button = f.component({ name: "Button", w: 80, h: 32, children: [{ type: "TEXT", name: "Label", text: "Go", w: 30, h: 16, fills: [solid("#ffffff")] }] });
    const a = f.node({ type: "FRAME", name: "A", w: 100, h: 40, layoutMode: "HORIZONTAL", children: [] });
    const b = f.node({ type: "FRAME", name: "B", w: 100, h: 40, layoutMode: "HORIZONTAL", children: [] });
    const inst = f.instance(button, a, {}, {}, { "Label#1:0": { type: "TEXT", value: "Go" } });
    const snap = () => snapshot(f.api, [a, b], { ids: [a.id, b.id] }, { fileName: "Shop", pageName: "Home" });
    const base = await snap();
    a.children = [];
    b.children.push(inst);
    inst.parent = b;
    inst.componentProperties = { "Label#1:0": { type: "TEXT", value: "Save" } };
    const next = await snap();
    const d = diffSnapshots(base, next);
    const change = d.changed.find((c) => c.id === inst.id)!;
    expect(change.changes).toContainEqual({ key: "parent", from: 'frame "A" #' + a.id, to: 'frame "B" #' + b.id });
    expect(change.changes).toContainEqual({ key: "prop Label", from: '"Go"', to: '"Save"' });
  });
});
