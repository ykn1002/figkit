import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { Bridge, readWriteToken, writeTokenFile, WRITE_TOKEN_ERROR } from "../src/bridge/hub";
import { runCli } from "../src/cli";
import { ApplyValidationError, formatApplyResult, prepareApply } from "../src/tools/apply";
import { FakeFile } from "./fake-figma";
import { connectFakePlugin } from "./fake-plugin";
import { freePort } from "./ports";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

async function hubAt(p: number): Promise<Bridge> {
  const b = new Bridge({ port: p });
  open.push(b);
  await b.start();
  return b;
}

async function cli(args: string[], bridge: Bridge, stdin?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), bridge, stdin });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function scene() {
  const f = new FakeFile();
  const page = f.currentPage;
  return { f, page };
}

async function waitPlugins(bridge: Bridge, n: number) {
  for (let i = 0; i < 80 && bridge.list().length < n; i++) await new Promise((r) => setTimeout(r, 25));
}

describe("apply local validation", () => {
  const bad = (ops: unknown[], re: RegExp) => {
    expect(() => prepareApply(JSON.stringify({ ops }))).toThrow(ApplyValidationError);
    expect(() => prepareApply(JSON.stringify({ ops }))).toThrow(re);
  };

  it("rejects malformed JSON and a missing ops array", () => {
    expect(() => prepareApply("{")).toThrow(/Invalid JSON/);
    expect(() => prepareApply("[]")).toThrow(/ops/);
    expect(() => prepareApply("{}")).toThrow(/ops/);
  });

  it("rejects unknown ops, fields, types and bad refs", () => {
    bad([{ op: "nope" }], /unsupported op/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", bogus: 1 }], /unknown field "bogus"/);
    bad([{ op: "createNode", type: "NOT_A_NODE", parent: "page:Home" }], /type must be one of/);
    bad([{ op: "createNode", type: "FRAME", parent: "$missing" }], /not defined by an earlier op/);
    bad([
      { op: "createNode", type: "FRAME", parent: "page:Home", ref: "a" },
      { op: "createNode", type: "FRAME", parent: "page:Home", ref: "a" },
    ], /duplicate ref/);
    bad([{ op: "update", id: "$later" }, { op: "createNode", type: "FRAME", parent: "page:Home", ref: "later" }], /not defined by an earlier op/);
    bad([{ op: "createNode", type: "RECTANGLE", parent: "page:Home", characters: "x" }], /only valid for TEXT/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", ref: "x" }, { op: "update", id: "$x", ref: "y" }], /"ref" is not supported on update/);
    bad([{ op: "deleteNode", ids: [] }], /non-empty/);
    bad([{ op: "select" }], /must be an array/);
  });

  it("validates colours, numbers, text runs and ranges", () => {
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", fills: [{ type: "SOLID", color: "red" }] }], /#rrggbb/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", opacity: 1.5 }], /<= 1/);
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", width: -1 }], />= 0/);
    bad([{ op: "setText", id: "1:1", text: "a", runs: [{ text: "a" }] }], /either text or runs/);
    bad([{ op: "setText", id: "1:1", text: "abc", rangeStyles: [{ start: 0, end: 4, fontSize: 12 }] }], /exceeds the text length/);
    bad([{ op: "setText", id: "1:1", rangeStyles: [{ start: 2, end: 2, fontSize: 12 }] }], /0 <= start < end/);
    bad([{ op: "setText", id: "1:1", text: "a", rangeStyles: [{ start: 0, end: 1, bogus: 1 }] }], /unknown field "bogus"/);
    bad([{ op: "setText", id: "1:1", runs: [{ text: "a", fontWeight: 700 }] }], /unknown field "fontWeight"/);
  });

  it("normalises hex colours to 0–1 channels and keeps Figma paint fields", () => {
    expect(() => prepareApply(JSON.stringify({ ops: [{ op: "createNode", type: "RECTANGLE", parent: "page:Home", fills: [{ type: "SOLID", color: "#fff" }] }] }))).toThrow(/#rrggbb/);
    const ok = prepareApply(
      JSON.stringify({
        ops: [
          {
            op: "createNode",
            type: "RECTANGLE",
            parent: "page:Home",
            fills: [
              { type: "SOLID", color: "#ff8000" },
              { type: "SOLID", color: "#00000080" },
              { type: "GRADIENT_LINEAR", stops: [{ position: 0, color: "#ffffff" }, { position: 1, color: "#00000000" }] },
            ],
            effects: [{ type: "DROP_SHADOW", color: "#00000033", offset: { x: 0, y: 4 }, radius: 8 }],
          },
        ],
      }),
    );
    const fills = (ok[0] as any).fills;
    expect(fills[0].color).toEqual({ r: 1, g: 128 / 255, b: 0 });
    expect(fills[1].opacity).toBeCloseTo(128 / 255);
    expect(fills[2].gradientStops[0].color).toEqual({ r: 1, g: 1, b: 1, a: 1 });
    expect(fills[2].gradientStops[1].color.a).toBe(0);
    expect((ok[0] as any).effects[0].color.a).toBeCloseTo(0x33 / 255);
  });

  it("normalises colours on paints that carry a variable binding", () => {
    const ok = prepareApply(
      JSON.stringify({
        ops: [
          { op: "createCollection", ref: "c", name: "C" },
          { op: "createVariable", ref: "v", collection: "$c", name: "v", type: "COLOR", values: { default: "#ffffff" } },
          {
            op: "createNode",
            type: "FRAME",
            parent: "page:Home",
            fills: [
              { type: "SOLID", color: "#ff0000", variable: "$v" },
              { type: "SOLID", color: "#00ff00", variable: null },
              { variable: "$v" },
            ],
          },
        ],
      }),
    );
    const fills = (ok[2] as any).fills;
    expect(fills[0].color).toEqual({ r: 1, g: 0, b: 0 });
    expect(fills[0].variable).toBe("$v");
    expect(fills[1].color).toEqual({ r: 0, g: 1, b: 0 });
    expect(fills[1].variable).toBeNull();
    expect(fills[2]).toEqual({ variable: "$v" });
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", fills: [{ type: "GRADIENT_LINEAR", variable: "someVar" }] }], /only supported on SOLID/);
  });

  it("accepts string gridAutoTracks and validates component property defaults", () => {
    const ok = prepareApply(
      JSON.stringify({ ops: [{ op: "createNode", type: "FRAME", parent: "page:Home", layoutMode: "GRID", gridAutoTracks: "ROWS" }] }),
    );
    expect((ok[0] as any).gridAutoTracks).toBe("ROWS");
    bad([{ op: "createNode", type: "FRAME", parent: "page:Home", layoutMode: "GRID", gridAutoTracks: "COLS" }], /gridAutoTracks must be one of/);
    bad([{ op: "addComponentProperty", id: "1:1", name: "x", type: "VARIANT", defaultValue: "A" }], /not supported for type VARIANT/);
    bad([{ op: "addComponentProperty", id: "1:1", name: "x", type: "TEXT" }], /defaultValue is required/);
    bad([{ op: "addComponentProperty", id: "1:1", name: "x", type: "BOOLEAN", defaultValue: "yes" }], /true or false/);
  });

  it("reports the original op count when a batch stops early", () => {
    const out = formatApplyResult(
      {
        ok: false,
        dryRun: false,
        applied: 1,
        results: [
          { index: 0, op: "createNode", ok: true },
          { index: 1, op: "update", ok: false, error: "boom" },
        ],
        warnings: [],
      },
      "F",
      5,
    );
    expect(out).toMatch(/Apply failed in "F": 1 of 5 op\(s\) applied\./);
  });

  it("exits 2 without touching the hub on invalid input", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const r = await cli(["apply", "-"], hub, '{"ops":[{"op":"nope"}]}');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/unsupported op/);
    const missing = await cli(["apply", "/nonexistent/figkit-ops.json"], hub);
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/Cannot read/);
    const none = await cli(["apply"], hub);
    expect(none.code).toBe(2);
  });
});

describe("apply auth and capability negotiation", () => {
  it("writes the token file with 0600 permissions and rejects missing/wrong tokens", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f, page } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop" });
    open.push({ close: () => plugin.close() });
    const file = writeTokenFile(p);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = readWriteToken(p);
    expect(token).toBeTruthy();

    const peer = new Bridge({ port: p });
    open.push(peer);
    await peer.start();
    const ops = [{ op: "createNode", type: "FRAME", parent: `page:${page.name}`, name: "Nope" }];
    await expect(peer.request("apply", { ops })).rejects.toThrow(WRITE_TOKEN_ERROR);
    await expect(peer.request("apply", { ops }, undefined, { token: "wrong" })).rejects.toThrow(WRITE_TOKEN_ERROR);
    await expect(hub.request("apply", { ops })).rejects.toThrow(WRITE_TOKEN_ERROR);
    expect(f.nodes.size).toBe(1);
  });

  it("forwards apply without the token and records the undo step", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f, page } = scene();
    const seen: any[] = [];
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop", onMessage: (m) => seen.push(m) });
    open.push({ close: () => plugin.close() });
    const peer = new Bridge({ port: p });
    open.push(peer);
    await peer.start();
    expect(peer.hubWrite).toBe(true);
    const token = readWriteToken(p)!;
    const res = await peer.request(
      "apply",
      { ops: [{ op: "createNode", type: "FRAME", parent: `page:${page.name}`, name: "Hero" }] },
      undefined,
      { token },
    );
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(1);
    expect(f.commits).toBe(1);
    const req = seen.find((m) => m.t === "req" && m.method === "apply");
    expect(req).toBeTruthy();
    expect(req.token).toBeUndefined();
  });

  it("rejects plugins that do not advertise write", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Old", write: false, pluginVersion: "0.3.12" });
    open.push({ close: () => plugin.close() });
    const token = readWriteToken(p)!;
    await expect(hub.request("apply", { ops: [] }, undefined, { token })).rejects.toThrow(/cannot write/);
  });

  it("requires --file when several files are connected", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const a = scene();
    const b = scene();
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "File A" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "File B" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    await waitPlugins(hub, 2);
    const token = readWriteToken(p)!;
    const ops = [{ op: "createNode", type: "FRAME", parent: `page:${a.page.name}`, name: "X" }];
    await expect(hub.request("apply", { ops }, undefined, { token })).rejects.toThrow(/Multiple Figma files/);
    const res = await hub.request("apply", { ops }, "File B", { token });
    expect(res.ok).toBe(true);
    expect(a.f.nodes.size).toBe(1);
    expect(b.f.nodes.size).toBe(2);
  });

  it("does not fall back to the only plugin when --file does not match", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f, page } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    const token = readWriteToken(p)!;
    const ops = [{ op: "createNode", type: "FRAME", parent: `page:${page.name}`, name: "X" }];
    await expect(hub.request("apply", { ops }, "Other File", { token })).rejects.toThrow(/No connected Figma file matches/);
    expect(f.nodes.size).toBe(1);
    const ok = await hub.request("apply", { ops }, "Memo", { token });
    expect(ok.ok).toBe(true);
    expect(f.nodes.size).toBe(2);
  });

  it("rejects ambiguous --file substring matches for writes", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const a = scene();
    const b = scene();
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "Memo Light" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "Memo Dark" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    await waitPlugins(hub, 2);
    const token = readWriteToken(p)!;
    const ops = [{ op: "createNode", type: "FRAME", parent: `page:${a.page.name}`, name: "X" }];
    await expect(hub.request("apply", { ops }, "memo", { token })).rejects.toThrow(/Multiple connected Figma files match "memo"/);
    expect(a.f.nodes.size).toBe(1);
    expect(b.f.nodes.size).toBe(1);
    const res = await hub.request("apply", { ops }, "Memo Light", { token });
    expect(res.ok).toBe(true);
    expect(a.f.nodes.size).toBe(2);
    expect(b.f.nodes.size).toBe(1);
  });

  it("refuses an old hub that did not declare write support", async () => {
    const p = await freePort();
    const wss = new WebSocketServer({ port: p, host: "127.0.0.1" });
    open.push({
      close: () =>
        new Promise<void>((r) => {
          for (const c of wss.clients) c.terminate();
          wss.close(() => r());
        }),
    });
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data));
        if (msg.t === "hello") ws.send(JSON.stringify({ t: "welcome", role: "peer", conn: "x", serverVersion: "0.3.12" }));
      });
    });
    const peer = new Bridge({ port: p, role: "peer" });
    open.push(peer);
    await peer.start();
    expect(peer.hubWrite).toBe(false);
    await expect(peer.request("apply", { ops: [] }, undefined, { token: "x" })).rejects.toThrow(/does not support writing/);
  });
});

describe("apply ops end to end", () => {
  it("creates nodes, updates, sets rich text, selects, and commits one undo", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f, page } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    const ops = [
      {
        op: "createNode",
        ref: "hero",
        type: "FRAME",
        parent: "page:Home",
        name: "图文卡片",
        x: 0,
        y: 0,
        width: 353,
        height: 150,
        radius: 16,
        layoutMode: "VERTICAL",
        itemSpacing: 12,
        padding: 16,
        fills: [{ type: "SOLID", color: "#ffffff" }],
      },
      {
        op: "createNode",
        ref: "label",
        type: "TEXT",
        parent: "$hero",
        name: "Label",
        characters: "Hello",
        fontSize: 18,
        fills: [{ type: "SOLID", color: "#333333" }],
      },
      {
        op: "setText",
        id: "$label",
        runs: [
          { text: "剩余次数：", fontSize: 12, fills: [{ type: "SOLID", color: "#999999" }] },
          { text: "8次", fontSize: 12, fills: [{ type: "SOLID", color: "#333333" }] },
        ],
        textAlignHorizontal: "CENTER",
      },
      { op: "update", id: "$hero", opacity: 0.9, cornerRadius: 20, minWidth: 100 },
      { op: "select", ids: ["$label"] },
    ];
    const r = await cli(["apply", "-", "--json"], hub, JSON.stringify({ ops }));
    expect(r.code).toBe(0);
    const res = JSON.parse(r.out);
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(5);
    expect(res.results[0].ref).toBe("hero");
    expect(res.results[0].id).toBeTruthy();
    const hero = f.nodes.get(res.results[0].id);
    const label = f.nodes.get(res.results[1].id);
    expect(hero.parent).toBe(page);
    expect(hero.children).toContain(label);
    expect(hero.width).toBe(353);
    expect(hero.height).toBe(150);
    expect(hero.layoutMode).toBe("VERTICAL");
    expect(hero.itemSpacing).toBe(12);
    expect(hero.paddingTop).toBe(16);
    expect(hero.cornerRadius).toBe(20);
    expect(hero.opacity).toBe(0.9);
    expect(hero.minWidth).toBe(100);
    expect(hero.fills[0].color).toEqual({ r: 1, g: 1, b: 1 });
    expect(label.characters).toBe("剩余次数：8次");
    expect(label.textAlignHorizontal).toBe("CENTER");
    expect(label._rangeCalls.some((c: any) => c.field === "fills" && c.start === 0 && c.end === 5)).toBe(true);
    expect(label._rangeCalls.some((c: any) => c.field === "fontSize" && c.start === 5 && c.end === 7 && c.value === 12)).toBe(true);
    expect(page.selection).toEqual([label]);
    expect(f.commits).toBe(1);
  });

  it("dry-run validates without writing or committing", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    const ops = [{ op: "createNode", ref: "a", type: "FRAME", parent: "page:Home", name: "Dry" }];
    const r = await cli(["apply", "-", "--dry-run"], hub, JSON.stringify({ ops }));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Dry run: 1 op\(s\) validated/);
    expect(f.nodes.size).toBe(1);
    expect(f.commits).toBe(0);
  });

  it("reports preflight errors and writes nothing", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    const ops = [
      { op: "createNode", type: "FRAME", parent: "page:Home", name: "Would be created" },
      { op: "update", id: "99:99", name: "Missing" },
    ];
    const r = await cli(["apply", "-", "--json"], hub, JSON.stringify({ ops }));
    expect(r.code).toBe(1);
    const res = JSON.parse(r.out);
    expect(res.ok).toBe(false);
    expect(res.preflight[0].index).toBe(1);
    expect(res.preflight[0].error).toMatch(/not found/);
    expect(f.nodes.size).toBe(1);
    expect(f.commits).toBe(0);
  });

  it("stops at the first failed op, or continues with --continue", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    // A runtime failure after preflight: delete the node, then update the ref.
    const failOps = [
      { op: "createNode", ref: "hero", type: "FRAME", parent: "page:Home", name: "Hero" },
      { op: "deleteNode", ids: ["$hero"] },
      { op: "update", id: "$hero", locked: true },
      { op: "createNode", type: "FRAME", parent: "page:Home", name: "After" },
    ];
    const stop = await cli(["apply", "-", "--json"], hub, JSON.stringify({ ops: failOps }));
    expect(stop.code).toBe(1);
    const stopRes = JSON.parse(stop.out);
    expect(stopRes.applied).toBe(2);
    expect(stopRes.results.length).toBe(3);
    expect(stopRes.results[2].ok).toBe(false);
    expect(stopRes.results[2].error).toMatch(/no longer exists/);
    expect([...f.nodes.values()].some((n) => n.name === "After")).toBe(false);
    expect(f.commits).toBe(1);

    const cont = await cli(["apply", "-", "--json", "--continue"], hub, JSON.stringify({ ops: failOps }));
    expect(cont.code).toBe(1);
    const contRes = JSON.parse(cont.out);
    expect(contRes.applied).toBe(3);
    expect(contRes.results.length).toBe(4);
    expect(contRes.results[2].ok).toBe(false);
    expect(contRes.results[3].ok).toBe(true);
    expect([...f.nodes.values()].some((n) => n.name === "After")).toBe(true);
    expect(f.commits).toBe(2);
  });

  it("deletes nodes and updates a page name", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f, page } = scene();
    const child = f.node({ type: "RECTANGLE", name: "R", w: 10, h: 10 }, page);
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Memo" });
    open.push({ close: () => plugin.close() });
    const ops = [
      { op: "update", id: page.id, name: "Renamed", backgrounds: [{ type: "SOLID", color: "#f5f5f5" }] },
      { op: "deleteNode", ids: [child.id] },
    ];
    const r = await cli(["apply", "-", "--json"], hub, JSON.stringify({ ops }));
    expect(r.code).toBe(0);
    expect(page.name).toBe("Renamed");
    expect(page.backgrounds[0].color).toEqual({ r: 245 / 255, g: 245 / 255, b: 245 / 255 });
    expect(f.nodes.has(child.id)).toBe(false);
    expect(f.commits).toBe(1);
  });

  it("returns exit 1 with a clear error for an old plugin", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const { f } = scene();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Old", write: false, pluginVersion: "0.3.12" });
    open.push({ close: () => plugin.close() });
    const r = await cli(["apply", "-"], hub, JSON.stringify({ ops: [{ op: "select", ids: [] }] }));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/cannot write/);
  });

  it("reads ops from a file and passes --file to pick the target", async () => {
    const p = await freePort();
    const hub = await hubAt(p);
    const a = scene();
    const b = scene();
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "File A" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "File B" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    await waitPlugins(hub, 2);
    const dir = mkdtempSync(path.join(tmpdir(), "figkit-apply-"));
    const file = path.join(dir, "ops.json");
    writeFileSync(file, JSON.stringify({ ops: [{ op: "createNode", type: "FRAME", parent: "page:Home", name: "From file" }] }));
    const noFile = await cli(["apply", file], hub);
    expect(noFile.code).toBe(1);
    expect(noFile.err).toMatch(/Multiple Figma files/);
    const r = await cli(["apply", file, "--file", "File B"], hub);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Applied 1 of 1 op\(s\) in "File B"\./);
    expect(a.f.nodes.size).toBe(1);
    expect([...b.f.nodes.values()].some((n) => n.name === "From file")).toBe(true);
  });
});
