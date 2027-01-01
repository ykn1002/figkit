import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge/hub";
import { runCli } from "../src/cli";
import { doctor, formatDoctor } from "../src/tools/doctor";
import { connectFakePlugin } from "./fake-plugin";
import { productCard } from "./scenes";

const open: { close(): unknown }[] = [];
let oldConfigHome: string | undefined;
beforeAll(async () => {
  oldConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = await mkdtemp(path.join(tmpdir(), "figkit-doctor-config-"));
});
afterAll(() => {
  if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfigHome;
});
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
  delete process.env.FIGMA_ACCESS_TOKEN;
});

function freePort(): Promise<number> {
  const s = net.createServer();
  return new Promise((resolve) => {
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function hub(port: number): Bridge {
  const b = new Bridge({ port });
  open.push(b);
  return b;
}

/** A package root whose plugin manifest and dist look built. */
async function builtRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "figkit-doctor-"));
  await mkdir(path.join(root, "plugin", "dist"), { recursive: true });
  await writeFile(path.join(root, "plugin", "manifest.json"), "{}");
  await writeFile(path.join(root, "plugin", "dist", "code.js"), "");
  await writeFile(path.join(root, "plugin", "dist", "ui.html"), "");
  return root;
}

describe("figkit doctor", () => {
  it("explains what to do when no hub is running", async () => {
    const port = await freePort();
    const report = await doctor({ port, root: await builtRoot(), detectFigma: () => false });
    expect(report.ok).toBe(false);
    expect(report.hub.running).toBe(false);
    expect(report.hub.portInUse).toBe(false);
    expect(report.checks.find((c) => c.id === "Hub")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "Plugin")?.detail).toContain("no Figma file is connected");
    const steps = report.nextSteps.join("\n");
    expect(steps).toContain("figkit status");
    expect(steps).toContain("Import plugin from manifest");
    expect(steps).toContain("Figma desktop");
    const text = formatDoctor(report);
    expect(text).toContain("Figkit doctor");
    expect(text).toContain("Next steps:");
  });

  it("reports a healthy connection with file key and versions", async () => {
    const port = 49100 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    const { f, card } = productCard();
    const plugin = await connectFakePlugin({ port, file: f, fileName: "Shop", fileKey: "KEY_SHOP", selection: [card.id] });
    open.push({ close: () => plugin.close() });
    const report = await doctor({ port, bridge: b, root: await builtRoot(), detectFigma: () => true });
    expect(report.ok).toBe(true);
    expect(report.hub.running).toBe(true);
    expect(report.plugin.connected[0]?.fileKey).toBe("KEY_SHOP");
    expect(report.plugin.warnings).toEqual([]);
    expect(report.checks.find((c) => c.id === "Plugin")?.detail).toContain("key KEY_SHOP");
    expect(report.nextSteps).toEqual([]);
    expect(formatDoctor(report)).toContain("Everything is connected.");
  });

  it("warns when the plugin is on another version", async () => {
    const port = 49500 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    const { f } = productCard();
    const plugin = await connectFakePlugin({ port, file: f, fileName: "Shop", pluginVersion: "0.0.1" });
    open.push({ close: () => plugin.close() });
    const report = await doctor({ port, bridge: b, root: await builtRoot(), detectFigma: () => true });
    expect(report.ok).toBe(false);
    expect(report.plugin.warnings[0]).toContain('plugin in "Shop" is version 0.0.1');
    expect(report.checks.find((c) => c.id === "Plugin")?.status).toBe("warn");
    expect(report.nextSteps.join("\n")).toContain("Close the Figkit plugin");
  });

  it("spots a port taken by another program", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const server = net.createServer((s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const report = await doctor({ port, root: await builtRoot(), detectFigma: () => undefined });
      expect(report.hub.running).toBe(false);
      expect(report.hub.portInUse).toBe(true);
      const check = report.checks.find((c) => c.id === "Hub");
      expect(check?.status).toBe("fail");
      expect(check?.detail).toContain("not a reachable Figkit hub");
      expect(report.nextSteps.join("\n")).toContain("FIGKIT_PORT");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports the comments token source and file permissions without the value", async () => {
    const port = 50900 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    process.env.FIGMA_ACCESS_TOKEN = "secret-token-value";
    const report = await doctor({ port, bridge: b, root: await builtRoot(), detectFigma: () => true });
    const check = report.checks.find((c) => c.id === "Comments token");
    expect(check?.status).toBe("ok");
    expect(check?.detail).toContain("environment variable FIGMA_ACCESS_TOKEN");
    expect(JSON.stringify(report)).not.toContain("secret-token-value");
  });

  it("probes a running hub as a probe peer and sees its plugins", async () => {
    const port = 50300 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    const { f } = productCard();
    const seen: any[] = [];
    const plugin = await connectFakePlugin({ port, file: f, fileName: "Shop", fileKey: "KEY_SHOP", onMessage: (m) => seen.push(m) });
    open.push({ close: () => plugin.close() });
    const report = await doctor({ port, root: await builtRoot(), detectFigma: () => true });
    expect(report.hub.running).toBe(true);
    expect(report.plugin.connected[0]?.fileKey).toBe("KEY_SHOP");
    expect(report.ok).toBe(true);
    expect(seen.some((m) => m.t === "peers")).toBe(false);
  });

  it("runs through the CLI with --json and status --verbose", async () => {
    const port = 49900 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    const { f } = productCard();
    const plugin = await connectFakePlugin({ port, file: f, fileName: "Shop", fileKey: "KEY_SHOP" });
    open.push({ close: () => plugin.close() });
    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), bridge: b });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const json = await run(["doctor", "--json"]);
    const report = JSON.parse(json.out);
    expect(json.code).toBe(report.ok ? 0 : 1);
    expect(report.plugin.connected[0].fileKey).toBe("KEY_SHOP");
    expect(report.hub.running).toBe(true);
    const verbose = await run(["status", "--verbose"]);
    expect(verbose.code).toBe(0);
    expect(verbose.out).toContain("Figkit doctor");
    expect(verbose.out).toContain("KEY_SHOP");
  });

  it("exits non-zero from doctor when no plugin is connected", async () => {
    const port = 50300 + Math.floor(Math.random() * 400);
    const b = hub(port);
    await b.start();
    const out: string[] = [];
    const code = await runCli(["doctor"], { out: (t) => out.push(t), err: () => {}, bridge: b });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("no Figma file is connected");
  });
});
