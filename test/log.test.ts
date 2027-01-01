import { existsSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { log, logFile, setLogErrorSink } from "../src/log";

const saved = { level: process.env.FIGKIT_LOG_LEVEL, debug: process.env.FIGKIT_DEBUG, file: process.env.FIGKIT_LOG_FILE };

afterEach(() => {
  for (const [k, v] of [
    ["FIGKIT_LOG_LEVEL", saved.level],
    ["FIGKIT_DEBUG", saved.debug],
    ["FIGKIT_LOG_FILE", saved.file],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setLogErrorSink(undefined);
});

async function capture(): Promise<{ dir: string; lines: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "figkit-log-"));
  process.env.FIGKIT_LOG_FILE = path.join(dir, "figkit.log");
  const lines: string[] = [];
  setLogErrorSink((line) => lines.push(line));
  return { dir, lines };
}

describe("logger", () => {
  it("records info and above in the log file, and sends only warn/error to stderr by default", async () => {
    const { dir, lines } = await capture();
    delete process.env.FIGKIT_LOG_LEVEL;
    delete process.env.FIGKIT_DEBUG;
    try {
      log.debug("debug line");
      log.info("info line", { n: 1 });
      log.warn("warn line", { n: 2 });
      log.error("error line");
      expect(lines).toEqual(['figkit: warning: warn line {"n":2}', "figkit: error: error line"]);
      const file = await readFile(logFile(), "utf8");
      expect(file).toContain('INFO info line {"n":1}');
      expect(file).toContain("WARN warn line");
      expect(file).toContain("ERROR error line");
      expect(file).not.toContain("DEBUG debug line");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends the chosen level and above to stderr", async () => {
    const { dir, lines } = await capture();
    process.env.FIGKIT_LOG_LEVEL = "info";
    delete process.env.FIGKIT_DEBUG;
    try {
      log.debug("debug line");
      log.info("info line");
      log.warn("warn line");
      expect(lines).toEqual(["figkit: info line", "figkit: warning: warn line"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is silent when FIGKIT_LOG_LEVEL=silent", async () => {
    const { dir, lines } = await capture();
    process.env.FIGKIT_LOG_LEVEL = "silent";
    delete process.env.FIGKIT_DEBUG;
    try {
      log.error("error line");
      log.info("info line");
      expect(lines).toEqual([]);
      expect(await readFile(logFile(), "utf8").catch(() => "")).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rotates the log file to .1 when it grows past the limit", async () => {
    const { dir } = await capture();
    delete process.env.FIGKIT_LOG_LEVEL;
    delete process.env.FIGKIT_DEBUG;
    try {
      const file = logFile();
      writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, "x"));
      log.info("after rotate");
      expect(await readFile(file, "utf8")).toContain("INFO after rotate");
      expect(statSync(file).size).toBeLessThan(1024 * 1024);
      expect(existsSync(`${file}.1`)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps FIGKIT_DEBUG=1 as debug on stderr", async () => {
    const { dir, lines } = await capture();
    delete process.env.FIGKIT_LOG_LEVEL;
    process.env.FIGKIT_DEBUG = "1";
    try {
      log.debug("debug line", { ok: true });
      expect(lines).toEqual(['figkit: debug line {"ok":true}']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
