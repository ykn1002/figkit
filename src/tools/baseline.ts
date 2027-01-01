/**
 * Baseline files for `figkit design --save FILE` and `figkit diff --base FILE`:
 * a snapshot of the design as it was, with the options it was taken with.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { errorMessage, log } from "../log";
import type { RawSnapshot } from "../shared/raw";

/** Default baseline path for `figkit design --save` and `figkit diff --base`. */
export const DEFAULT_BASELINE = ".figkit/baseline.json";

export interface BaselineParams {
  depth?: number;
  includeHidden?: boolean;
  expandVectors?: boolean;
  modes?: { collection: string; mode: string }[];
  allComponents?: boolean;
}

export interface Baseline {
  version: 1;
  savedAt: string;
  fileName?: string;
  pageName?: string;
  /** Root node ids the baseline was taken for. */
  target?: string[];
  params: BaselineParams;
  snapshot: RawSnapshot;
}

function cleanParams(p: BaselineParams): BaselineParams {
  const out: BaselineParams = {};
  if (p.depth !== undefined) out.depth = p.depth;
  if (p.includeHidden !== undefined) out.includeHidden = p.includeHidden;
  if (p.expandVectors !== undefined) out.expandVectors = p.expandVectors;
  if (p.modes?.length) out.modes = p.modes;
  if (p.allComponents) out.allComponents = true;
  return out;
}

export async function writeBaseline(file: string, snapshot: RawSnapshot, params: BaselineParams): Promise<string> {
  const abs = path.resolve(file);
  await mkdir(path.dirname(abs), { recursive: true });
  const data: Baseline = {
    version: 1,
    savedAt: new Date().toISOString(),
    fileName: snapshot.fileName,
    pageName: snapshot.pageName,
    target: snapshot.roots.map((r) => r.id),
    params: cleanParams(params),
    snapshot,
  };
  const text = JSON.stringify(data);
  // Gzip keeps a baseline (which carries component definitions too) small; readBaseline detects the magic bytes.
  const bytes = gzipSync(text);
  await writeFile(abs, bytes);
  log.info("baseline saved", { file: abs, bytes: bytes.length, rawBytes: text.length, roots: snapshot.roots.length, layers: snapshot.stats.nodes, params: data.params });
  return abs;
}

export async function readBaseline(file: string): Promise<Baseline> {
  const abs = path.resolve(file);
  let buf: Buffer;
  try {
    buf = await readFile(abs);
  } catch (e) {
    throw new Error(`Cannot read baseline ${file}: ${errorMessage(e)}. Create one with: figkit design <target> --save [FILE]`);
  }
  let text: string;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      text = gunzipSync(buf).toString("utf8");
    } catch (e) {
      throw new Error(`Baseline ${file} could not be decompressed: ${errorMessage(e)}`);
    }
  } else text = buf.toString("utf8");
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`Baseline ${file} is not valid JSON: ${errorMessage(e)}`);
  }
  const bad = () => new Error(`${file} is not a valid Figkit baseline file (create one with: figkit design <target> --save [FILE])`);
  if (!isObj(data) || data.version !== 1 || !isObj(data.snapshot) || !Array.isArray(data.snapshot.roots)) throw bad();
  const snap = data.snapshot as Record<string, unknown>;
  if (!isObj(snap.components) || !isObj(snap.variables) || !isObj(snap.styles) || !isObj(snap.ancestry) || !isObj(snap.stats)) throw bad();
  for (const root of snap.roots as unknown[]) if (!isObj(root) || typeof root.id !== "string") throw bad();
  const raw = isObj(data.params) ? data.params : {};
  const params: BaselineParams = {};
  if (typeof raw.depth === "number" && Number.isFinite(raw.depth)) params.depth = raw.depth;
  if (typeof raw.includeHidden === "boolean") params.includeHidden = raw.includeHidden;
  if (typeof raw.expandVectors === "boolean") params.expandVectors = raw.expandVectors;
  if (typeof raw.allComponents === "boolean") params.allComponents = raw.allComponents;
  if (Array.isArray(raw.modes)) {
    const modes = raw.modes.filter(
      (m): m is { collection: string; mode: string } => isObj(m) && typeof m.collection === "string" && typeof m.mode === "string",
    );
    if (modes.length) params.modes = modes;
  }
  data.params = params;
  log.info("baseline loaded", {
    file: abs,
    savedAt: data.savedAt,
    roots: data.snapshot.roots.length,
    layers: data.snapshot.stats?.nodes,
    bytes: buf.length,
    params,
  });
  return data as Baseline;
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
