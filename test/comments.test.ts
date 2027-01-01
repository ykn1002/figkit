import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Bridge } from "../src/bridge/hub";
import { runCli } from "../src/cli";
import {
  buildThreads,
  commentsCachePath,
  fetchComments,
  figmaToken,
  figmaTokenStatus,
  filterComments,
  formatComments,
  type FigmaComment,
} from "../src/tools/comments";
import { Figkit } from "../src/tools/ops";
import { FakeFile } from "./fake-figma";
import { connectFakePlugin } from "./fake-plugin";

const comments: FigmaComment[] = [
  {
    id: "1",
    user: { handle: "alice" },
    created_at: "2026-01-01T10:00:00Z",
    message: "Fix spacing",
    client_meta: { node_id: "12:34", node_offset: { x: 10.4, y: 20.6 } },
  },
  {
    id: "2",
    parent_id: "1",
    user: { handle: "bob" },
    created_at: "2026-01-01T11:00:00Z",
    message: "Done\nline two",
  },
  {
    id: "3",
    user: { handle: "carol" },
    created_at: "2026-01-02T09:00:00Z",
    resolved_at: "2026-01-03T00:00:00Z",
    message: "Resolved thread",
    client_meta: { node_id: "99:1" },
  },
];

let oldConfigHome: string | undefined;
let oldCacheDir: string | undefined;
beforeAll(async () => {
  oldConfigHome = process.env.XDG_CONFIG_HOME;
  oldCacheDir = process.env.FIGKIT_CACHE_DIR;
  process.env.XDG_CONFIG_HOME = await mkdtemp(path.join(tmpdir(), "figkit-config-"));
  process.env.FIGKIT_CACHE_DIR = await mkdtemp(path.join(tmpdir(), "figkit-cache-"));
});

afterAll(() => {
  if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfigHome;
  if (oldCacheDir === undefined) delete process.env.FIGKIT_CACHE_DIR;
  else process.env.FIGKIT_CACHE_DIR = oldCacheDir;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const name of ["FIGMA_ACCESS_TOKEN", "FIGMA_API_KEY", "FIGMA_TOKEN", "FIGMA_PERSONAL_ACCESS_TOKEN", "FIGMA_OAUTH_TOKEN"]) delete process.env[name];
});

describe("comments", () => {
  it("formats threads, replies, resolved state and node locations", () => {
    const text = formatComments({ fileKey: "KEY", comments });
    expect(text).toContain("File KEY — 3 comments, 1 unresolved thread");
    expect(text).toContain("#1 alice 2026-01-01T10:00:00Z · node 12:34 @ 10,21");
    expect(text).toContain("  Fix spacing");
    expect(text).toContain("  #2 bob 2026-01-01T11:00:00Z");
    expect(text).toContain("    line two");
    expect(text).toContain("#3 carol 2026-01-02T09:00:00Z [resolved] · node 99:1");
    expect(formatComments({ fileKey: "KEY", comments: [] })).toBe("No comments on file KEY.");
  });

  it("filters threads by unresolved state and node id, keeping replies with their root", () => {
    expect(filterComments(comments, { unresolved: true }).map((c) => c.id)).toEqual(["1", "2"]);
    expect(filterComments(comments, { node: "12-34" }).map((c) => c.id)).toEqual(["1", "2"]);
    expect(filterComments(comments, { node: "99:1" }).map((c) => c.id)).toEqual(["3"]);
    expect(filterComments(comments, {})).toEqual(comments);
  });

  it("groups threads, shows reactions and reports token status without the value", async () => {
    const withReactions: FigmaComment[] = [
      { ...comments[0]!, reactions: [{ emoji: ":heart:" }, { emoji: ":heart:" }, { emoji: ":thumbsup:" }] },
      comments[1]!,
    ];
    const threads = buildThreads(withReactions);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.replies.map((r) => r.id)).toEqual(["2"]);
    const text = formatComments({ fileKey: "KEY", comments: withReactions });
    expect(text).toContain("[reactions: :heart: ×2 :thumbsup:]");

    const dir = await mkdtemp(path.join(tmpdir(), "figkit-token-status-"));
    await mkdir(path.join(dir, "figkit"), { recursive: true });
    const file = path.join(dir, "figkit", "config.env");
    await writeFile(file, "FIGMA_ACCESS_TOKEN=secret-from-file\n");
    await chmod(file, 0o644);
    const status = figmaTokenStatus({ XDG_CONFIG_HOME: dir });
    expect(status).toMatchObject({ found: true, source: "file", path: file, mode: 0o644 });
    expect(JSON.stringify(status)).not.toContain("secret-from-file");
    expect(figmaTokenStatus({ XDG_CONFIG_HOME: dir, FIGMA_ACCESS_TOKEN: "secret-env" })).toEqual({
      found: true,
      source: "env",
      name: "FIGMA_ACCESS_TOKEN",
    });
  });

  it("calls the Figma REST comments endpoint with the token and explains errors", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const okFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ comments }), { status: 200 });
    }) as unknown as typeof fetch;
    const got = await fetchComments("KEY", "secret-token", okFetch);
    expect(got).toHaveLength(3);
    expect(calls[0]!.url).toBe("https://api.figma.com/v1/files/KEY/comments");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-Figma-Token"]).toBe("secret-token");

    const limited = (async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } })) as unknown as typeof fetch;
    await expect(fetchComments("KEY", "secret-token", limited)).rejects.toThrow(/rate limit.*HTTP 429.*120.*Tier 2/);

    const denied = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    const err = await fetchComments("KEY", "secret-token", denied).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("rejected the token");
    expect((err as Error).message).not.toContain("secret-token");

    const missing = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(fetchComments("KEY", "secret-token", missing)).rejects.toThrow(/was not found/);
  });

  it("sends an OAuth token as Authorization: Bearer and redacts it from errors", async () => {
    const calls: { init?: RequestInit }[] = [];
    const okFetch = (async (_url: string, init?: RequestInit) => {
      calls.push({ init });
      return new Response(JSON.stringify({ comments }), { status: 200 });
    }) as unknown as typeof fetch;
    await fetchComments("KEY", "oauth-secret", okFetch, { oauth: true });
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer oauth-secret");
    expect(headers["X-Figma-Token"]).toBeUndefined();

    // A proxy echoing the token in an error page must not leak it.
    const echoing = (async () => new Response("Forbidden: Bearer oauth-secret rejected", { status: 403 })) as unknown as typeof fetch;
    const err = await fetchComments("KEY", "oauth-secret", echoing, { oauth: true }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("HTTP 403");
    expect((err as Error).message).toContain("[REDACTED]");
    expect((err as Error).message).not.toContain("oauth-secret");

    const offline = (async () => {
      throw new Error("proxy said oauth-secret is invalid");
    }) as unknown as typeof fetch;
    const netErr = await fetchComments("KEY", "oauth-secret", offline, { oauth: true }).catch((e: Error) => e);
    expect((netErr as Error).message).toContain("[REDACTED]");
    expect((netErr as Error).message).toContain("NODE_USE_ENV_PROXY=1");
  });

  it("reads FIGMA_OAUTH_TOKEN and sends it as Bearer through commentsData", async () => {
    expect(figmaTokenStatus({ FIGMA_OAUTH_TOKEN: "oauth-secret" })).toEqual({
      found: true,
      source: "env",
      name: "FIGMA_OAUTH_TOKEN",
      oauth: true,
    });
    process.env.FIGMA_OAUTH_TOKEN = "oauth-secret";
    const headers: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      (async (_url: string, init?: RequestInit) => {
        headers.push(init?.headers as Record<string, string>);
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const figkit = new Figkit(new Bridge({ port: 1 }));
    await figkit.commentsData({ target: "https://www.figma.com/design/KEY/Shop" });
    expect(headers[0]!.Authorization).toBe("Bearer oauth-secret");
    expect(headers[0]!["X-Figma-Token"]).toBeUndefined();
  });

  it("reads the token from ~/.config/figkit/config.env and older flat files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "figkit-config-test-"));
    await writeFile(path.join(dir, "figma-mcp.env"), "export FIGMA_API_KEY='from-old-file'\n");
    expect(figmaToken({ XDG_CONFIG_HOME: dir })).toBe("from-old-file");
    await writeFile(path.join(dir, "figkit.env"), "FIGMA_ACCESS_TOKEN=from-flat-file\n");
    expect(figmaToken({ XDG_CONFIG_HOME: dir })).toBe("from-flat-file");
    await mkdir(path.join(dir, "figkit"), { recursive: true });
    await writeFile(path.join(dir, "figkit", "config.env"), '# comment\nFIGMA_ACCESS_TOKEN="from-folder" # inline\n');
    expect(figmaToken({ XDG_CONFIG_HOME: dir })).toBe("from-folder");
    expect(figmaToken({ XDG_CONFIG_HOME: dir, FIGMA_ACCESS_TOKEN: "from-env" })).toBe("from-env");
  });

  it("explains 429 rate limits with Figma's plan-tier, seat and upgrade headers", async () => {
    const limited = (async () =>
      new Response("slow down", {
        status: 429,
        headers: {
          "retry-after": "120",
          "x-figma-plan-tier": "starter",
          "x-figma-rate-limit-type": "low",
          "x-figma-upgrade-link": "https://www.figma.com/files/upgrade",
        },
      })) as unknown as typeof fetch;
    const err = await fetchComments("KEY", "secret-token", limited).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/HTTP 429.*retry after 120/);
    expect(msg).toContain("Viewer or Collaborator");
    expect(msg).toContain("plan tier: starter");
    expect(msg).toContain("https://www.figma.com/files/upgrade");
    expect(msg).not.toContain("secret-token");
  });

  it("retries a short 429 using Retry-After", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls++;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      return new Response(JSON.stringify({ comments }), { status: 200 });
    }) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const got = await fetchComments("KEY", "secret-token", flaky, { sleep: async (ms) => void sleeps.push(ms) });
    expect(got).toHaveLength(3);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([0]);
  });

  it("caches comments for --cache-ttl and refreshes when expired", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    let fetches = 0;
    vi.stubGlobal(
      "fetch",
      (async () => {
        fetches++;
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const figkit = new Figkit(new Bridge({ port: 1 }));
    const target = "https://www.figma.com/design/KEY/Shop";
    const first = await figkit.commentsData({ target, cacheTtl: 60 });
    const second = await figkit.commentsData({ target, cacheTtl: 60 });
    expect(fetches).toBe(1);
    expect(first.threads).toHaveLength(2);
    expect(second.threads).toHaveLength(2);
    await figkit.commentsData({ target, cacheTtl: 0 });
    expect(fetches).toBe(2);
    const cacheFile = commentsCachePath("KEY", "secret-token");
    const entry = JSON.parse(await readFile(cacheFile, "utf8"));
    entry.fetchedAt = Date.now() - 120_000;
    await writeFile(cacheFile, JSON.stringify(entry));
    await figkit.commentsData({ target, cacheTtl: 60 });
    expect(fetches).toBe(3);
  });

  it("removes the legacy per-file cache entry when caching", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    vi.stubGlobal("fetch", (async () => new Response(JSON.stringify({ comments }), { status: 200 })) as unknown as typeof fetch);
    const legacy = path.join(process.env.FIGKIT_CACHE_DIR!, "comments", `${createHash("sha1").update("KEY").digest("hex").slice(0, 24)}.json`);
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, "{}");
    const figkit = new Figkit(new Bridge({ port: 1 }));
    await figkit.commentsData({ target: "https://www.figma.com/design/KEY/Shop", cacheTtl: 60 });
    expect(existsSync(legacy)).toBe(false);
  });

  it("isolates the comments cache per token", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "token-a";
    let fetches = 0;
    vi.stubGlobal(
      "fetch",
      (async () => {
        fetches++;
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const figkit = new Figkit(new Bridge({ port: 1 }));
    const target = "https://www.figma.com/design/KEY/Shop";
    await figkit.commentsData({ target, cacheTtl: 60 });
    await figkit.commentsData({ target, cacheTtl: 60 });
    expect(fetches).toBe(1);
    process.env.FIGMA_ACCESS_TOKEN = "token-b";
    await figkit.commentsData({ target, cacheTtl: 60 });
    expect(fetches).toBe(2);
    expect(commentsCachePath("KEY", "token-a")).not.toBe(commentsCachePath("KEY", "token-b"));
  });

  it("times out a hanging REST request", async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const err = await fetchComments("KEY", "secret-token", hanging, { timeoutMs: 20 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/timed out/);
    expect((err as Error).message).not.toContain("secret-token");
  });

  it("times out a response whose body hangs", async () => {
    const hangingBody = ((_url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      })) as unknown as typeof fetch;
    const err = await fetchComments("KEY", "secret-token", hangingBody, { timeoutMs: 20 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Could not read.*timed out/);
  });

  it("explains a 404 for --file that may be a file name", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    vi.stubGlobal("fetch", (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch);
    const figkit = new Figkit(new Bridge({ port: 1 }));
    await expect(figkit.commentsData({ file: "ProductCard", fileIsKey: true })).rejects.toThrow(/HTTP 404[\s\S]*--file[\s\S]*name of a Figma file/);
  });

  it("uses the file key from a URL without starting the hub", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    vi.stubGlobal(
      "fetch",
      (async (url: string) => {
        expect(url).toContain("/v1/files/KEY/comments");
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const bridge = new Bridge({ port: 1 });
    const figkit = new Figkit(bridge);
    const data = await figkit.commentsData({ target: "https://www.figma.com/design/KEY/Shop?node-id=1-1", unresolved: true });
    expect(bridge.mode).toBe("starting");
    expect(data.fileKey).toBe("KEY");
    expect(data.comments.map((c) => c.id)).toEqual(["1", "2"]);
    expect(await figkit.comments({ target: "https://www.figma.com/design/KEY/Shop" })).toContain("#1 alice");
  });

  it("asks for a token and a file key when they are missing", async () => {
    const port = 50700 + Math.floor(Math.random() * 400);
    const hub = new Bridge({ port });
    await hub.start();
    try {
      const figkit = new Figkit(hub);
      await expect(figkit.commentsData({ target: "https://www.figma.com/design/KEY/Shop" })).rejects.toThrow(/FIGMA_ACCESS_TOKEN/);
      process.env.FIGMA_ACCESS_TOKEN = "secret-token";
      await expect(figkit.commentsData({ target: "12:34" })).rejects.toThrow(/needs the file key/);
    } finally {
      await hub.close();
    }
  });

  it("prints comments through the CLI as text and JSON", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    vi.stubGlobal("fetch", (async () => new Response(JSON.stringify({ comments }), { status: 200 })) as unknown as typeof fetch);
    const port = 51100 + Math.floor(Math.random() * 400);
    const hub = new Bridge({ port });
    await hub.start();
    try {
      const run = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), bridge: hub });
        return { code, out: out.join("\n"), err: err.join("\n") };
      };
      const url = "https://www.figma.com/design/KEY/Shop";
      const text = await run(["comments", url, "--unresolved"]);
      expect(text.code).toBe(0);
      expect(text.out).toContain("#1 alice");
      expect(text.out).not.toContain("#3 carol");
      const json = await run(["comments", url, "--json"]);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toMatchObject({ fileKey: "KEY" });
      expect(JSON.parse(json.out).comments).toHaveLength(3);
      expect(JSON.parse(json.out).threads).toHaveLength(2);
    } finally {
      await hub.close();
    }
  });

  it("matches --file by open file name even when it looks like a key", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      (async (url: string) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const port = 51500 + Math.floor(Math.random() * 400);
    const hub = new Bridge({ port });
    await hub.start();
    const ws = await connectFakePlugin({ port, file: new FakeFile(), fileName: "ProductCard", fileKey: "REALFILEKEY123", selection: [] });
    try {
      await hub.waitForPlugin(2000);
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(["comments", "--file", "ProductCard", "--port", String(port)], { out: (t) => out.push(t), err: (t) => err.push(t) });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("#1 alice");
      expect(urls[0]).toContain("/v1/files/REALFILEKEY123/comments");
    } finally {
      ws.close();
      await hub.close();
    }
  });

  it("uses a key-shaped --file as the REST file key without a hub", async () => {
    process.env.FIGMA_ACCESS_TOKEN = "secret-token";
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      (async (url: string) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ comments }), { status: 200 });
      }) as unknown as typeof fetch,
    );
    const out: string[] = [];
    const err: string[] = [];
    const port = 55600 + Math.floor(Math.random() * 300);
    const code = await runCli(["comments", "--file", "RESTKEY123456789", "--port", String(port)], { out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("#1 alice");
    expect(urls[0]).toContain("/v1/files/RESTKEY123456789/comments");
  });
});
