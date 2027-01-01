import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { snapshot } from "../plugin/src/extract";
import { readBaseline, writeBaseline } from "../src/tools/baseline";
import { FakeFile, solid } from "./fake-figma";

describe("baseline files", () => {
  it("writes gzip-compressed baselines, reads plain ones and validates the shape", async () => {
    const f = new FakeFile();
    const frame = f.node({ type: "FRAME", name: "Card", w: 10, h: 10, fills: [solid("#ffffff")] });
    const snap = await snapshot(f.api, [frame], { ids: [frame.id] }, { fileName: "Shop", pageName: "Home" });
    const dir = await mkdtemp(path.join(tmpdir(), "figkit-base-"));
    const file = path.join(dir, "base.json");
    await writeBaseline(file, snap, { depth: 2, allComponents: true });
    const raw = await readFile(file);
    expect(raw[0]).toBe(0x1f);
    expect(raw[1]).toBe(0x8b);
    const loaded = await readBaseline(file);
    expect(loaded.params).toEqual({ depth: 2, allComponents: true });
    expect(loaded.snapshot.roots[0]!.id).toBe(frame.id);

    // Plain JSON baselines (from before compression) still load; invalid params are dropped.
    const plain = path.join(dir, "plain.json");
    await writeFile(plain, JSON.stringify({ version: 1, savedAt: "now", params: { includeHidden: "yes" }, snapshot: snap }));
    expect((await readBaseline(plain)).params).toEqual({});

    const bad = path.join(dir, "bad.json");
    await writeFile(bad, JSON.stringify({ version: 1, snapshot: { roots: [] } }));
    await expect(readBaseline(bad)).rejects.toThrow(/not a valid Figkit baseline file/);

    const corrupt = path.join(dir, "corrupt.json");
    await writeFile(corrupt, Buffer.from([0x1f, 0x8b, 0, 0]));
    await expect(readBaseline(corrupt)).rejects.toThrow(/could not be decompressed/);
  });
});
