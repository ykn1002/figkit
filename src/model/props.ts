import type { RawPropertyDefinition } from "../shared/raw";

/** Compact text for a SLOT component property's constraints (`slot`, `slot(min:1 max:3)`, …). */
export function slotDefText(d: RawPropertyDefinition): string {
  const s = d.slotSettings;
  const opts: string[] = [];
  if (s?.minChildren !== undefined) opts.push(`min:${s.minChildren}`);
  if (s?.maxChildren !== undefined) opts.push(`max:${s.maxChildren}`);
  if (s?.allowPreferredValuesOnly) opts.push("preferred-only");
  return `slot${opts.length ? `(${opts.join(" ")})` : ""}`;
}
