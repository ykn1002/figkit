import { describe, expect, it } from "vitest";
import { formatTokens } from "../src/tools/format";
import type { TokensResult } from "../src/shared/protocol";

function tokens(collections: TokensResult["collections"]): TokensResult {
  return { collections, styles: { paint: [], text: [], effect: [], grid: [] } };
}

const LIGHT_DARK = [
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
];

describe("tokens --format css", () => {
  it("keeps plain names when a collection's variables are unique", () => {
    const out = formatTokens(
      tokens([
        {
          id: "VC:1",
          name: "Theme",
          remote: false,
          modes: LIGHT_DARK,
          defaultModeId: "light",
          variables: [
            { id: "V:1", name: "color/bg", type: "COLOR", values: { light: "#ffffff", dark: "#000000" } },
            { id: "V:2", name: "color/text", type: "COLOR", values: { light: { alias: "color/bg" }, dark: "#ffffff" } },
          ],
        },
      ]),
      "css",
    );
    expect(out).toContain("--color-bg: #ffffff;");
    expect(out).toContain("--color-text: var(--color-bg);");
    expect(out).not.toContain("duplicate CSS variable names");
    expect(out).not.toContain("--theme-color-bg");
  });

  it("prefixes names shared by two collections so neither overrides the other", () => {
    const out = formatTokens(
      tokens([
        {
          id: "VC:1",
          name: "Core",
          remote: false,
          modes: [{ id: "default", name: "Default" }],
          defaultModeId: "default",
          variables: [{ id: "V:1", name: "color/bg", type: "COLOR", values: { default: "#111111" } }],
        },
        {
          id: "VC:2",
          name: "Semantic",
          remote: false,
          modes: LIGHT_DARK,
          defaultModeId: "light",
          variables: [
            { id: "V:2", name: "color/bg", type: "COLOR", values: { light: { alias: "color/bg", aliasId: "V:1" }, dark: "#222222" } },
            { id: "V:3", name: "color/on-bg", type: "COLOR", values: { light: "#ffffff", dark: "#000000" } },
          ],
        },
      ]),
      "css",
    );
    expect(out).toContain("/* duplicate CSS variable names are prefixed with their collection name */");
    expect(out).toContain("--core-color-bg: #111111;");
    expect(out).toContain("--semantic-color-bg: var(--core-color-bg);");
    expect(out).toContain("--color-on-bg: #ffffff;");
    expect(out).not.toContain("  --color-bg:");
  });

  it("resolves aliases to renamed targets and disambiguates names that slug alike", () => {
    const out = formatTokens(
      tokens([
        {
          id: "VC:1",
          name: "Tokens",
          remote: false,
          modes: [{ id: "default", name: "Default" }],
          defaultModeId: "default",
          variables: [
            { id: "V:1", name: "space/sm", type: "FLOAT", values: { default: 4 } },
            { id: "V:2", name: "space sm", type: "FLOAT", values: { default: 8 } },
          ],
        },
        {
          id: "VC:2",
          name: "Alias",
          remote: false,
          modes: [{ id: "default", name: "Default" }],
          defaultModeId: "default",
          variables: [{ id: "V:3", name: "space/sm", type: "FLOAT", values: { default: { alias: "space/sm", aliasId: "V:1" } } }],
        },
      ]),
      "css",
    );
    expect(out).toContain("--tokens-space-sm: 4px;");
    expect(out).toContain("--tokens-space-sm-2: 8px;");
    expect(out).toContain("--alias-space-sm: var(--tokens-space-sm);");
  });
});
