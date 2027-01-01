import { describe, expect, it } from "vitest";
import { snapshot } from "../plugin/src/extract";
import { renderSnapshot } from "../src/model/render";
import { FakeFile, solid } from "./fake-figma";

function scene() {
  const f = new FakeFile();
  const bg = f.variable("color/bg/surface", "Theme", "var(--bg-surface)");
  const card = f.variable("color/card", "Theme", "var(--card)");
  const space = f.variable("space/4", "Spacing", "var(--space-4)", "FLOAT");
  const fontSize = f.variable("size/body", "Type", undefined, "FLOAT");
  const lineHeight = f.variable("type/line-height", "Type", undefined, "FLOAT");
  const tracking = f.variable("type/tracking", "Type", undefined, "FLOAT");
  const copy = f.variable("copy/title", "Type", undefined, "STRING");
  const flag = f.variable("flag/visible", "Type", undefined, "BOOLEAN");
  f.setCollectionModes("Theme", [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }], "light");
  f.setCollectionModes("Spacing", [{ id: "compact", name: "Compact" }, { id: "cozy", name: "Cozy" }], "compact");
  f.setCollectionModes("Type", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
  f.setVariableValue(bg, "light", { r: 1, g: 1, b: 1, a: 1 });
  f.setVariableValue(bg, "dark", { r: 0, g: 0, b: 0, a: 1 });
  f.setVariableValue(card, "light", { type: "VARIABLE_ALIAS", id: bg });
  f.setVariableValue(card, "dark", { type: "VARIABLE_ALIAS", id: bg });
  f.setVariableValue(space, "compact", 8);
  f.setVariableValue(space, "cozy", 12);
  f.setVariableValue(fontSize, "sm", 14);
  f.setVariableValue(fontSize, "lg", 18);
  f.setVariableValue(lineHeight, "sm", 20);
  f.setVariableValue(lineHeight, "lg", 28);
  f.setVariableValue(tracking, "sm", 1);
  f.setVariableValue(tracking, "lg", 2);
  f.setVariableValue(copy, "sm", "Hello");
  f.setVariableValue(copy, "lg", "Hello!");
  f.setVariableValue(flag, "sm", true);
  f.setVariableValue(flag, "lg", false);
  const frame = f.node({
    type: "FRAME",
    name: "Card",
    w: 200,
    h: 80,
    layoutMode: "VERTICAL",
    itemSpacing: 8,
    boundVariables: { itemSpacing: { type: "VARIABLE_ALIAS", id: space } },
    fills: [solid("#ffffff", { boundVariables: { color: { type: "VARIABLE_ALIAS", id: card } } })],
    children: [
      {
        type: "TEXT",
        name: "Label",
        text: "Hello",
        w: 60,
        h: 20,
        x: 8,
        y: 8,
        fills: [solid("#101828")],
        boundVariables: { characters: { type: "VARIABLE_ALIAS", id: copy } },
        font: {
          fontSize: 14,
          lineHeight: { unit: "PIXELS", value: 20 },
          letterSpacing: { unit: "PIXELS", value: 1 },
          boundVariables: {
            fontSize: { type: "VARIABLE_ALIAS", id: fontSize },
            lineHeight: { type: "VARIABLE_ALIAS", id: lineHeight },
            letterSpacing: { type: "VARIABLE_ALIAS", id: tracking },
          },
        },
      },
      {
        type: "FRAME",
        name: "Flag",
        w: 10,
        h: 10,
        fills: [solid("#000000")],
        boundVariables: { visible: { type: "VARIABLE_ALIAS", id: flag } },
      },
    ],
  });
  return { f, frame };
}

describe("variable modes", () => {
  it("resolves bound variables (including aliases and numbers) under the requested modes", async () => {
    const { f, frame } = scene();
    const snap = await snapshot(
      f.api,
      [frame],
      { ids: [frame.id], modes: [{ collection: "Theme", mode: "Dark" }, { collection: "Spacing", mode: "cozy" }, { collection: "Type", mode: "Large" }] },
      { fileName: "Shop", pageName: "Home" },
    );
    expect(snap.modes).toEqual([
      { collection: "Theme", mode: "Dark" },
      { collection: "Spacing", mode: "Cozy" },
      { collection: "Type", mode: "Large" },
    ]);
    const out = renderSnapshot(snap);
    expect(out.text).toContain("modes: Theme=Dark, Spacing=Cozy, Type=Large");
    expect(out.text).toContain("$color/card = #000000");
    expect(out.text).toContain("$space/4 = 12");
    expect(out.text).toContain("gap:$space/4");
    expect(out.text).toContain("bg:$color/card");
    expect(out.text).toContain("Inter 400 18/28 ls:2px");
    expect(out.text).toContain('"Hello!"');
    expect(out.text).toContain("$size/body = 18");
    expect(out.text).toContain("$type/line-height = 28");
    expect(out.text).toContain("$type/tracking = 2");
    expect(out.text).toMatch(/frame "Flag" .*hidden/);
    expect(out.text).toContain("text from $copy/title");
    expect(out.text).toContain("W×H is from that text");
    expect(out.text).toContain("size:from-current-mode");
  });

  it("leaves the node's own values when no mode is requested", async () => {
    const { f, frame } = scene();
    const snap = await snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    expect(snap.modes).toBeUndefined();
    expect(Object.values(snap.variables).every((v) => v.value === undefined)).toBe(true);
    const out = renderSnapshot(snap);
    expect(out.text).not.toContain("modes:");
    expect(out.text).toContain("$color/card = #ffffff");
    expect(out.text).toContain("$space/4 = 8");
    expect(out.text).toContain("Inter 400 14/20 ls:1px");
    expect(out.text).toContain('"Hello"');
    expect(out.text).toContain("$size/body = 14");
    expect(out.text).not.toMatch(/frame "Flag" .*hidden/);
  });

  it("converts a percent line-height variable to the segment's px unit", async () => {
    const f = new FakeFile();
    const lh = f.variable("type/line-height", "Type", undefined, "FLOAT");
    f.setCollectionModes("Type", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
    f.setVariableValue(lh, "sm", 100);
    f.setVariableValue(lh, "lg", 150);
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 100,
      h: 40,
      children: [
        {
          type: "TEXT",
          name: "Label",
          text: "Hi",
          w: 20,
          h: 20,
          fills: [solid("#000000")],
          font: { fontSize: 20, lineHeight: { unit: "PIXELS", value: 20 }, boundVariables: { lineHeight: { type: "VARIABLE_ALIAS", id: lh } } },
        },
      ],
    });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Type", mode: "Large" }] }, { fileName: "Shop", pageName: "Home" });
    expect(snap.variables[lh]?.unit).toBe("PERCENT");
    const out = renderSnapshot(snap);
    expect(out.text).toContain("Inter 400 20/30");
  });

  it("hashes gradient stops in collapsed graphics under the requested mode", async () => {
    const f = new FakeFile();
    const stop = f.variable("color/stop", "Theme");
    f.setCollectionModes("Theme", [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }], "light");
    f.setVariableValue(stop, "light", { r: 1, g: 0, b: 0, a: 1 });
    f.setVariableValue(stop, "dark", { r: 0, g: 0, b: 1, a: 1 });
    const icon = f.node({
      type: "FRAME",
      name: "Icon",
      w: 16,
      h: 16,
      children: [
        {
          type: "VECTOR",
          name: "Path",
          w: 16,
          h: 16,
          vectorPaths: [{ windingRule: "NONZERO", data: "M0 0h16v16z" }],
          fills: [
            {
              type: "GRADIENT_LINEAR",
              visible: true,
              opacity: 1,
              blendMode: "NORMAL",
              gradientTransform: [
                [1, 0, 0],
                [0, 1, 0],
              ],
              gradientStops: [
                { position: 0, color: { r: 1, g: 0, b: 0, a: 1 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: stop } } },
                { position: 1, color: { r: 0, g: 0, b: 0, a: 1 } },
              ],
            },
          ],
        },
      ],
    });
    const snap = (mode: string) =>
      snapshot(f.api, [icon], { ids: [icon.id], modes: [{ collection: "Theme", mode }] }, { fileName: "Shop", pageName: "Home" });
    const light = await snap("Light");
    const dark = await snap("Dark");
    expect(light.roots[0]!.graphic?.geometry).toBeTruthy();
    expect(dark.roots[0]!.graphic?.geometry).not.toBe(light.roots[0]!.graphic?.geometry);
    expect(renderSnapshot(light).text).toContain("linear-gradient(90deg, #ff0000 0%, #000000 100%)");
    expect(renderSnapshot(dark).text).toContain("linear-gradient(90deg, #0000ff 0%, #000000 100%)");
  });

  it("maps styled runs and hyperlinks onto variable text", async () => {
    const f = new FakeFile();
    const copy = f.variable("copy/label", "Copy", undefined, "STRING");
    f.setCollectionModes("Copy", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
    f.setVariableValue(copy, "sm", "Go now");
    f.setVariableValue(copy, "lg", "See it");
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 100,
      h: 40,
      children: [
        {
          type: "TEXT",
          name: "Label",
          text: "Go now",
          w: 60,
          h: 20,
          fills: [solid("#000000")],
          boundVariables: { characters: { type: "VARIABLE_ALIAS", id: copy } },
          segments: [
            { characters: "Go ", fills: [solid("#000000")] },
            { characters: "now", fills: [solid("#ff0000")], hyperlink: { type: "URL", value: "https://example.com" } },
          ],
        },
      ],
    });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Copy", mode: "Large" }] }, { fileName: "Shop", pageName: "Home" });
    const out = renderSnapshot(snap);
    expect(out.text).toMatch(/text "Label" .*color:#000000; "See it"/);
    expect(out.text).toMatch(/~ " it" color:#ff0000; href:https:\/\/example\.com/);
    expect(out.text).toContain("mapped onto the variable text");
  });

  it("falls back to other variables' unit convention when an observation is ambiguous", async () => {
    const f = new FakeFile();
    const amb = f.variable("type/tracking-zero", "Type", undefined, "FLOAT");
    const clear = f.variable("type/tracking-one", "Type", undefined, "FLOAT");
    f.setCollectionModes("Type", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
    f.setVariableValue(amb, "sm", 0);
    f.setVariableValue(amb, "lg", 5);
    f.setVariableValue(clear, "sm", 1);
    f.setVariableValue(clear, "lg", 2);
    const mk = (id: string, value: number, x: number) => ({
      type: "TEXT",
      name: "T",
      text: "x",
      w: 10,
      h: 10,
      x,
      fills: [solid("#000000")],
      font: { fontSize: 14, letterSpacing: { unit: "PIXELS", value }, boundVariables: { letterSpacing: { type: "VARIABLE_ALIAS", id } } },
    });
    const frame = f.node({ type: "FRAME", name: "Card", w: 100, h: 40, children: [mk(amb, 0, 0), mk(clear, 1, 20)] });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Type", mode: "Large" }] }, { fileName: "Shop", pageName: "Home" });
    expect(snap.variables[amb]?.unit).toBe("PIXELS");
    expect(snap.variables[clear]?.unit).toBe("PIXELS");
  });

  it("does not guess a unit when variables of the same field disagree", async () => {
    const f = new FakeFile();
    const amb = f.variable("type/amb", "Type", undefined, "FLOAT");
    const px = f.variable("type/px", "Type", undefined, "FLOAT");
    const pct = f.variable("type/pct", "Type", undefined, "FLOAT");
    f.setCollectionModes("Type", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
    f.setVariableValue(amb, "sm", 0);
    f.setVariableValue(amb, "lg", 5);
    f.setVariableValue(px, "sm", 1);
    f.setVariableValue(px, "lg", 2);
    f.setVariableValue(pct, "sm", 5);
    f.setVariableValue(pct, "lg", 10);
    const mk = (id: string, value: number, x: number) => ({
      type: "TEXT",
      name: "T",
      text: "x",
      w: 10,
      h: 10,
      x,
      fills: [solid("#000000")],
      font: { fontSize: 14, letterSpacing: { unit: "PIXELS", value }, boundVariables: { letterSpacing: { type: "VARIABLE_ALIAS", id } } },
    });
    const frame = f.node({ type: "FRAME", name: "Card", w: 100, h: 40, children: [mk(amb, 0, 0), mk(px, 1, 20), mk(pct, 0.7, 40)] });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Type", mode: "Large" }] }, { fileName: "Shop", pageName: "Home" });
    expect(snap.variables[px]?.unit).toBe("PIXELS");
    expect(snap.variables[pct]?.unit).toBe("PERCENT");
    expect(snap.variables[amb]?.unit).toBeUndefined();
  });

  it("keeps both gradient labels when same-coloured gradients diverge under a mode", async () => {
    const f = new FakeFile();
    const a = f.variable("color/a", "Theme");
    const b = f.variable("color/b", "Theme");
    f.setCollectionModes("Theme", [{ id: "light", name: "Light" }, { id: "dark", name: "Dark" }], "light");
    f.setVariableValue(a, "light", { r: 1, g: 0, b: 0, a: 1 });
    f.setVariableValue(a, "dark", { r: 0, g: 0, b: 1, a: 1 });
    f.setVariableValue(b, "light", { r: 1, g: 0, b: 0, a: 1 });
    f.setVariableValue(b, "dark", { r: 0, g: 1, b: 0, a: 1 });
    const grad = (id: string) => ({
      type: "GRADIENT_LINEAR",
      visible: true,
      opacity: 1,
      blendMode: "NORMAL",
      gradientTransform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      gradientStops: [
        { position: 0, color: { r: 1, g: 0, b: 0, a: 1 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id } } },
        { position: 1, color: { r: 0, g: 0, b: 0, a: 1 } },
      ],
    });
    const icon = f.node({
      type: "FRAME",
      name: "Icon",
      w: 16,
      h: 16,
      children: [
        { type: "VECTOR", name: "A", w: 8, h: 16, fills: [grad(a)], vectorPaths: [{ windingRule: "NONZERO", data: "M0 0h8v16z" }] },
        { type: "VECTOR", name: "B", w: 8, h: 16, x: 8, fills: [grad(b)], vectorPaths: [{ windingRule: "NONZERO", data: "M0 0h8v16z" }] },
      ],
    });
    const snap = await snapshot(f.api, [icon], { ids: [icon.id], modes: [{ collection: "Theme", mode: "Dark" }] }, { fileName: "Shop", pageName: "Home" });
    const out = renderSnapshot(snap).text;
    expect(out).toContain("linear-gradient(90deg, #0000ff 0%, #000000 100%)");
    expect(out).toContain("linear-gradient(90deg, #00ff00 0%, #000000 100%)");
  });

  it("keeps the current value when a text variable's unit cannot be inferred", async () => {
    const f = new FakeFile();
    const ls = f.variable("type/tracking", "Type", undefined, "FLOAT");
    f.setCollectionModes("Type", [{ id: "sm", name: "Small" }, { id: "lg", name: "Large" }], "sm");
    f.setVariableValue(ls, "sm", 0);
    f.setVariableValue(ls, "lg", 5);
    const frame = f.node({
      type: "FRAME",
      name: "Card",
      w: 100,
      h: 40,
      children: [
        {
          type: "TEXT",
          name: "T",
          text: "x",
          w: 10,
          h: 10,
          fills: [solid("#000000")],
          font: { fontSize: 14, letterSpacing: { unit: "PIXELS", value: 0 }, boundVariables: { letterSpacing: { type: "VARIABLE_ALIAS", id: ls } } },
        },
      ],
    });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Type", mode: "Large" }] }, { fileName: "Shop", pageName: "Home" });
    expect(snap.variables[ls]?.unit).toBeUndefined();
    expect(snap.variables[ls]?.value).toBe(5);
    expect(renderSnapshot(snap).text).not.toContain("ls:");
  });

  it("rejects unknown collections and modes", async () => {
    const { f, frame } = scene();
    const meta = { fileName: "Shop", pageName: "Home" };
    await expect(snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Nope", mode: "Dark" }] }, meta)).rejects.toThrow(
      /Unknown variable collection "Nope" \(available: Spacing, Theme, Type\)/,
    );
    await expect(snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Theme", mode: "Sepia" }] }, meta)).rejects.toThrow(
      /Variable collection "Theme" has no mode "Sepia" \(modes: Light, Dark\)/,
    );
    await expect(
      snapshot(f.api, [frame], { ids: [frame.id], modes: [{ collection: "Theme", mode: "Dark" }, { collection: "Theme", mode: "Light" }] }, meta),
    ).rejects.toThrow(/Variable collection "Theme" was given more than once \(Dark and Light\)/);
  });
});
