import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { allowedOrigin, Bridge } from "../src/bridge/hub";
import { Figkit } from "../src/tools/ops";
import { connectFakePlugin } from "./fake-plugin";
import { productCard } from "./scenes";
import { freePort } from "./ports";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

function bridge(p: number): Bridge {
  const b = new Bridge({ port: p });
  open.push(b);
  return b;
}

describe("origin policy", () => {
  it("lets Figma origins in as plugins, Node clients as peers, and nothing else", () => {
    expect(allowedOrigin("null")).toBe("plugin");
    expect(allowedOrigin("https://www.figma.com")).toBe("plugin");
    expect(allowedOrigin(undefined)).toBe("peer");
    expect(allowedOrigin("https://evil.example")).toBe(false);
    expect(allowedOrigin("https://figma.com.evil.example")).toBe(false);
    expect(allowedOrigin("http://www.figma.com")).toBe(false);
  });

  it("closes a browser page connection from another origin", async () => {
    const p = await freePort();
    await bridge(p).start();
    const ws = new WebSocket(`ws://127.0.0.1:${p}`, { origin: "https://evil.example" });
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(1008);
  });
});

describe("hub and peers", () => {
  it("first process is the hub, the second a peer; both reach the plugin", async () => {
    const p = await freePort();
    const hub = bridge(p);
    const peer = bridge(p);
    await hub.start();
    await peer.start();
    expect(hub.mode).toBe("hub");
    expect(peer.mode).toBe("peer");

    const { f, card } = productCard();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop", selection: [card.id] });
    open.push({ close: () => plugin.close() });
    expect(await peer.waitForPlugin(2000)).toBe(true);
    expect(peer.list()[0]!.fileName).toBe("Shop");

    const viaHub = await hub.request("snapshot", { ids: [card.id], depth: 0 });
    const viaPeer = await peer.request("snapshot", { ids: [card.id], depth: 0 });
    expect(viaHub.roots[0]!.name).toBe("Product card");
    expect(viaPeer.roots[0]!.name).toBe("Product card");
  });

  it("a peer takes over when the hub exits, and the plugin can reconnect to it", async () => {
    const p = await freePort();
    const hub = new Bridge({ port: p });
    const peer = bridge(p);
    await hub.start();
    await peer.start();
    await hub.close();
    // The peer notices the closed socket and re-elects itself.
    for (let i = 0; i < 50 && peer.mode !== "hub"; i++) await new Promise((r) => setTimeout(r, 50));
    expect(peer.mode).toBe("hub");
    const { f, card } = productCard();
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop", selection: [card.id] });
    open.push({ close: () => plugin.close() });
    const snap = await peer.request("snapshot", { ids: [card.id], depth: 0 });
    expect(snap.roots[0]!.id).toBe(card.id);
  });

  it("routes by file name when several files are open", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const a = productCard();
    const b = productCard();
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "App", fileKey: "KEY_A" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "Marketing site", fileKey: "KEY_B" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    expect(hub.pick("marketing").fileName).toBe("Marketing site");
    expect(hub.pick("KEY_A").fileName).toBe("App");
    expect(() => hub.pick("nope")).toThrow(/No connected Figma file matches/);
  });

  it("finds the file a link points into when plugins can't see their file keys", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const a = productCard();
    const b = productCard();
    b.f.node({ type: "FRAME", name: "Only in B", id: "900:1" } as any);
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "App" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "Marketing site" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    const figkit = new Figkit(hub);
    const fileOf = async (url: string) => hub.pick((await figkit.resolve(url, undefined)).file).fileName;
    // The file name in the link decides, though both files have the node.
    expect(await fileOf("https://www.figma.com/design/KEY/App?node-id=1-1")).toBe("App");
    expect(await fileOf("https://www.figma.com/design/KEY/Marketing-site?node-id=1-1")).toBe("Marketing site");
    // A renamed file: the one that has the node.
    expect(await fileOf("https://www.figma.com/design/KEY/Old-name?node-id=900-1")).toBe("Marketing site");
  });

  it("updates a plugin's file key from state messages and routes links by it", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const a = productCard();
    const b = productCard();
    const pa = await connectFakePlugin({ port: p, file: a.f, fileName: "App" });
    const pb = await connectFakePlugin({ port: p, file: b.f, fileName: "Marketing" });
    open.push({ close: () => pa.close() }, { close: () => pb.close() });
    expect(hub.list().every((x) => !x.fileKey)).toBe(true);
    pa.send(JSON.stringify({ t: "state", pageId: "0:1", pageName: "Home", fileName: "App", fileKey: "KEY_A", selection: [] }));
    for (let i = 0; i < 40 && !hub.list().find((x) => x.fileName === "App")?.fileKey; i++) await new Promise((r) => setTimeout(r, 25));
    expect(hub.pick("KEY_A").fileName).toBe("App");
    const figkit = new Figkit(hub);
    const r = await figkit.resolve("https://www.figma.com/design/KEY_A/App?node-id=1-1", undefined);
    expect(hub.pick(r.file).fileName).toBe("App");
  });

  it("tells plugins how many peer processes are connected", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const { f, card } = productCard();
    const seen: any[] = [];
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop", selection: [card.id], onMessage: (m) => seen.push(m) });
    open.push({ close: () => plugin.close() });
    expect(seen.find((m) => m.t === "welcome")?.peers).toBe(0);
    const peer = bridge(p);
    await peer.start();
    for (let i = 0; i < 40 && !seen.some((m) => m.t === "peers" && m.count === 1); i++) await new Promise((r) => setTimeout(r, 25));
    expect(seen.some((m) => m.t === "peers" && m.count === 1)).toBe(true);
    await peer.close();
    for (let i = 0; i < 40 && !seen.some((m) => m.t === "peers" && m.count === 0); i++) await new Promise((r) => setTimeout(r, 25));
    expect(seen.some((m) => m.t === "peers" && m.count === 0)).toBe(true);
  });

  it("resolves waitForPlugins on an empty hub without waiting for the timeout", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const probe = new Bridge({ port: p, role: "peer", probe: true });
    open.push(probe);
    await probe.start();
    const started = Date.now();
    await probe.waitForPlugins(5_000);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(probe.list()).toEqual([]);
  });

  it("answers a probe peer without counting it or notifying plugins", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    const { f, card } = productCard();
    const seen: any[] = [];
    const plugin = await connectFakePlugin({ port: p, file: f, fileName: "Shop", selection: [card.id], onMessage: (m) => seen.push(m) });
    open.push({ close: () => plugin.close() });
    const probe = new Bridge({ port: p, role: "peer", probe: true });
    open.push(probe);
    await probe.start();
    await probe.waitForPlugin(500);
    expect(probe.list().map((x) => x.fileName)).toEqual(["Shop"]);
    await probe.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.some((m) => m.t === "peers")).toBe(false);
  });

  it("explains how to connect when no plugin is running", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    await expect(hub.request("ping", {})).rejects.toThrow(/Plugins → Development → Figkit/);
  });
});

describe("start()", () => {
  it("is idempotent: a hub never connects to itself as a peer", async () => {
    const p = await freePort();
    const hub = bridge(p);
    await hub.start();
    await hub.start();
    await Promise.all([hub.start(), hub.start()]);
    expect(hub.mode).toBe("hub");
    const peer = bridge(p);
    await peer.start();
    await peer.start();
    expect(peer.mode).toBe("peer");
  });
});
