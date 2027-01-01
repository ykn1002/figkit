/** Plain-text formatting for the small tools (status, outline, search, tokens). */

import { isDefaultName } from "../model/build";
import { n } from "../model/css";
import type { DiffBrief, DiffData } from "../model/diff";
import type { FindMatch, OutlineNode, OutlineResult, PluginInfo, TokensResult } from "../shared/protocol";

export function formatStatus(plugins: PluginInfo[], role: string, port: number): string {
  if (!plugins.length) {
    return [
      `Figkit ${role} on port ${port}. No Figma file connected.`,
      "In Figma: open the file and run the Figkit plugin from the Plugins menu. Keep the plugin window open. Not installed yet? figkit setup shows where to get it. Run figkit doctor to diagnose the connection.",
    ].join("\n");
  }
  const lines = [`Figkit ${role} on port ${port}. Connected files (most recently active first):`];
  for (const p of plugins) {
    lines.push(`- "${p.fileName}"${p.fileKey ? ` (key ${p.fileKey})` : ""} · page "${p.pageName}" · ${p.editorType} · plugin ${p.pluginVersion}`);
    if (p.hidden) lines.push("    Figma is in the background: screenshots and image exports wait until its window/tab is visible");
    else if (p.frozen) lines.push("    Figma isn't drawing (its window is covered, or the plugin window is minimized): screenshots may use the SVG export");
    if (p.selection.length) {
      for (const s of p.selection.slice(0, 8)) lines.push(`    selected: ${s.type.toLowerCase()} "${s.name}" #${s.id} ${s.w}×${s.h}`);
      if (p.selection.length > 8) lines.push(`    … +${p.selection.length - 8} more selected`);
    } else lines.push("    nothing selected");
  }
  return lines.join("\n");
}

function outlineLines(nodes: OutlineNode[], depth: number, out: string[]): void {
  for (const node of nodes) {
    const more = node.childCount ? ` (+${node.childCount})` : "";
    out.push(`${"  ".repeat(depth)}${node.type.toLowerCase()} "${node.name}" #${node.id} ${node.w}×${node.h}${more}`);
    if (node.children) outlineLines(node.children, depth + 1, out);
  }
}

export function formatOutline(o: OutlineResult): string {
  const out = [`"${o.fileName}" — pages:`];
  for (const p of o.pages) {
    const current = p.id === o.currentPageId ? " (current)" : "";
    if (!p.nodes) {
      out.push(`page "${p.name}" #${p.id}${current}`);
      continue;
    }
    out.push(`page "${p.name}" #${p.id}${current} — ${p.nodes.length} top-level layers`);
    outlineLines(p.nodes, 1, out);
  }
  return out.join("\n");
}

export function formatCss(res: { nodes: { id: string; name: string; type: string; css: Record<string, string> }[] }): string {
  return res.nodes
    .map((x) => `/* ${x.type.toLowerCase()} "${x.name}" #${x.id} */\n${Object.entries(x.css).map(([k, v]) => `${k}: ${v};`).join("\n")}`)
    .join("\n\n");
}

export function formatMatches(r: { matches: FindMatch[]; truncated: boolean }): string {
  if (!r.matches.length) return "No matches.";
  const out = r.matches.map((m) => {
    const path = [m.page, ...m.path].filter(Boolean).join(" › ");
    const text = m.text !== undefined ? ` ${JSON.stringify(m.text)}` : "";
    return `${m.type.toLowerCase()} "${m.name}" #${m.id} ${m.w}×${m.h}${text} — ${path}`;
  });
  if (r.truncated) out.push("… more matches; narrow the query, page or type.");
  return out.join("\n");
}

/* ------------------------------------------------------------------ */
/* Tokens                                                              */
/* ------------------------------------------------------------------ */

function tokenValue(v: unknown, type: string): string {
  if (v && typeof v === "object" && "alias" in (v as Record<string, unknown>)) {
    const a = v as { alias: string; aliasWeb?: string };
    return `{${a.alias}}`;
  }
  if (typeof v === "number") return type === "FLOAT" ? n(v) : String(v);
  return typeof v === "string" ? (v.startsWith("#") ? v : JSON.stringify(v)) : JSON.stringify(v);
}

export function cssVarName(name: string, web?: string): string {
  const m = web?.match(/var\((--[^)]+)\)/);
  if (m) return m[1]!;
  return `--${name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;
}

function matches(filter: string | undefined, name: string): boolean {
  return !filter || name.toLowerCase().includes(filter.toLowerCase());
}

export function formatTokens(t: TokensResult, format: "list" | "css" | "json", filter?: string): string {
  if (format === "json") {
    const out = {
      collections: t.collections.map((c) => ({ ...c, variables: c.variables.filter((v) => matches(filter, v.name)) })),
      styles: Object.fromEntries(Object.entries(t.styles).map(([k, list]) => [k, list.filter((s) => matches(filter, s.name))])),
    };
    return JSON.stringify(out, null, 1);
  }
  const lines: string[] = [];
  if (format === "css") {
    type Col = TokensResult["collections"][number];
    type Entry = { col: Col; v: Col["variables"][number]; base: string; css: string };
    const entries: Entry[] = [];
    for (const c of t.collections) {
      for (const v of c.variables) {
        if (!matches(filter, v.name) || (v.type !== "COLOR" && v.type !== "FLOAT" && v.type !== "STRING")) continue;
        const base = cssVarName(v.name, v.web);
        entries.push({ col: c, v, base, css: base });
      }
    }
    // The same CSS custom property in two collections (or two names that slug alike) would
    // silently override each other in :root: prefix both with their collection name.
    const count = new Map<string, number>();
    for (const e of entries) count.set(e.base, (count.get(e.base) ?? 0) + 1);
    const taken = new Set<string>();
    for (const e of entries) if (count.get(e.base) === 1) taken.add(e.base);
    let renamed = false;
    for (const e of entries) {
      if (count.get(e.base) === 1) continue;
      renamed = true;
      const stem = `--${e.col.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "collection"}-${e.base.replace(/^--/, "")}`;
      let name = stem;
      for (let i = 2; taken.has(name); i++) name = `${stem}-${i}`;
      taken.add(name);
      e.css = name;
    }
    const byName = new Map<string, Entry[]>();
    for (const e of entries) {
      const list = byName.get(e.v.name);
      if (list) list.push(e);
      else byName.set(e.v.name, [e]);
    }
    const byId = new Map<string, Entry>();
    for (const e of entries) if (!byId.has(e.v.id)) byId.set(e.v.id, e);
    const aliasTarget = (a: { alias: string; aliasWeb?: string; aliasId?: string }, col: Col): string => {
      // The plugin records the target variable's id, so an alias resolves to the right
      // collection even when two collections define variables with the same name.
      const byVar = a.aliasId ? byId.get(a.aliasId) : undefined;
      if (byVar) return byVar.css;
      const list = byName.get(a.alias) ?? [];
      const target = list.find((e) => e.col === col) ?? (list.length === 1 ? list[0] : undefined);
      return target ? target.css : cssVarName(a.alias, a.aliasWeb);
    };
    if (renamed) lines.push("/* duplicate CSS variable names are prefixed with their collection name */");
    for (const c of t.collections) {
      const vars = entries.filter((e) => e.col === c);
      if (!vars.length) continue;
      c.modes.forEach((mode, i) => {
        const sel = i === 0 ? ":root" : `[data-theme="${mode.name.toLowerCase().replace(/\s+/g, "-")}"]`;
        lines.push(`/* ${c.name} — ${mode.name} */`, `${sel} {`);
        for (const e of vars) {
          const raw = e.v.values[mode.id];
          let value: string;
          if (raw && typeof raw === "object" && "alias" in (raw as Record<string, unknown>)) {
            const a = raw as { alias: string; aliasWeb?: string; aliasId?: string };
            value = `var(${aliasTarget(a, c)})`;
          } else if (typeof raw === "number") {
            const px = e.v.scopes?.some((s) => /OPACITY|FONT_WEIGHT|LINE_HEIGHT/.test(s)) ? "" : "px";
            value = `${n(raw)}${px}`;
          } else value = typeof raw === "string" && !raw.startsWith("#") ? JSON.stringify(raw) : String(raw);
          lines.push(`  ${e.css}: ${value};`);
        }
        lines.push("}");
      });
    }
  } else {
    for (const c of t.collections) {
      const vars = c.variables.filter((v) => matches(filter, v.name));
      if (!vars.length) continue;
      lines.push(`${c.name}${c.remote ? " (library)" : ""} — modes: ${c.modes.map((m) => m.name).join(" | ")}`);
      for (const v of vars) {
        const values = c.modes.map((m) => tokenValue(v.values[m.id], v.type));
        const uniq = new Set(values);
        lines.push(`  ${v.name} = ${uniq.size === 1 ? values[0] : values.join(" | ")}${v.web ? `  ${v.web}` : ""}${v.description ? `  — ${v.description.slice(0, 80)}` : ""}`);
      }
    }
  }
  const styleLines: string[] = [];
  for (const s of t.styles.text.filter((x) => matches(filter, x.name))) {
    const st = s.style as Record<string, any>;
    const lh = st.lineHeight?.unit === "AUTO" ? "normal" : st.lineHeight?.unit === "PERCENT" ? `${n(st.lineHeight.value)}%` : n(st.lineHeight?.value ?? 0);
    const ls = st.letterSpacing?.value ? (st.letterSpacing.unit === "PERCENT" ? ` ls:${n(st.letterSpacing.value / 100, 4)}em` : ` ls:${n(st.letterSpacing.value)}px`) : "";
    styleLines.push(`  text ${s.name} = ${st.fontFamily} "${st.fontStyle}" ${n(st.fontSize)}/${lh}${ls}`);
  }
  for (const s of t.styles.paint.filter((x) => matches(filter, x.name))) {
    const paints = s.paints as { type: string; color?: { r: number; g: number; b: number; a?: number }; opacity?: number }[];
    const desc = paints
      .map((p) => {
        if (p.type === "SOLID" && p.color) {
          const h = (x: number) => Math.round(x * 255).toString(16).padStart(2, "0");
          const a = (p.color.a ?? 1) * (p.opacity ?? 1);
          return `#${h(p.color.r)}${h(p.color.g)}${h(p.color.b)}${a < 0.999 ? h(a) : ""}`;
        }
        return p.type.toLowerCase();
      })
      .join(", ");
    styleLines.push(`  paint ${s.name} = ${desc}`);
  }
  for (const s of t.styles.effect.filter((x) => matches(filter, x.name))) {
    styleLines.push(`  effect ${s.name} = ${(s.effects as { type: string }[]).map((e) => e.type.toLowerCase()).join(", ")} (see get_design for CSS)`);
  }
  if (styleLines.length) lines.push(format === "css" ? "/* styles */" : "styles:", ...styleLines.map((l) => (format === "css" ? `/*${l} */` : l)));
  if (!lines.length) return filter ? `No local variables or styles match "${filter}".` : "This file has no local variables or styles (library tokens show up in get_design output).";
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Diff                                                                */
/* ------------------------------------------------------------------ */

function briefLine(b: DiffBrief): string {
  const parts = [`#${b.id}`, b.kind];
  if (!isDefaultName(b.name)) parts.push(JSON.stringify(b.name));
  parts.push(`${n(b.w)}×${n(b.h)}`);
  if (b.hidden) parts.push("hidden");
  if (b.text !== undefined) parts.push(JSON.stringify(b.text));
  if (b.layers) parts.push(`(+${b.layers - 1} more layers)`);
  if (b.component) parts.push(`(in component ${JSON.stringify(b.component)})`);
  return parts.join(" ");
}

export function formatDiff(d: DiffData): string {
  const tokens = d.tokens ?? [];
  const components = d.components ?? [];
  const warnings = d.warnings ?? [];
  const total = d.changed.length + d.added.length + d.removed.length + tokens.length + components.length;
  const saved = d.baseline?.savedAt ? `baseline saved ${d.baseline.savedAt}` : "";
  const out = [`diff: ${d.title}`];
  if (!total) {
    out.push(`no changes (${d.layers.new} layers compared${saved ? `; ${saved}` : ""})`);
    for (const w of warnings) out.push(`warning: ${w}`);
    if (d.updated) out.push(`baseline updated: ${d.updated}`);
    return out.join("\n");
  }
  const parts = [`changed ${d.changed.length}`, `added ${d.added.length}`, `removed ${d.removed.length}`];
  if (tokens.length) parts.push(`tokens ${tokens.length}`);
  if (components.length) parts.push(`components ${components.length}`);
  out.push(`${parts.join(", ")} (${d.layers.old} → ${d.layers.new} layers${saved ? `; ${saved}` : ""})`);
  for (const w of warnings) out.push(`warning: ${w}`);
  if (d.updated) out.push(`baseline updated: ${d.updated}`);
  const val = (v: string | undefined) => (v === undefined ? "(none)" : v);
  if (d.changed.length) {
    out.push("", "## changed");
    for (const c of d.changed) {
      const name = isDefaultName(c.name) ? "" : ` ${JSON.stringify(c.name)}`;
      const comp = c.component ? ` (in component ${JSON.stringify(c.component)})` : "";
      out.push(`~ #${c.id} ${c.kind}${name}${comp}`);
      for (const ch of c.changes) {
        if (ch.key === "glyph") {
          out.push("    glyph: changed (the vector graphic differs; re-export the asset)");
          continue;
        }
        let line = `    ${ch.key}: ${val(ch.from)} → ${val(ch.to)}`;
        if (ch.key === "hidden" && ch.to === "false") line += ` (figkit design #${c.id} shows its layers)`;
        out.push(line);
      }
    }
  }
  if (tokens.length) {
    out.push("", "## tokens");
    const clipVal = (v: string | undefined) => (v === undefined ? "(none)" : v.length > 160 ? `${v.slice(0, 160)}…` : v);
    for (const t of tokens) {
      const ids = t.layers.slice(0, 8).map((id) => `#${id}`).join(" ");
      const more = t.layers.length > 8 ? ` +${t.layers.length - 8} more` : "";
      const label = t.field === "value" ? t.ref : `${t.ref} ${t.field}`;
      out.push(`  ${label}: ${clipVal(t.from)} → ${clipVal(t.to)} — layers: ${ids}${more}`);
    }
  }
  if (components.length) {
    out.push("", "## components");
    for (const c of components) {
      const mark = c.status === "added" ? "+" : c.status === "removed" ? "-" : "~";
      out.push(`${mark} #${c.id} component ${JSON.stringify(c.name)}`);
      for (const ch of c.changes) out.push(`    ${ch.key}: ${val(ch.from)} → ${val(ch.to)}`);
    }
  }
  if (d.added.length) {
    out.push("", "## added");
    for (const b of d.added) out.push(`+ ${briefLine(b)}`);
  }
  if (d.removed.length) {
    out.push("", "## removed");
    for (const b of d.removed) out.push(`- ${briefLine(b)}`);
  }
  return out.join("\n");
}
