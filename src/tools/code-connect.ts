/**
 * Code Connect files in the project (*.figma.ts / *.figma.tsx / *.figma.js):
 * legacy `figma.connect(Component, url, { props })` calls and template files
 * with `// url=…` header comments. Each maps a Figma component node id to the
 * code component and its props, so `figkit design` can point at the real
 * component instead of guessing by name.
 */

import path from "node:path";
import { log } from "../log";

export interface CodeConnectEntry {
  /** Figma node id, e.g. "12:34" (from the URL's node-id). */
  nodeId: string;
  /** Code component name, when known. */
  component?: string;
  /** Where the code component lives (template header `source=`), when given. */
  source?: string;
  /** Props: code prop names (legacy) or Figma property names (templates). */
  props: string[];
  /** Enum prop mappings: prop → { Figma option → code value }. */
  mappings?: Record<string, Record<string, string>>;
  /** The Code Connect file, as shown to the agent. */
  file: string;
}

const CONNECT_FILE = /\.figma\.(ts|tsx|js|jsx|mjs|cjs|py|swift|kt)$/i;

export function isCodeConnectFile(name: string): boolean {
  return CONNECT_FILE.test(name);
}

/** "https://www.figma.com/design/KEY/File?node-id=12-34" → "12:34". */
export function nodeIdOf(url: string): string | undefined {
  let u = url;
  try {
    u = decodeURIComponent(url);
  } catch {
    /* keep as is */
  }
  const m = /[?&]node-id=([^&#]+)/.exec(u);
  if (!m) return undefined;
  const raw = m[1]!.trim();
  if (/^\d+-\d+$/.test(raw)) return raw.replace("-", ":");
  if (/^\d+:\d+$/.test(raw)) return raw;
  return undefined;
}

/* ------------------------------------------------------------------ */
/* A small JavaScript scanner: enough to read figma.connect arguments  */
/* without running the file.                                           */
/* ------------------------------------------------------------------ */

/** Whether a `/` at `i` can start a regex literal (after an operator/delimiter/keyword, not after a value). */
function regexAllowed(src: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j]!)) j--;
  if (j < 0) return true;
  const ch = src[j]!;
  if (/[=(:,![&|?{};]/.test(ch)) return true;
  if (ch === ">") {
    let k = j - 1;
    while (k >= 0 && /\s/.test(src[k]!)) k--;
    return src[k] === "=";
  }
  if (/[A-Za-z_$]/.test(ch)) {
    let k = j;
    while (k >= 0 && /[\w$]/.test(src[k]!)) k--;
    const word = src.slice(k + 1, j + 1);
    return /^(return|typeof|case|in|of|delete|void|throw|new|yield|await|else|do)$/.test(word);
  }
  return false;
}

/** Skip a regex literal starting at `/`; returns the index after it (or i+1 if not a regex). */
function skipRegex(src: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      j++;
      while (/[a-z]/i.test(src[j] ?? "")) j++;
      return j;
    } else if (ch === "\n") return i + 1;
    j++;
  }
  return src.length;
}

function skipTrivia(src: string, i: number): number {
  for (;;) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    return i;
  }
}

function readString(src: string, i: number): { value: string; end: number } {
  const quote = src[i]!;
  let out = "";
  i++;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\") {
      const next = src[i + 1];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next !== undefined) out += next;
      i += 2;
      continue;
    }
    if (c === quote) return { value: out, end: i + 1 };
    out += c;
    i++;
  }
  return { value: out, end: i };
}

/** Index of the first `stop` character at bracket depth 0, skipping strings and comments. */
function scanTopLevel(src: string, i: number, stop: string): number {
  let depth = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && stop && c === stop) return i;
    i++;
  }
  return i;
}

/** Index of the `}` matching the `{` at `i`. */
function matchingBrace(src: string, i: number): number {
  return scanTopLevel(src, i + 1, "");
}

interface ObjEntry {
  key: string;
  value: string;
}

/** Top-level `key: value` entries of an object body (the text between its braces). */
function entriesOfObject(inner: string): ObjEntry[] {
  const out: ObjEntry[] = [];
  let i = 0;
  while (i < inner.length) {
    i = skipTrivia(inner, i);
    if (i >= inner.length) break;
    if (inner[i] === ",") {
      i++;
      continue;
    }
    if (inner.startsWith("...", i) || inner.startsWith("**", i)) {
      const prefix = inner.startsWith("...", i) ? 3 : 2;
      const start = skipTrivia(inner, i + prefix);
      const end = scanTopLevel(inner, start, ",");
      const expr = inner.slice(start, end).trim();
      if (expr) out.push({ key: "...", value: expr });
      i = end;
      continue;
    }
    let key: string | undefined;
    if (inner[i] === '"' || inner[i] === "'" || inner[i] === "`") {
      const r = readString(inner, i);
      key = r.value;
      i = r.end;
    } else {
      const m = /^[A-Za-z_$][\w$-]*/.exec(inner.slice(i));
      if (m) {
        key = m[0];
        i += key.length;
      }
    }
    i = skipTrivia(inner, i);
    if (key === undefined || inner[i] !== ":") {
      i = scanTopLevel(inner, i, ",");
      continue;
    }
    const start = skipTrivia(inner, i + 1);
    const end = scanTopLevel(inner, start, ",");
    out.push({ key, value: inner.slice(start, end).trim() });
    i = end;
  }
  return out;
}

interface ConnectCall {
  component?: string;
  url: string;
  props: string[];
  mappings?: Record<string, Record<string, string>>;
}

interface Decl {
  /** Index of the first character of the initializer (or `{` for an enum). */
  at: number;
  /** Initializer expression text (trimmed), or the enum body. */
  expr: string;
  scope: number[];
  kind: "var" | "enum";
}

/** Index of the end (exclusive) of an initializer expression starting at `start`. */
function initializerEnd(src: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      return nl < 0 ? src.length : nl;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (ch === "/" && regexAllowed(src, i)) {
      i = skipRegex(src, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === ";" || ch === "\n" || ch === ",")) return i;
    i++;
  }
  return i;
}

/** Index of the `=` ending a type annotation that starts at `j` (after the `:`). */
function skipTypeAnnotation(src: string, j: number): number {
  let depth = 0;
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      j = readString(src, j).end;
      continue;
    }
    if (ch === "=" && src[j + 1] === ">") {
      j += 2;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") {
      if (depth > 0) depth--;
    } else if (depth === 0 && ch === "=") break;
    j++;
  }
  return j;
}

/** Whether `i` starts a bare assignment (`name = …`) at a statement start, as in Python. */
function isBareDeclStart(src: string, i: number): boolean {
  let j = i - 1;
  let newline = false;
  while (j >= 0 && /\s/.test(src[j]!)) {
    if (src[j] === "\n") newline = true;
    j--;
  }
  if (j < 0) return true;
  const ch = src[j]!;
  if (ch === ".") return false;
  if (ch === ";" || ch === "{" || ch === "}") return true;
  return newline && !/[.,+\-*/=?&|[\\]/.test(ch);
}

/** Nearest visible `const/let/var/val name [: type] = expr`, `enum name { … }`, or bare `name = expr` before `before`. */
function findDecl(src: string, name: string, before = src.length): Decl | undefined {
  const decls: Decl[] = [];
  const stack: number[] = [];
  const pushVar = (j: number) => {
    if (src[j] === ":") j = skipTypeAnnotation(src, j + 1);
    j = skipTrivia(src, j);
    if (src[j] === "=" && src[j + 1] !== "=" && src[j + 1] !== ">") {
      const at = skipTrivia(src, j + 1);
      const expr = src.slice(at, initializerEnd(src, at)).trim();
      if (expr) decls.push({ at, expr, scope: [...stack], kind: "var" });
    }
  };
  let i = 0;
  while (i < src.length && i < before) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "/" && regexAllowed(src, i)) {
      i = skipRegex(src, i);
      continue;
    }
    if (c === "{") {
      stack.push(i);
      i++;
      continue;
    }
    if (c === "}") {
      stack.pop();
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(c) && !/[A-Za-z0-9_$]/.test(src[i - 1] ?? "")) {
      const word = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))![0];
      if (word === "const" || word === "let" || word === "var" || word === "val" || word === "enum") {
        let j = skipTrivia(src, i + word.length);
        const nm = /^[A-Za-z_$][\w$]*/.exec(src.slice(j));
        if (nm && nm[0] === name) {
          j = skipTrivia(src, j + name.length);
          if (word === "enum") {
            if (src[j] === "{") {
              const end = matchingBrace(src, j);
              const body = end < src.length ? src.slice(j + 1, end) : src.slice(j + 1);
              decls.push({ at: j, expr: body, scope: [...stack], kind: "enum" });
            }
          } else pushVar(j);
        } else if (!nm && word === name && isBareDeclStart(src, i)) {
          pushVar(j);
        }
      } else if (word === name && isBareDeclStart(src, i)) {
        pushVar(skipTrivia(src, i + word.length));
      }
      i += word.length;
      continue;
    }
    i++;
  }
  // A declaration is visible at the use site when its scope is a prefix of the use site's block stack;
  // choose the innermost, and among those the latest before the use.
  let best: Decl | undefined;
  for (const d of decls) {
    if (d.scope.length > stack.length) continue;
    let visible = true;
    for (let k = 0; k < d.scope.length; k++) {
      if (d.scope[k] !== stack[k]) {
        visible = false;
        break;
      }
    }
    if (!visible) continue;
    if (!best || d.scope.length > best.scope.length || (d.scope.length === best.scope.length && d.at > best.at)) best = d;
  }
  return best;
}

/** Body of an object/dictionary literal: `{ … }` / `[ … ]` inline, or a `const name = { … }` / `a.b` object in the same file. */
function objectBody(src: string, expr: string, before = src.length, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  const e = expr.trim();
  if (e.startsWith("{") || e.startsWith("[")) {
    const end = matchingBrace(e, 0);
    return end < e.length ? e.slice(1, end) : e.slice(1);
  }
  if (!/^[A-Za-z_$][\w$]*(\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(e)) return undefined;
  const parts = e.split(".").map((p) => p.trim());
  const decl = findDecl(src, parts[0]!, before);
  if (!decl || decl.kind === "enum") return undefined;
  const init = decl.expr.trim();
  if (!init.startsWith("{") && !init.startsWith("[")) return undefined;
  const end = matchingBrace(init, 0);
  let body = end < init.length ? init.slice(1, end) : undefined;
  if (body === undefined) return undefined;
  for (let k = 1; k < parts.length; k++) {
    const prop = objectProp(src, body, parts[k]!, decl.at, depth + 1);
    if (prop === undefined) return undefined;
    body = objectBody(src, prop, decl.at, depth + 1);
    if (body === undefined) return undefined;
  }
  return body;
}

/** Raw value expression of `key` in an object body, following `...spread` entries (later entries win). */
function objectProp(src: string, body: string, key: string, before: number, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  let found: string | undefined;
  for (const e of entriesOfObject(body)) {
    if (e.key === "...") {
      const spread = objectBody(src, e.value, before, depth + 1);
      if (spread !== undefined) {
        const v = objectProp(src, spread, key, before, depth + 1);
        if (v !== undefined) found = v;
      }
    } else if (e.key === key) found = e.value;
  }
  return found;
}

interface PropEntry {
  key: string;
  expr: string;
}

function propEntriesOfObject(src: string, body: string, depth = 0, before = src.length): PropEntry[] {
  if (depth > 4) return [];
  const out = new Map<string, PropEntry>();
  for (const e of entriesOfObject(body)) {
    if (e.key === "...") {
      const spread = objectBody(src, e.value, before, depth + 1);
      if (spread) for (const x of propEntriesOfObject(src, spread, depth + 1, before)) out.set(x.key, x);
    } else out.set(e.key, { key: e.key, expr: e.value });
  }
  return [...out.values()];
}

function propEntriesFromOptions(src: string, body: string, depth = 0, before = src.length): PropEntry[] {
  if (depth > 4) return [];
  const out = new Map<string, PropEntry>();
  for (const e of entriesOfObject(body)) {
    if (e.key === "...") {
      const spread = objectBody(src, e.value, before, depth + 1);
      if (spread) for (const x of propEntriesFromOptions(src, spread, depth + 1, before)) out.set(x.key, x);
    } else if (e.key === "props") {
      const pbody = objectBody(src, e.value, before, depth + 1);
      if (pbody) for (const x of propEntriesOfObject(src, pbody, depth + 1, before)) out.set(x.key, x);
    }
  }
  return [...out.values()];
}

/** Resolve a statically known string expression: literal, concatenation, template, const or member chain. */
function resolveStringExpr(src: string, expr: string, before: number, depth = 0): string | undefined {
  if (depth > 8) return undefined;
  const e = expr.trim();
  if (!e) return undefined;
  if (e[0] === '"' || e[0] === "'" || e[0] === "`") {
    const r = readString(e, 0);
    if (skipTrivia(e, r.end) === e.length) return e[0] === "`" ? resolveTemplate(src, e, before, depth) : r.value;
  }
  const plus = scanTopLevel(e, 0, "+");
  if (plus < e.length) {
    const parts: string[] = [];
    let start = 0;
    for (;;) {
      const end = scanTopLevel(e, start, "+");
      const part = resolveStringExpr(src, e.slice(start, end), before, depth + 1);
      if (part === undefined) return undefined;
      parts.push(part);
      if (end >= e.length) break;
      start = end + 1;
    }
    return parts.join("");
  }
  if (/^[A-Za-z_$][\w$]*(\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(e)) {
    const parts = e.split(".").map((p) => p.trim());
    return resolveMember(src, parts, before, depth + 1);
  }
  return undefined;
}

/** Resolve `Name` or a member chain `a.b.c` through const objects and TypeScript enums. */
function resolveMember(src: string, parts: string[], before: number, depth: number): string | undefined {
  if (depth > 8) return undefined;
  const decl = findDecl(src, parts[0]!, before);
  if (!decl) return undefined;
  if (decl.kind === "enum") {
    if (parts.length !== 2) return undefined;
    return resolveEnumValue(src, decl, parts[1]!, depth + 1);
  }
  if (parts.length === 1) return resolveStringExpr(src, decl.expr, decl.at, depth + 1);
  let body = objectBody(src, decl.expr, decl.at, depth + 1);
  if (body === undefined) return undefined;
  for (let k = 1; k < parts.length; k++) {
    const prop = objectProp(src, body, parts[k]!, decl.at, depth + 1);
    if (prop === undefined) return undefined;
    if (k === parts.length - 1) return resolveStringExpr(src, prop, decl.at, depth + 1) ?? prop;
    body = objectBody(src, prop, decl.at, depth + 1);
    if (body === undefined) return undefined;
  }
  return undefined;
}

/** Value of a TypeScript enum member, following member references and auto-incrementing numeric members. */
function resolveEnumValue(src: string, decl: Decl, member: string, depth: number): string | undefined {
  if (depth > 8) return undefined;
  const entries = enumMemberEntries(decl.expr);
  const memo = new Map<string, string | undefined>();
  const resolve = (name: string, seen: Set<string>): string | undefined => {
    if (memo.has(name)) return memo.get(name);
    if (seen.has(name)) return undefined;
    const idx = entries.findIndex((x) => x.key === name);
    if (idx < 0) return undefined;
    seen.add(name);
    let out: string | undefined;
    const raw = entries[idx]!.raw;
    if (raw !== undefined && raw !== "") {
      if (/^[A-Za-z_$][\w$]*$/.test(raw) && entries.some((x) => x.key === raw)) out = resolve(raw, seen);
      else out = resolveStringExpr(src, raw, decl.at, depth + 1) ?? raw;
    } else if (raw === undefined) {
      let prev = -1;
      if (idx > 0) {
        const p = resolve(entries[idx - 1]!.key, seen);
        prev = p !== undefined && /^-?\d+$/.test(p.trim()) ? Number(p) : NaN;
      }
      if (Number.isFinite(prev)) out = String(prev + 1);
    }
    seen.delete(name);
    memo.set(name, out);
    return out;
  };
  return resolve(member, new Set());
}

interface EnumMember {
  key: string;
  raw?: string;
}

/** `Name = value` members of a TypeScript enum body, in order. */
function enumMemberEntries(body: string): EnumMember[] {
  const out: EnumMember[] = [];
  let i = 0;
  while (i < body.length) {
    i = skipTrivia(body, i);
    if (i >= body.length) break;
    if (body[i] === ",") {
      i++;
      continue;
    }
    let key: string | undefined;
    if (body[i] === '"' || body[i] === "'") {
      const r = readString(body, i);
      key = r.value;
      i = r.end;
    } else {
      const m = /^[A-Za-z_$][\w$]*/.exec(body.slice(i));
      if (m) {
        key = m[0];
        i += key.length;
      }
    }
    if (key === undefined) {
      i = scanTopLevel(body, i, ",");
      continue;
    }
    i = skipTrivia(body, i);
    let raw: string | undefined;
    if (body[i] === "=") {
      const start = skipTrivia(body, i + 1);
      const end = scanTopLevel(body, start, ",");
      raw = body.slice(start, end).trim();
      i = end;
    } else {
      i = scanTopLevel(body, i, ",");
    }
    out.push({ key, ...(raw !== undefined ? { raw } : {}) });
  }
  return out;
}

/** Template literal `` `a${b}` `` whose `${…}` parts resolve to statically known strings. */
function resolveTemplate(src: string, e: string, before: number, depth: number): string | undefined {
  if (!e.endsWith("`") || e.length < 2) return undefined;
  let out = "";
  let i = 1;
  while (i < e.length - 1) {
    const c = e[i]!;
    if (c === "\\") {
      const next = e[i + 1];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next !== undefined) out += next;
      i += 2;
      continue;
    }
    if (c === "`") return undefined;
    if (c === "$" && e[i + 1] === "{") {
      let j = i + 2;
      let d = 1;
      while (j < e.length - 1 && d > 0) {
        const ch = e[j]!;
        if (ch === '"' || ch === "'" || ch === "`") {
          j = readString(e, j).end;
          continue;
        }
        if (ch === "{") d++;
        else if (ch === "}") {
          d--;
          if (d === 0) break;
        }
        j++;
      }
      if (d !== 0) return undefined;
      const part = resolveStringExpr(src, e.slice(i + 2, j), before, depth + 1);
      if (part === undefined) return undefined;
      out += part;
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Enum option → code value pairs from an object body; spreads and simple constant expressions are resolved. */
function enumPairsOfBody(src: string, body: string, before: number, depth = 0): Record<string, string> | undefined {
  if (depth > 4) return undefined;
  const pairs: Record<string, string> = {};
  for (const e of entriesOfObject(body)) {
    if (e.key === "...") {
      const spread = objectBody(src, e.value, before);
      if (spread === undefined) continue;
      const inner = enumPairsOfBody(src, spread, before, depth + 1);
      if (inner) for (const [k, v] of Object.entries(inner)) pairs[k] = v;
      continue;
    }
    const raw = e.value.trim();
    if (!raw) continue;
    const val = resolveStringExpr(src, raw, before) ?? raw;
    if (val) pairs[e.key] = val;
  }
  return Object.keys(pairs).length ? pairs : undefined;
}

/** Mapping object `{ … }` or variable/member after the first (property name) argument of an enum helper. */
function enumPairsAfterFirstArg(text: string, i: number, fileSrc = text, before?: number): Record<string, string> | undefined {
  let j = skipTrivia(text, i);
  if (text[j] === ",") j = skipTrivia(text, j + 1);
  const limit = before ?? j;
  if (text[j] === "{" || text[j] === "[") {
    const end = matchingBrace(text, j);
    const body = end < text.length ? text.slice(j + 1, end) : text.slice(j + 1);
    return enumPairsOfBody(fileSrc, body, limit);
  }
  const name = /^[A-Za-z_$][\w$]*(\s*\.\s*[A-Za-z_$][\w$]*)*/.exec(text.slice(j))?.[0];
  if (!name) return undefined;
  const body = objectBody(fileSrc, name, limit);
  return body === undefined ? undefined : enumPairsOfBody(fileSrc, body, limit);
}

/** Enum mapping of a helper call starting after `(`: `'Variant', { Primary: 'primary' }`. */
function enumMappingAt(expr: string, i: number, fileSrc: string, before: number): Record<string, string> | undefined {
  let j = skipTrivia(expr, i);
  if (expr[j] !== '"' && expr[j] !== "'" && expr[j] !== "`") return undefined;
  j = readString(expr, j).end;
  return enumPairsAfterFirstArg(expr, j, fileSrc, before);
}

/** Enum mapping inside a prop expression, e.g. `figma.enum('Variant', { Primary: 'primary' })`. */
function enumMappingIn(expr: string, fileSrc = expr, before = fileSrc.length): Record<string, string> | undefined {
  const m = /(?:^|[^A-Za-z0-9_$])(?:figma\s*\.\s*|get_?)?enum\s*\(/i.exec(expr);
  if (!m) return undefined;
  return enumMappingAt(expr, m.index + m[0].length, fileSrc, before);
}

function parseConnectAt(src: string, i: number): { call: ConnectCall; end: number } | undefined {
  let j = skipTrivia(src, i);
  let component: string | undefined;
  let url: string | undefined;
  if (src[j] === '"' || src[j] === "'" || src[j] === "`") {
    const r = readString(src, j);
    url = r.value;
    j = r.end;
  } else {
    const end = scanTopLevel(src, j, ",");
    const expr = src.slice(j, end).trim();
    component = /([A-Za-z_$][\w$]*)\s*$/.exec(expr)?.[1];
    j = skipTrivia(src, end + 1);
    if (src[j] === '"' || src[j] === "'" || src[j] === "`") {
      const r = readString(src, j);
      url = r.value;
      j = r.end;
    }
  }
  if (!url) return undefined;
  let props: string[] = [];
  j = skipTrivia(src, j);
  if (src[j] === ",") j = skipTrivia(src, j + 1);
  const end = scanTopLevel(src, j, ")");
  const expr = src.slice(j, end).trim();
  let mappings: Record<string, Record<string, string>> | undefined;
  if (expr) {
    const body = objectBody(src, expr, j);
    if (body !== undefined) {
      const entries = propEntriesFromOptions(src, body, 0, j);
      props = entries.map((e) => e.key);
      for (const e of entries) {
        const map = enumMappingIn(e.expr, src, j);
        if (map) (mappings ??= {})[e.key] = map;
      }
    }
  }
  return { call: { component, url, props, ...(mappings ? { mappings } : {}) }, end };
}

/** Names the Code Connect helper is imported/required as, and direct aliases of `figma.connect`. */
function connectAliases(src: string): { helpers: string[]; direct: string[] } {
  const helpers = ["figma"];
  const add = (name: string | undefined) => {
    if (name && !helpers.includes(name)) helpers.push(name);
  };
  for (const m of src.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]@figma\/code-connect(?:\/[^'"]*)?['"]/g)) add(m[1]);
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]@figma\/code-connect(?:\/[^'"]*)?['"]\s*\)/g)) add(m[1]);
  const direct: string[] = [];
  const addDirect = (name: string | undefined) => {
    if (name && !direct.includes(name)) direct.push(name);
  };
  for (const m of src.matchAll(/import\s*\{\s*connect(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*\}\s*from\s*['"]@figma\/code-connect(?:\/[^'"]*)?['"]/g)) addDirect(m[1] ?? "connect");
  for (const m of src.matchAll(/(?:const|let|var)\s*\{\s*connect(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*\}\s*=\s*(?:require\([^)]*\)|([A-Za-z_$][\w$]*))/g)) {
    if (!m[2] || helpers.includes(m[2])) addDirect(m[1] ?? "connect");
  }
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\.\s*connect\b/g)) {
    if (helpers.includes(m[2]!)) addDirect(m[1]!);
  }
  return { helpers, direct };
}

/** Legacy `figma.connect(Component?, url, { props: { … } })` calls, skipping comments and strings. */
function connectCalls(src: string, aliases: { helpers: string[]; direct: string[] }, hashComments = false): ConnectCall[] {
  const out: ConnectCall[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (hashComments && c === "#") {
      const nl = src.indexOf("\n", i + 1);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && regexAllowed(src, i)) {
      i = skipRegex(src, i);
      continue;
    }
    if (/[A-Za-z_$]/.test(c) && !/[A-Za-z0-9_$]/.test(src[i - 1] ?? "")) {
      const name = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))![0];
      let j = i + name.length;
      if (name === "require") {
        let k = skipTrivia(src, j);
        if (src[k] === "(") {
          k = skipTrivia(src, k + 1);
          if (src[k] === '"' || src[k] === "'" || src[k] === "`") {
            const r = readString(src, k);
            if (/^@figma\/code-connect(?:\/|$)/.test(r.value)) {
              k = skipTrivia(src, r.end);
              if (src[k] === ")") {
                k = skipTrivia(src, k + 1);
                if (src[k] === ".") {
                  k = skipTrivia(src, k + 1);
                  if (src.startsWith("connect", k) && !/[A-Za-z0-9_$]/.test(src[k + 7] ?? "")) {
                    k = skipTrivia(src, k + 7);
                    if (src[k] === "(") {
                      const parsed = parseConnectAt(src, k + 1);
                      if (parsed) {
                        out.push(parsed.call);
                        i = parsed.end;
                        continue;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      if (aliases.helpers.includes(name)) {
        j = skipTrivia(src, j);
        if (src[j] === ".") {
          j = skipTrivia(src, j + 1);
          if (src.startsWith("connect", j) && !/[A-Za-z0-9_$]/.test(src[j + 7] ?? "")) {
            j = skipTrivia(src, j + 7);
            if (src[j] === "(") {
              const parsed = parseConnectAt(src, j + 1);
              if (parsed) {
                out.push(parsed.call);
                i = parsed.end;
                continue;
              }
            }
          }
        }
      } else if (aliases.direct.includes(name)) {
        j = skipTrivia(src, j);
        if (src[j] === "(") {
          const parsed = parseConnectAt(src, j + 1);
          if (parsed) {
            out.push(parsed.call);
            i = parsed.end;
            continue;
          }
        }
      }
      i += name.length;
      continue;
    }
    i++;
  }
  return out;
}

/** Leading line or block comments (`url=…`, `source=…`, `component=…`) of a Code Connect template file. */
function templateHeader(src: string): { url?: string; source?: string; component?: string } {
  const out: { url?: string; source?: string; component?: string } = {};
  const take = (text: string) => {
    const m = /^\s*(?:\/\/|#|\*)?\s*([A-Za-z][\w-]*)\s*=\s*(.+?)\s*$/.exec(text);
    if (!m) return;
    const key = m[1]!.toLowerCase();
    if (key === "url" && !out.url) out.url = m[2]!;
    else if (key === "source" && !out.source) out.source = m[2]!;
    else if (key === "component" && !out.component) out.component = m[2]!;
  };
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src[i] === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      take(src.slice(i + 2, nl < 0 ? src.length : nl));
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (src[i] === "#") {
      const nl = src.indexOf("\n", i + 1);
      take(src.slice(i + 1, nl < 0 ? src.length : nl));
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      for (const line of src.slice(i + 2, end < 0 ? src.length : end).split(/\r?\n/)) take(line);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return out;
}

const TEMPLATE_HELPERS = new Set([
  "getString",
  "getBoolean",
  "getEnum",
  "getInstanceSwap",
  "getSlot",
  "getText",
  "getNumber",
  "findInstance",
  "get_string",
  "get_boolean",
  "get_enum",
  "get_instance_swap",
  "get_slot",
  "get_text",
  "get_number",
  "find_instance",
]);

const LOOSE_HELPERS = new Set([
  "string",
  "boolean",
  "enum",
  "instance",
  "slot",
  "children",
  "textContent",
  "nestedProps",
  "text",
  "number",
  "getChildren",
  "getNestedProps",
  "getTextContent",
  "getInstance",
]);

/** Figma properties a template reads through the instance helpers (comments and strings skipped). */
function templateProps(src: string, hashComments = false, loose = false): { props: string[]; mappings: Record<string, Record<string, string>> } {
  const props: string[] = [];
  const mappings: Record<string, Record<string, string>> = {};
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (hashComments && c === "#") {
      const nl = src.indexOf("\n", i + 1);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && regexAllowed(src, i)) {
      i = skipRegex(src, i);
      continue;
    }
    if (/[A-Za-z_$]/.test(c) && !/[A-Za-z0-9_$]/.test(src[i - 1] ?? "")) {
      const name = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))![0];
      if (TEMPLATE_HELPERS.has(name) || (loose && LOOSE_HELPERS.has(name))) {
        let j = skipTrivia(src, i + name.length);
        if (src[j] === "<") {
          let depth = 0;
          while (j < src.length) {
            if (src[j] === "<") depth++;
            else if (src[j] === ">") {
              depth--;
              if (depth === 0) {
                j++;
                break;
              }
            }
            j++;
          }
          j = skipTrivia(src, j);
        }
        if (src[j] === "(") {
          j = skipTrivia(src, j + 1);
          if (src[j] === '"' || src[j] === "'") {
            const r = readString(src, j);
            if (r.value && !props.includes(r.value)) props.push(r.value);
            if (r.value && /^(?:get_?)?enum$/i.test(name)) {
              const map = enumPairsAfterFirstArg(src, r.end);
              if (map) mappings[r.value] = map;
            }
            i = r.end;
            continue;
          }
        }
      }
      i += name.length;
      continue;
    }
    i++;
  }
  return { props, mappings };
}

/** Replace Python `#` comments outside strings with spaces, keeping offsets and newlines. */
function maskHashComments(src: string): string {
  const out = src.split("");
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "'" || c === '"') {
      if (src.startsWith(c.repeat(3), i)) {
        let j = i + 3;
        while (j < src.length) {
          if (src[j] === "\\") {
            j += 2;
            continue;
          }
          if (src.startsWith(c.repeat(3), j)) {
            j += 3;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
      i = readString(src, i).end;
      continue;
    }
    if (c === "`") {
      i = readString(src, i).end;
      continue;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join("");
}

/** Every Figma component connection in one Code Connect file. */
export function parseCodeConnect(src: string, file: string): CodeConnectEntry[] {
  const out: CodeConnectEntry[] = [];
  const seen = new Set<string>();
  const stem = path.basename(file).replace(/\.figma\.[^.]+$/i, "");
  const add = (e: Omit<CodeConnectEntry, "file">) => {
    const key = `${e.nodeId}\0${e.component ?? ""}\0${e.props.join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...e, file });
  };
  const hashComments = /\.py$/i.test(file);
  const scanSrc = hashComments ? maskHashComments(src) : src;
  const loose = !/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(file);
  const head = templateHeader(src);
  if (head.url) {
    const nodeId = nodeIdOf(head.url);
    if (nodeId) {
      const component = head.component ?? ((head.source ? path.basename(head.source).replace(/\.[^.]+$/, "") : stem) || undefined);
      const scan = templateProps(scanSrc, hashComments, loose);
      add({
        nodeId,
        component,
        source: head.source,
        props: scan.props,
        ...(Object.keys(scan.mappings).length ? { mappings: scan.mappings } : {}),
      });
    } else log.debug("code connect url has no node-id", { file });
  }
  for (const c of connectCalls(scanSrc, connectAliases(scanSrc), hashComments)) {
    const nodeId = nodeIdOf(c.url);
    if (!nodeId) {
      log.debug("code connect url has no node-id", { file });
      continue;
    }
    add({
      nodeId,
      component: c.component ?? (stem || undefined),
      source: head.source,
      props: c.props,
      ...(c.mappings ? { mappings: c.mappings } : {}),
    });
  }
  return out;
}

/** How the design output names a Code Connect mapping: `Button (src/Button.tsx; props: variant, label)`. */
export function formatCodeConnect(e: CodeConnectEntry): string {
  const where = e.source ?? e.file;
  const name = e.component ?? path.basename(where).replace(/\.[^.]+$/, "");
  const props = e.props.length ? `; props: ${e.props.join(", ")}` : "";
  const maps = Object.entries(e.mappings ?? {}).map(([prop, pairs]) => {
    const list = Object.entries(pairs).map(([k, v]) => `${k}→${v}`);
    return `${prop}: ${list.slice(0, 8).join(", ")}${list.length > 8 ? ", …" : ""}`;
  });
  return `${name} (${where}${props}${maps.length ? `; ${maps.join("; ")}` : ""})`;
}
