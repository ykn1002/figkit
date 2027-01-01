import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { Bridge, HIDDEN_ERROR } from "../src/bridge/hub";
import { runCli, withDefaultSave } from "../src/cli";
import { FORMAT_LEGEND } from "../src/shared/legend";
import { cachedChromiums, renderUrl } from "../src/tools/browser";
import { FakeFile, solid } from "./fake-figma";
import { connectFakePlugin, solidPng } from "./fake-plugin";
import { productCard } from "./scenes";

const band = (x: number, y: number): [number, number, number] => (y >= 220 && y < 248 && x >= 24 && x < 336 ? [16, 24, 40] : [255, 255, 255]);
/** The same drawing as `band`, as Figma's SVG export would give it. */
const bandSvg = (w: number, h: number) => `<rect width="${w}" height="${h}" fill="#fff"/><rect x="24" y="220" width="312" height="28" fill="rgb(16,24,40)"/>`;
const chromeInstalled =
  (process.platform === "darwin" && existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")) ||
  (process.platform === "win32" && existsSync("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")) ||
  (process.platform === "linux" && existsSync("/usr/bin/google-chrome"));
const hasChromium = Boolean(process.env.FIGKIT_BROWSER || cachedChromiums().length || chromeInstalled);

async function cli(args: string[], bridge?: Bridge) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), bridge });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli without Figma", () => {
  it("prints usage and the format legend", async () => {
    expect((await cli(["help"])).out).toContain("figkit <command> [target] [options]");
    expect((await cli(["format"])).out).toBe(FORMAT_LEGEND);
  });

  it("rejects unknown commands and options with exit code 2", async () => {
    const a = await cli(["paint"]);
    expect(a.code).toBe(2);
    expect(a.err).toContain('Unknown command "paint"');
    const b = await cli(["design", "--colour", "red"]);
    expect(b.code).toBe(2);
    expect(b.err).toMatch(/Unknown option '--colour'/);
  });

  it("treats --save followed by a target as the default baseline", () => {
    const dflt = "--save=.figkit/baseline.json";
    expect(withDefaultSave(["design", "--save"])).toEqual(["design", dflt]);
    expect(withDefaultSave(["design", "--save", "--json"])).toEqual(["design", dflt, "--json"]);
    expect(withDefaultSave(["design", "--save", "13:1"])).toEqual(["design", dflt, "13:1"]);
    expect(withDefaultSave(["design", "--save", "13:1,14:2"])).toEqual(["design", dflt, "13:1,14:2"]);
    const url = "https://www.figma.com/design/KEY/Shop?node-id=12-34";
    expect(withDefaultSave(["design", "--save", url])).toEqual(["design", dflt, url]);
    expect(withDefaultSave(["design", "--save", "https://www.figma.com/design/KEY/Shop"])).toEqual([
      "design",
      dflt,
      "https://www.figma.com/design/KEY/Shop",
    ]);
    expect(withDefaultSave(["design", "--save", "base.json"])).toEqual(["design", "--save", "base.json"]);
    expect(withDefaultSave(["design", "13:1", "--save"])).toEqual(["design", "13:1", dflt]);
    expect(withDefaultSave(["design", "--save", "13:1", "out.json"])).toEqual(["design", "--save=out.json", "13:1"]);
    expect(withDefaultSave(["design", "--save", "13:1", "14:2", "out.json"])).toEqual(["design", "--save=out.json", "13:1", "14:2"]);
    expect(withDefaultSave(["design", "--save", "13:1", "--json", "out.json"])).toEqual(["design", "--save=out.json", "13:1", "--json"]);
    expect(withDefaultSave(["design", "--save", "13:1", "--budget", "100", "out.json"])).toEqual([
      "design",
      "--save=out.json",
      "13:1",
      "--budget",
      "100",
    ]);
    expect(withDefaultSave(["design", "--save", "13:1", ".figkit/base.json"])).toEqual(["design", "--save=.figkit/base.json", "13:1"]);
    expect(withDefaultSave(["design", "--save", "13:1", "typo"])).toEqual(["design", dflt, "13:1", "typo"]);
    expect(withDefaultSave(["design", "--save", "13:1", "base"])).toEqual(["design", dflt, "13:1", "base"]);
    expect(withDefaultSave(["design", "--save", "13:1", "out.json", "extra"])).toEqual(["design", dflt, "13:1", "out.json", "extra"]);
    const badUrl = "https://www.figma.com/design/KEY/Shop?node-id=bad";
    expect(withDefaultSave(["design", "--save", badUrl])).toEqual(["design", dflt, badUrl]);
    expect(withDefaultSave(["design", "--save", "13:xx"])).toEqual(["design", dflt, "13:xx"]);
    expect(withDefaultSave(["design", "--", "--save", "13:1"])).toEqual(["design", "--", "--save", "13:1"]);
    expect(withDefaultSave(["design", "--save", "13:1"], () => true)).toEqual(["design", "--save", "13:1"]);
  });
});

describe("cli with Figma", () => {
  const port = 45000 + Math.floor(Math.random() * 2000);
  let bridge: Bridge;
  let plugin: WebSocket;
  let scene: ReturnType<typeof productCard>;
  let dir: string;
  let snapshotRequests = 0;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "figkit-cli-"));
    bridge = new Bridge({ port });
    await bridge.start();
    scene = productCard();
    plugin = await connectFakePlugin({
      port,
      file: scene.f,
      fileName: "Shop",
      selection: [scene.card.id],
      paint: band,
      onMessage: (msg) => {
        if (msg.t === "req" && msg.method === "snapshot") snapshotRequests++;
      },
    });
  });

  afterAll(async () => {
    plugin.close();
    await bridge.close();
  });

  it("design reads the selection", async () => {
    const r = await cli(["design", "--components", "names"], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toContain('frame "Product card" #13:1');
    expect(r.out).not.toContain("## components");
  });

  it("design --screenshot renders from the design snapshot, not a second one", async () => {
    snapshotRequests = 0;
    const r = await cli(["design", "--screenshot", "--project", "none"], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toContain("## screenshot");
    expect(r.out).toMatch(/\nimage: /);
    expect(snapshotRequests).toBe(1);
  });

  it("design validates option values", async () => {
    const r = await cli(["design", "--budget", "lots"], bridge);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--budget must be a number");
  });

  it("screenshot writes the image and prints its path", async () => {
    const out = path.join(dir, "shot.png");
    const r = await cli(["screenshot", "-o", out], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`image: ${out}`);
    expect(existsSync(out)).toBe(true);
  });

  it("assets writes files into the folder", async () => {
    const r = await cli(["assets", "13:1", "-d", path.join(dir, "assets")], bridge);
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "assets", "icon-star.svg"))).toBe(true);
  });

  it("design -d writes the assets and names them on their layers", async () => {
    const out = path.join(dir, "design-assets");
    const r = await cli(["design", "13:1", "-d", out], bridge);
    expect(r.code).toBe(0);
    expect((await readdir(out)).sort()).toEqual(["hero.png", "icon-arrow-right.svg", "icon-star.svg"]);
    expect(r.out).toContain(`img "Hero" #14:1 312×180 w:fill; src:${out}/hero.png cover;`);
    expect(r.out).toContain(`svg "Icon/Star" #34:1 16×16 src:${out}/icon-star.svg;`);
    // Hidden by default, but the definition still names its file.
    expect(r.out).toContain(`svg "Icon/Arrow right" #9:1 16×16 src:${out}/icon-arrow-right.svg;`);
  });

  it("compare needs exactly one of --url and --image", async () => {
    expect((await cli(["compare"], bridge)).code).toBe(2);
    expect((await cli(["compare", "--url", "http://x", "--image", "y.png"], bridge)).code).toBe(2);
  });

  it("compare --image reports the mismatch and writes the diff image", async () => {
    const impl = path.join(dir, "impl.png");
    await writeFile(impl, solidPng(360, 640, () => [255, 255, 255]));
    const out = path.join(dir, "diff.png");
    const r = await cli(["compare", "--image", impl, "-o", out], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/region 24,216 .*text "Title"/);
    expect(r.out).toMatch(/ \d+ px inside text layers .*; 0 px elsewhere — layout and non-text layers match/);
    expect(r.out).toContain(`image: ${out}`);
  });

  it("compare lists non-text regions first and counts them outside text", async () => {
    // Title matches, but a dark square sits on the Hero image area.
    const impl = path.join(dir, "impl-box.png");
    await writeFile(impl, solidPng(360, 640, (x, y) => (x >= 60 && x < 100 && y >= 60 && y < 100 ? [0, 0, 0] : band(x, y))));
    const r = await cli(["compare", "--image", impl], bridge);
    expect(r.out).toMatch(/0 px inside text layers .*; [1-9]\d* px elsewhere\n/);
    expect(r.out.split("\n").find((l) => l.startsWith("  region"))).toMatch(/rectangle "Hero"/);
  });

  it.skipIf(!hasChromium)("renderUrl reports design fonts the page can't use", async () => {
    const page = path.join(dir, "fonts.html");
    await writeFile(page, `<!doctype html><body style="margin:0"><p id="t" style="font-family:sans-serif">Hello</p></body>`);
    const r = await renderUrl({ url: pathToFileURL(page).href, width: 200, selector: "#t", fonts: ["Figkit No Such Font"] });
    expect(r.png.subarray(1, 4).toString()).toBe("PNG");
    expect(r.missingFonts).toEqual(["Figkit No Such Font"]);
  }, 60_000);

  it.skipIf(!hasChromium)("renderUrl serves a file:// page over HTTP, so its ES modules run", async () => {
    await mkdir(path.join(dir, "served"), { recursive: true });
    const page = path.join(dir, "served", "module.html");
    await writeFile(page, `<!doctype html><body style="margin:0"><script type="module" src="./app.js"></script></body>`);
    await writeFile(path.join(dir, "served", "app.js"), `document.body.innerHTML = '<div id="t" style="width:20px;height:20px;background:red"></div>';`);
    const r = await renderUrl({ url: pathToFileURL(page).href, width: 100, selector: "#t" });
    expect(r.png.subarray(1, 4).toString()).toBe("PNG");
    const missing = path.join(dir, "served", "missing.html");
    await expect(renderUrl({ url: pathToFileURL(missing).href, width: 100 })).rejects.toThrow(`${missing} does not exist`);
  }, 60_000);

  it.skipIf(!hasChromium)("compare --url renders the page at the design's width", async () => {
    const page = path.join(dir, "page.html");
    await writeFile(
      page,
      `<!doctype html><body style="margin:0"><div id="card" style="position:relative;width:360px;height:640px;background:#fff">
        <div style="position:absolute;left:24px;top:220px;width:312px;height:28px;background:rgb(16,24,40)"></div></div></body>`,
    );
    const r = await cli(["compare", "--url", pathToFileURL(page).href, "--selector", "#card", "-o", path.join(dir, "url-diff.png")], bridge);
    expect(r.err).toBe("");
    expect(r.out).toContain("implementation 720×1280px");
    expect(r.out).toContain("visually matching");
  }, 60_000);

  it("design --mode resolves variable modes and rejects malformed values", async () => {
    const r = await cli(["design", "--mode", "Theme=Default", "--mode", "Spacing=Default", "--project", "none"], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toContain("modes: Theme=Default, Spacing=Default");
    expect(r.out).not.toContain("warning: --mode");
    const shot = await cli(["design", "--mode", "Theme=Default", "--screenshot", "--project", "none"], bridge);
    expect(shot.code).toBe(0);
    expect(shot.out).toContain("warning: --mode changes the printed values only");
    const bad = await cli(["design", "--mode", "Dark"], bridge);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--mode must be COLLECTION=MODE");
  });

  it("design --save and diff report changes since the baseline", async () => {
    const base = path.join(dir, "baseline.json");
    const saved = await cli(["design", "13:1", "--save", base, "--project", "none"], bridge);
    expect(saved.code).toBe(0);
    expect(saved.out).toContain(`## baseline\nsaved: ${base}`);
    expect(existsSync(base)).toBe(true);
    const same = await cli(["diff", "13:1", "--base", base], bridge);
    expect(same.code).toBe(0);
    expect(same.out).toMatch(/^diff: Shop › Home #13:1/);
    expect(same.out).toContain("no changes");
    const title = scene.card.children[1] as any;
    const old = title.characters;
    title.characters = "Wireless headphones Pro";
    try {
      const changed = await cli(["diff", "13:1", "--base", base, "--json"], bridge);
      expect(changed.code).toBe(0);
      const data = JSON.parse(changed.out);
      expect(data.changed.some((c: any) => c.id === title.id && c.changes.some((ch: any) => ch.key === "text"))).toBe(true);
      const updated = await cli(["diff", "13:1", "--base", base, "--update"], bridge);
      expect(updated.code).toBe(0);
      expect(updated.out).toContain(`baseline updated: ${base}`);
      const after = await cli(["diff", "13:1", "--base", base], bridge);
      expect(after.out).toContain("no changes");
    } finally {
      title.characters = old;
    }
    const missing = await cli(["diff", "13:1", "--base", path.join(dir, "nope.json")], bridge);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Cannot read baseline");
    const base2 = path.join(dir, "baseline2.json");
    const saved2 = await cli(["design", "--save", "13:1", base2, "--project", "none"], bridge);
    expect(saved2.code).toBe(0);
    expect(saved2.out).toContain(`saved: ${base2}`);
    expect(existsSync(base2)).toBe(true);
    const badUrl = await cli(["design", "--save", "https://www.figma.com/design/KEY/Shop?node-id=bad", "--project", "none"], bridge);
    expect(badUrl.code).toBe(1);
    expect(badUrl.err).toContain("not a Figma node id");
    const typo = await cli(["design", "--save", "13:1", "typo", "--project", "none"], bridge);
    expect(typo.code).toBe(1);
    expect(typo.err).toContain("not a Figma node id");
  });

  it("--json returns machine-readable results", async () => {
    const status = await cli(["status", "--json"], bridge);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ role: "hub", port, plugins: [expect.objectContaining({ fileName: "Shop" })] });
    const outline = await cli(["outline", "--json"], bridge);
    expect(JSON.parse(outline.out).pages[0].name).toBe("Home");
    const find = await cli(["find", "Product", "--json"], bridge);
    expect(JSON.parse(find.out).matches[0].name).toBe("Product card");
    const css = await cli(["css", "13:1", "--json"], bridge);
    expect(JSON.parse(css.out).nodes[0].css).toEqual({ color: "#000000" });
    const tokens = await cli(["tokens", "--json"], bridge);
    expect(JSON.parse(tokens.out)).toEqual({ collections: [], styles: { paint: [], text: [], effect: [], grid: [] } });
    const design = await cli(["design", "13:1", "--json", "--project", "none"], bridge);
    const d = JSON.parse(design.out);
    expect(d.text).toContain('frame "Product card"');
    expect(d.stats.layers).toBeGreaterThan(0);
    const shot = await cli(["screenshot", "--json"], bridge);
    const s = JSON.parse(shot.out);
    expect(s.images[0]).toMatch(/\.png$/);
    expect(existsSync(s.images[0])).toBe(true);
  });

  it("assets --json supports --skip-images and --prefix", async () => {
    const out = path.join(dir, "assets-json");
    const r = await cli(["assets", "13:1", "-d", out, "--skip-images", "--prefix", "hero", "--json"], bridge);
    expect(r.code).toBe(0);
    const data = JSON.parse(r.out);
    expect(data.dir).toBe(path.resolve(out));
    expect(data.files.length).toBeGreaterThan(0);
    expect(data.files.every((f: any) => f.kind === "svg")).toBe(true);
    expect(data.files.every((f: any) => f.name.startsWith("hero-"))).toBe(true);
    expect(data.byImage).toEqual({});
    expect((await readdir(out)).every((f) => f.startsWith("hero-"))).toBe(true);
    expect(existsSync(path.join(out, data.files[0].name))).toBe(true);
  });
});

describe("assets", () => {
  it("writes identical drawings once and names unnamed graphics after their parent", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const label = (text: string) => ({ type: "TEXT", name: text, text, w: 80, h: 16, x: 24, fills: [solid("#000000")] });
    const icon = (name: string) => ({ type: "FRAME", name, w: 16, h: 16, children: [{ type: "VECTOR", w: 12, h: 12, x: 2, y: 2, fills: [solid("#aeb0af")] }] });
    const screen = f.node({
      type: "FRAME",
      name: "Screen",
      w: 300,
      h: 100,
      children: [
        { type: "FRAME", name: "Contact Info", w: 120, h: 16, children: [icon("Frame"), label("Phone")] },
        { type: "FRAME", name: "Row", w: 120, h: 16, y: 40, children: [icon("Frame 810"), label("Emma")] },
        { type: "FRAME", name: "Row", w: 120, h: 16, y: 70, children: [icon("Frame 811"), label("Marcus")] },
        // An unnamed field: its icon goes by the text beside it.
        { type: "FRAME", name: "Frame 9", w: 120, h: 16, y: 90, children: [{ ...icon("Frame"), children: [{ type: "ELLIPSE", w: 10, h: 10, x: 2, y: 2, arcData: { startingAngle: 0, endingAngle: 3, innerRadius: 0.5 }, fills: [solid("#000000")] }] }, label("Search")] },
        // A count says nothing about the icon, nor does a variant's name: the nearest real name does.
        { type: "FRAME", name: "State=Open", w: 120, h: 16, y: 120, children: [{ type: "FRAME", name: "Frame 12", w: 120, h: 16, children: [label("3/4"), { ...icon("Frame"), w: 20, h: 20 }] }] },
      ],
    });
    const ws = await connectFakePlugin({ port, file: f, fileName: "Icons", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = await mkdtemp(path.join(tmpdir(), "figkit-assets-"));
      const r = await cli(["assets", "-d", dir], hub);
      expect(r.out).toMatch(/^Wrote 3 file\(s\)/);
      expect(r.out).toMatch(/contact-info\.svg ← svg "Frame" #\S+ 16×16 \(used 3×; also for #\S+ #\S+\)/);
      expect((await readdir(dir)).sort()).toEqual(["contact-info.svg", "screen.svg", "search.svg"]);
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("writes instances of one component separately when they draw different things", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const button = f.component({ name: "Icon button", w: 32, h: 32, children: [{ type: "VECTOR", name: "Glyph", w: 20, h: 20, x: 6, y: 6, fills: [solid("#000000")] }] });
    const screen = f.node({ type: "FRAME", name: "Toolbar", w: 200, h: 32, children: [{ type: "TEXT", name: "Title", text: "Edit", w: 60, h: 16, x: 120, fills: [solid("#000000")] }] });
    f.instance(button, screen, { x: 0 });
    f.instance(button, screen, { x: 40 });
    // Same component, another drawing inside (like a swapped nested icon).
    const odd = f.instance(button, screen, { x: 80 }, { [button.children[0].id]: { fills: [solid("#b42318")] } });
    const ws = await connectFakePlugin({ port, file: f, fileName: "Icons", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = await mkdtemp(path.join(tmpdir(), "figkit-assets-"));
      const r = await cli(["assets", "-d", dir], hub);
      expect(r.out).toMatch(/^Wrote 2 file\(s\)/);
      // Identical instances of one component: counted, not listed by id.
      expect(r.out).toMatch(/icon-button\.svg ← svg "Icon button" #\S+ 32×32 \(used 2×\)\n/);
      expect(r.out).toContain(`icon-button-2.svg ← svg "Icon button" #${odd.id} 32×32`);
      expect((await readdir(dir)).sort()).toEqual(["icon-button-2.svg", "icon-button.svg"]);
    } finally {
      ws.close();
      await hub.close();
    }
  });
});

describe("design with an assets folder", () => {
  it("writes the files and names each one on its layer, in the tree and the component definitions", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const button = f.component({
      name: "Icon button",
      w: 64,
      h: 32,
      children: [
        { type: "VECTOR", name: "Glyph", w: 20, h: 20, x: 6, y: 6, fills: [solid("#000000")] },
        { type: "TEXT", name: "Label", text: "Go", w: 24, h: 16, x: 32, y: 8, fills: [solid("#000000")] },
      ],
    });
    const screen = f.node({ type: "FRAME", name: "Toolbar", w: 240, h: 32, layoutMode: "HORIZONTAL", itemSpacing: 8, children: [] });
    f.instance(button, screen);
    f.instance(button, screen);
    // Same component, another drawing inside (like a swapped nested icon).
    const odd = f.instance(button, screen, {}, { [button.children[0].id]: { fills: [solid("#b42318")] } });
    const ws = await connectFakePlugin({ port, file: f, fileName: "Icons", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = path.join(await mkdtemp(path.join(tmpdir(), "figkit-design-")), "icons");
      const r = await cli(["design", "-d", dir], hub);
      expect(r.code).toBe(0);
      expect((await readdir(dir)).sort()).toEqual(["glyph-2.svg", "glyph.svg"]);
      expect(r.out).toContain(`assets: 2 files in ${dir}/, named by src: on each layer`);
      expect(r.out).not.toContain("export_assets");
      const [defs, tree] = r.out.split("## design");
      // The definition names the shared file; only the instance that draws something else names its own.
      expect(defs).toMatch(/svg "Glyph" .*src:\S+\/glyph\.svg/);
      expect(tree).not.toContain("glyph.svg");
      expect(tree).toContain(`#${odd.id} 64×32\n    ~ Glyph: src:${dir}/glyph-2.svg; color:#b42318`);
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("points at the project's own icons, colour variables and components", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const field = f.component({
      name: "Search field",
      w: 120,
      h: 32,
      fills: [solid("#edf0ee")],
      children: [
        { type: "VECTOR", name: "Glyph", w: 16, h: 16, x: 8, y: 8, fills: [solid("#aeb0af")] },
        { type: "TEXT", name: "Placeholder", text: "Search", w: 60, h: 16, x: 32, y: 8, fills: [solid("#aeb0af")] },
      ],
    });
    const screen = f.node({ type: "FRAME", name: "Toolbar", w: 260, h: 32, layoutMode: "HORIZONTAL", itemSpacing: 8, children: [] });
    f.instance(field, screen);
    f.instance(field, screen);
    const ws = await connectFakePlugin({ port, file: f, fileName: "Icons", selection: [screen.id] });
    const root = await mkdtemp(path.join(tmpdir(), "figkit-project-"));
    const rel = (p: string) => path.relative(process.cwd(), path.join(root, p));
    try {
      await hub.waitForPlugin(2000);
      await mkdir(path.join(root, "icons"), { recursive: true });
      // The fake export draws "M0 0h1v1z" at the layer's size: the same drawing at 24px, in another colour.
      await writeFile(path.join(root, "icons/glass.svg"), '<svg viewBox="0 0 24 24" fill="none"><path d="M0 0H1.5V1.5Z" stroke="currentColor"/></svg>');
      await writeFile(path.join(root, "search.css"), ":root { --color-field: #EDF0EE; } .search-field { background: var(--color-field); }");
      const dir = path.join(root, "assets");
      const r = await cli(["design", "-d", dir, "--project", root], hub);
      expect(r.code).toBe(0);
      expect(existsSync(dir) ? await readdir(dir) : []).toEqual([]);
      expect(r.out).toContain(`assets: 0 files in ${dir}/ + 1 icon the project already has`);
      expect(r.out).toContain(`src:${rel("icons/glass.svg")}`);
      expect(r.out).toContain(`#edf0ee → var(--color-field)`);
      expect(r.out).toContain(`// project has: .search-field (${rel("search.css")})`);
      // Off when asked.
      const off = await cli(["design", "--project", "none"], hub);
      expect(off.out).not.toContain("→ var(");
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("points at Tailwind utilities, a component's props and an icon library's icon", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const button = f.component({
      name: "Button",
      w: 120,
      h: 32,
      fills: [solid("#edf0ee")],
      children: [
        { type: "VECTOR", name: "Chevron", w: 16, h: 16, x: 8, y: 8, fills: [solid("#111111")] },
        { type: "TEXT", name: "Label", text: "More", w: 60, h: 16, x: 32, y: 8, fills: [solid("#111111")] },
      ],
    });
    const screen = f.node({ type: "FRAME", name: "Bar", w: 260, h: 32, layoutMode: "HORIZONTAL", itemSpacing: 8, children: [] });
    f.instance(button, screen);
    f.instance(button, screen);
    // Lucide's chevron-up with its 1.5 px stroke outlined, at the layer's size.
    const k = (v: number, s: number) => +((v * s) / 24).toFixed(3);
    const outline = (w: number) =>
      `<path fill="#111" d="M${k(6.53, w)} ${k(15.53, w)}L${k(12, w)} ${k(10.06, w)}L${k(17.47, w)} ${k(15.53, w)}L${k(18.53, w)} ${k(14.47, w)}L${k(12, w)} ${k(7.94, w)}L${k(5.47, w)} ${k(14.47, w)}Z"/>`;
    const ws = await connectFakePlugin({ port, file: f, fileName: "Tw", selection: [screen.id], svg: (w) => outline(w) });
    const root = await mkdtemp(path.join(tmpdir(), "figkit-project-"));
    const rel = (p: string) => path.relative(process.cwd(), path.join(root, p));
    try {
      await hub.waitForPlugin(2000);
      const files: Record<string, string> = {
        "package.json": JSON.stringify({ dependencies: { "lucide-react": "1.0.0", "class-variance-authority": "0.7.1" } }),
        "node_modules/lucide-react/dist/esm/icons/chevron-up.js": 'const __iconNode = [["path", { d: "m18 15-6-6-6 6", key: "a" }]];',
        "src/app.css": '@import "tailwindcss"; @theme { --color-field: #EDF0EE; }',
        "src/components/ui/button.tsx": `const buttonVariants = cva("x", { variants: { variant: { default: "a", ghost: "b" } }, defaultVariants: { variant: "default" } });
export function Button(props) { return <button className={buttonVariants(props)} /> }`,
      };
      for (const [p, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, p)), { recursive: true });
        await writeFile(path.join(root, p), text);
      }
      const dir = path.join(root, "assets");
      const r = await cli(["design", "-d", dir, "--project", root], hub);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`assets: 0 files in ${dir}/ + 1 icon the project already has`);
      expect(r.out).toContain("src:<ChevronUp /> from lucide-react");
      expect(r.out).toContain("#edf0ee → *-field");
      expect(r.out).toContain(`// project has: <Button variant="default*|ghost"> (${rel("src/components/ui/button.tsx")})`);
    } finally {
      ws.close();
      await hub.close();
    }
  });
});

describe("hidden Figma window", () => {
  it("fails renders at once with a clear message, and recovers when shown", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const peer = new Bridge({ port, role: "peer" });
    await peer.start();
    const { f, card } = productCard();
    const ws = await connectFakePlugin({ port, file: f, fileName: "Shop", selection: [card.id], hidden: true });
    try {
      await peer.waitForPlugin(2000);
      expect((await cli(["status"], peer)).out).toContain("Figma is in the background");
      await expect(hub.request("export", { ids: [card.id], format: "PNG" })).rejects.toThrow(HIDDEN_ERROR);
      // Screenshots fall back to the SVG export, which needs Chromium.
      const r = await cli(["screenshot", "-o", path.join(tmpdir(), "figkit-hidden.png")], peer);
      if (hasChromium) {
        expect(r.code).toBe(0);
        expect(r.out).toContain("SVG export rendered in Chromium");
      } else {
        expect(r.code).toBe(1);
        expect(r.err).toContain("in the background");
      }
      // Snapshots don't render, so they still work.
      expect((await cli(["design", "--depth", "0"], peer)).code).toBe(0);

      ws.send(JSON.stringify({ t: "visibility", hidden: false }));
      for (let i = 0; i < 40 && peer.list()[0]?.hidden; i++) await new Promise((r) => setTimeout(r, 25));
      expect((await hub.request("export", { ids: [card.id], format: "PNG" })).blobs).toHaveLength(1);
    } finally {
      ws.close();
      await peer.close();
      await hub.close();
    }
  });
});

describe.skipIf(!hasChromium)("Figma not rendering", () => {
  const port = 49000 + Math.floor(Math.random() * 2000);
  let bridge: Bridge;
  let plugin: WebSocket;
  let dir: string;

  beforeAll(async () => {
    process.env.FIGKIT_RASTER_WAIT_MS = "300";
    dir = await mkdtemp(path.join(tmpdir(), "figkit-stall-"));
    bridge = new Bridge({ port });
    await bridge.start();
    const { f, card } = productCard();
    plugin = await connectFakePlugin({ port, file: f, fileName: "Shop", selection: [card.id], stallRaster: true, svg: bandSvg });
  });

  afterAll(async () => {
    delete process.env.FIGKIT_RASTER_WAIT_MS;
    plugin.close();
    await bridge.close();
  });

  it("screenshot renders Figma's SVG export instead and says so", async () => {
    const out = path.join(dir, "shot.png");
    const r = await cli(["screenshot", "-o", out], bridge);
    expect(r.code).toBe(0);
    expect(r.out).toContain("SVG export rendered in Chromium");
    expect((await readFile(out)).subarray(1, 4).toString()).toBe("PNG");
  }, 60_000);

  it("compare diffs against the SVG render", async () => {
    const page = path.join(dir, "page.html");
    await writeFile(
      page,
      `<!doctype html><body style="margin:0"><div id="card" style="position:relative;width:360px;height:640px;background:#fff">
        <div style="position:absolute;left:24px;top:220px;width:312px;height:28px;background:rgb(16,24,40)"></div></div></body>`,
    );
    const r = await cli(["compare", "--url", pathToFileURL(page).href, "--selector", "#card"], bridge);
    expect(r.err).toBe("");
    expect(r.out).toContain("SVG export rendered in Chromium");
    expect(r.out).toContain("design \"Product card\" #13:1 360×640 at 2x = 720×1280px");
    expect(r.out).toContain("visually matching");
  }, 60_000);
});

describe("bridge roles", () => {
  it("hub-only fails when the port is taken; peer-only fails without a hub", async () => {
    const port = 49000 + Math.floor(Math.random() * 1000);
    await expect(new Bridge({ port, role: "peer" }).start()).rejects.toThrow(/No Figkit hub/);
    const hub = new Bridge({ port, role: "hub" });
    await hub.start();
    try {
      await expect(new Bridge({ port, role: "hub" }).start()).rejects.toThrow(/in use/);
    } finally {
      await hub.close();
    }
  });
});

describe("image fills: pattern tiles and hashless images", () => {
  it("exports pattern tiles and renders hashless image layers, and names them in the design", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const tileHash = "tile1234567890abcd";
    f.image(tileHash, 400, 300);
    const dot = f.node({ type: "FRAME", name: "Dot tile", w: 12, h: 12, children: [{ type: "VECTOR", w: 8, h: 8, x: 2, y: 2, fills: [solid("#000000")] }] });
    const screen = f.node({
      type: "FRAME",
      name: "Screen",
      w: 300,
      h: 200,
      children: [
        { type: "RECTANGLE", name: "Wallpaper", w: 300, h: 100, fills: [{ type: "IMAGE", visible: true, imageHash: tileHash, scaleMode: "TILE", scalingFactor: 0.5 }] },
        {
          type: "RECTANGLE",
          name: "Dots",
          w: 300,
          h: 50,
          y: 100,
          fills: [{ type: "PATTERN", visible: true, sourceNodeId: dot.id, tileType: "RECTANGULAR", scalingFactor: 2, horizontalAlignment: "CENTER" }],
        },
        {
          type: "RECTANGLE",
          name: "Ghost",
          w: 100,
          h: 50,
          y: 150,
          opacity: 0.5,
          rotation: 30,
          strokes: [solid("#000000")],
          strokeWeight: 2,
          effects: [{ type: "DROP_SHADOW", visible: true, color: { r: 0, g: 0, b: 0, a: 0.2 }, offset: { x: 0, y: 2 }, radius: 4, spread: 0, blendMode: "NORMAL" }],
          fills: [{ type: "IMAGE", visible: true, imageHash: null, scaleMode: "CROP", imageTransform: [[0.5, 0, 0.1], [0, 0.5, 0.1]] }],
        },
      ],
    });
    const [wallpaper, , ghost] = screen.children;
    const ws = await connectFakePlugin({ port, file: f, fileName: "Fills", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = path.join(await mkdtemp(path.join(tmpdir(), "figkit-fills-")), "assets");
      const r = await cli(["design", "-d", dir], hub);
      expect(r.code).toBe(0);
      expect((await readdir(dir)).sort()).toEqual(["dot-tile.png", "ghost.png", "wallpaper.png"]);
      const lineOf = (start: string) => r.out.split("\n").find((l) => l.includes(start)) ?? "";
      expect(lineOf('img "Wallpaper"')).toContain(`src:${dir}/wallpaper.png tile×0.5 400×300px`);
      expect(lineOf('rect "Dots"')).toContain(`bg:pattern(${dir}/dot-tile.png 12×12px ×2 pos:center)`);
      // The whole layer is rendered into ghost.png: its crop, border, shadow and opacity are already in the image.
      const ghostLine = lineOf('img "Ghost"');
      expect(ghostLine).toContain(`src:${dir}/ghost.png`);
      expect(ghostLine).not.toMatch(/crop|tile|rotate|filter|border|shadow|opacity/);
      expect(r.out).toContain(`assets: 3 files in ${dir}/, named by src: on each layer`);

      const out2 = path.join(await mkdtemp(path.join(tmpdir(), "figkit-fills-json-")), "assets");
      const a = await cli(["assets", "-d", out2], hub);
      expect(a.code).toBe(0);
      expect(a.out).toContain(`wallpaper.png ← src:tile123456 "Wallpaper" #${wallpaper.id} 400×300px original`);
      expect(a.out).toContain(`dot-tile.png ← pattern "Dot tile" #${dot.id} 12×12`);
      expect(a.out).toContain(`ghost.png ← png "Ghost" #${ghost.id} 100×50 (the layer rendered: its image fill has no image file)`);
      const j = await cli(["assets", "-d", out2, "--json"], hub);
      expect(j.code).toBe(0);
      const data = JSON.parse(j.out);
      expect(Object.keys(data.byPattern)).toEqual([dot.id]);
      expect(Object.keys(data.byNodeImage)).toEqual([ghost.id]);
      expect(data.files.find((x: any) => x.kind === "pattern")).toMatchObject({
        name: "dot-tile.png",
        layerId: screen.children[1].id,
        sourceId: dot.id,
      });
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("exports no pattern for paints the design does not print (opacity 0, lower strokes, image strokes)", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const dot = f.node({ type: "RECTANGLE", name: "Dot tile", w: 12, h: 12 });
    const screen = f.node({
      type: "FRAME",
      name: "Screen",
      w: 200,
      h: 100,
      children: [
        { type: "RECTANGLE", name: "Framed", w: 40, h: 40, strokes: [{ type: "IMAGE", visible: true, imageHash: null, scaleMode: "FILL" }], strokeWeight: 1 },
        { type: "RECTANGLE", name: "Ghost dots", w: 40, h: 40, fills: [{ type: "PATTERN", visible: true, opacity: 0, sourceNodeId: dot.id }] },
        { type: "RECTANGLE", name: "Double", w: 40, h: 40, strokes: [{ type: "PATTERN", visible: true, sourceNodeId: dot.id }, solid("#000000")], strokeWeight: 1 },
      ],
    });
    const ws = await connectFakePlugin({ port, file: f, fileName: "Fills", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = path.join(await mkdtemp(path.join(tmpdir(), "figkit-fills-none-")), "assets");
      const a = await cli(["assets", "-d", dir], hub);
      expect(a.code).toBe(0);
      expect(await readdir(dir)).toEqual([]);
      expect(a.out).toContain("No vector graphics, image fills or pattern tiles");
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("exports a pattern tile through renderNode when the snapshot lacks its source entry, and fails clearly when it is gone", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const screen = f.node({
      type: "FRAME",
      name: "Screen",
      w: 200,
      h: 100,
      children: [
        { type: "RECTANGLE", name: "Dot tile", w: 12, h: 12 },
        { type: "RECTANGLE", name: "Dots", w: 80, h: 40, fills: [{ type: "PATTERN", visible: true, sourceNodeId: "" }] },
        { type: "RECTANGLE", name: "Broken", w: 80, h: 40, fills: [{ type: "PATTERN", visible: true, sourceNodeId: "99:99" }] },
      ],
    });
    const [dot, dots, broken] = screen.children;
    dots.fills[0].sourceNodeId = dot.id;
    // The source node is in the tree (so its size is known) but getNodeByIdAsync cannot resolve it:
    // patternSources has no entry, and the tile must still be rendered through renderNode.
    const orig = f.api.getNodeByIdAsync.bind(f.api);
    f.api.getNodeByIdAsync = async (id: string) => (id === dot.id ? null : orig(id));
    const ws = await connectFakePlugin({ port, file: f, fileName: "Fills", selection: [screen.id] });
    try {
      await hub.waitForPlugin(2000);
      const dir = path.join(await mkdtemp(path.join(tmpdir(), "figkit-fills-missing-")), "assets");
      const a = await cli(["assets", "-d", dir], hub);
      expect(a.code).toBe(0);
      // Without patternSources the tile is named after the layer using it.
      expect(await readdir(dir)).toEqual(["dots.png"]);
      expect(a.out).toContain(`dots.png ← pattern "Dots" #${dot.id} 12×12`);
      expect(a.out).toContain(`failed pattern "Broken" #99:99 (used by #${broken.id}): the source node is not in the file (deleted or on an unloaded page)`);
    } finally {
      ws.close();
      await hub.close();
    }
  });
});

describe("assets --project", () => {
  it("reuses the project's own icons with --project and turns it off with none", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const f = new FakeFile();
    const glyph = f.node({ type: "VECTOR", name: "Glyph", w: 16, h: 16, fills: [solid("#000000")] });
    const ws = await connectFakePlugin({ port, file: f, fileName: "Icons", selection: [glyph.id] });
    const root = await mkdtemp(path.join(tmpdir(), "figkit-project-"));
    try {
      await hub.waitForPlugin(2000);
      await mkdir(path.join(root, "icons"), { recursive: true });
      await writeFile(path.join(root, "icons/glass.svg"), '<svg viewBox="0 0 24 24" fill="none"><path d="M0 0H1.5V1.5Z" stroke="currentColor"/></svg>');
      const dir = path.join(root, "assets");
      const r = await cli(["assets", "-d", dir, "--project", root], hub);
      expect(r.code).toBe(0);
      expect(existsSync(dir) ? await readdir(dir) : []).toEqual([]);
      expect(r.out).toContain("the project's own icon: not written");
      const dir2 = path.join(root, "assets2");
      const off = await cli(["assets", "-d", dir2, "--project", "none"], hub);
      expect(off.code).toBe(0);
      expect(await readdir(dir2)).toEqual(["glyph.svg"]);
      expect(off.out).not.toContain("the project's own icon");
    } finally {
      ws.close();
      await hub.close();
    }
  });
});

describe("diff baseline target fallback", () => {
  it("uses the baseline target when nothing is selected", async () => {
    const port = 47000 + Math.floor(Math.random() * 2000);
    const hub = new Bridge({ port });
    await hub.start();
    const scene = productCard();
    const ws = await connectFakePlugin({ port, file: scene.f, fileName: "Shop", selection: [] });
    try {
      await hub.waitForPlugin(2000);
      const base = path.join(await mkdtemp(path.join(tmpdir(), "figkit-diff-")), "base.json");
      const saved = await cli(["design", scene.card.id, "--save", base, "--project", "none"], hub);
      expect(saved.code).toBe(0);
      const r = await cli(["diff", "--base", base], hub);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/^diff: Shop › Home #13:1/);
      expect(r.out).toContain("no changes");
    } finally {
      ws.close();
      await hub.close();
    }
  });
});
