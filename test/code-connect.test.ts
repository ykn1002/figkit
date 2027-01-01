import { describe, expect, it } from "vitest";
import { formatCodeConnect, isCodeConnectFile, nodeIdOf, parseCodeConnect } from "../src/tools/code-connect";

describe("code connect", () => {
  it("reads node ids from Figma URLs", () => {
    expect(nodeIdOf("https://www.figma.com/design/KEY/Shop?node-id=12-34")).toBe("12:34");
    expect(nodeIdOf("https://www.figma.com/design/KEY/Shop?node-id=12%3A34&m=dev")).toBe("12:34");
    expect(nodeIdOf("https://www.figma.com/design/KEY/Shop")).toBeUndefined();
  });

  it("parses legacy figma.connect calls with props and component names", () => {
    const src = `
import figma from '@figma/code-connect'
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', {
  props: {
    variant: figma.enum('Variant', { Primary: 'primary' }),
    label: figma.string('Label'),
  },
  example: ({ variant, label }) => <Button variant={variant}>{label}</Button>,
})
figma.connect(UI.IconButton, "https://www.figma.com/design/KEY/Shop?node-id=9-1&m=dev", {
  props: { icon: figma.instance('Icon') },
})
figma.connect('https://www.figma.com/design/KEY/Shop?node-id=5-2', {
  example: () => <button>click</button>,
})
`;
    const entries = parseCodeConnect(src, "src/Button.figma.tsx");
    expect(entries.map((e) => [e.nodeId, e.component, e.props])).toEqual([
      ["7:1", "Button", ["variant", "label"]],
      ["9:1", "IconButton", ["icon"]],
      ["5:2", "Button", []],
    ]);
    expect(entries[0]!.mappings).toEqual({ variant: { Primary: "primary" } });
    expect(formatCodeConnect(entries[0]!)).toBe("Button (src/Button.figma.tsx; props: variant, label; variant: Primary→primary)");
  });

  it("parses template files with a header comment", () => {
    const src = `// url=https://www.figma.com/file/KEY/Shop?node-id=5-2
// source=src/components/Icon.tsx
// component=Icon
import figma from 'figma'
const instance = figma.selectedInstance
const size = instance.getEnum('Size', { Small: 'sm', Large: 'lg' })
const label = instance.getString('Label')
const disabled = instance.getBoolean('Disabled')
export default { example: figma.code\`<Icon />\`, imports: [], id: 'icon' }
`;
    const entries = parseCodeConnect(src, "src/Icon.figma.ts");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      nodeId: "5:2",
      component: "Icon",
      source: "src/components/Icon.tsx",
      props: ["Size", "Label", "Disabled"],
      mappings: { Size: { Small: "sm", Large: "lg" } },
    });
    expect(formatCodeConnect(entries[0]!)).toBe("Icon (src/components/Icon.tsx; props: Size, Label, Disabled; Size: Small→sm, Large→lg)");
  });

  it("ignores figma.connect text inside comments and strings", () => {
    const src = `// figma.connect(Comment, 'https://www.figma.com/design/KEY/Shop?node-id=1-1')
/* figma.connect(Block, 'https://www.figma.com/design/KEY/Shop?node-id=2-2') */
const s = "figma.connect(Str, 'https://www.figma.com/design/KEY/Shop?node-id=3-3')"
figma.connect(Real, 'https://www.figma.com/design/KEY/Shop?node-id=4-4')`;
    expect(parseCodeConnect(src, "src/Real.figma.tsx").map((e) => [e.nodeId, e.component])).toEqual([["4:4", "Real"]]);
  });

  it("handles aliased imports, block/# headers, non-JS template files and commented helpers", () => {
    const aliased = `import f from '@figma/code-connect'
f.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', { props: { label: f.string('Label') } })`;
    expect(parseCodeConnect(aliased, "src/Button.figma.tsx").map((e) => [e.nodeId, e.component, e.props])).toEqual([["7:1", "Button", ["label"]]]);

    const direct = `const connect = figma.connect
connect(Link, 'https://www.figma.com/design/KEY/Shop?node-id=8-1', { props: { href: f.string('Href') } })`;
    expect(parseCodeConnect(direct, "src/Link.figma.tsx").map((e) => [e.nodeId, e.component, e.props])).toEqual([["8:1", "Link", ["href"]]]);

    const spread = `const shared = { label: figma.string('Label') }
const config = { props: { ...shared, icon: figma.instance('Icon') }, example: () => <Button /> }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=9-1', config)`;
    expect(parseCodeConnect(spread, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["9:1", ["label", "icon"]]]);

    const commented = `// const config = { props: { fake: 1 } }
const config = { props: { real: 1 } }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-2', config)`;
    expect(parseCodeConnect(commented, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["7:2", ["real"]]]);

    const regex = `const pattern = /const config = { props: { fake: 1 } }/
const config = { props: { real: 1 } }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-3', config)`;
    expect(parseCodeConnect(regex, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["7:3", ["real"]]]);

    const nestedFn = `export default function run() {
  const config = { props: { inside: 1 } }
  figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-5', config)
}`;
    expect(parseCodeConnect(nestedFn, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["7:5", ["inside"]]]);

    const localShadow = `const config = { props: { global: 1 } }
function run() {
  const config = { props: { local: 1 } }
  figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-6', config)
}`;
    expect(parseCodeConnect(localShadow, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["7:6", ["local"]]]);

    const shadow = `const config = { props: { real: 1 } }
function make() { const config = { props: { fake: 1 } }; return config }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-4', config)`;
    expect(parseCodeConnect(shadow, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["7:4", ["real"]]]);

    const pyComment = `# url=https://www.figma.com/design/KEY/Shop?node-id=3-7
# figma.connect(Fake, 'https://www.figma.com/design/KEY/Shop?node-id=9-9', { props: { fake: 1 } })`;
    expect(parseCodeConnect(pyComment, "card.figma.py").map((e) => [e.nodeId, e.props])).toEqual([["3:7", []]]);

    const swift = `// url=https://www.figma.com/design/KEY/Shop?node-id=3-8
// component=Card
let size = instance.enum("Size", {})`;
    expect(parseCodeConnect(swift, "card.figma.swift").map((e) => [e.nodeId, e.props])).toEqual([["3:8", ["Size"]]]);

    const dollar = `const $cfg = { props: { label: figma.string('Label') } }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=6-1', $cfg)`;
    expect(parseCodeConnect(dollar, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["6:1", ["label"]]]);

    const named = `import { connect } from '@figma/code-connect'
connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=6-2', { props: { label: 1 } })`;
    expect(parseCodeConnect(named, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["6:2", ["label"]]]);

    const req = `require('@figma/code-connect').connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=6-3', { props: { label: 1 } })`;
    expect(parseCodeConnect(req, "src/Button.figma.tsx").map((e) => [e.nodeId, e.props])).toEqual([["6:3", ["label"]]]);

    const block = `/*
 * url=https://www.figma.com/design/KEY/Shop?node-id=5-2
 * source=src/Icon.tsx
 * component=Icon
 */
// instance.getString('Commented')
const label = instance.getString('Label')
export default {}`;
    expect(parseCodeConnect(block, "src/Icon.figma.ts")).toEqual([
      expect.objectContaining({ nodeId: "5:2", component: "Icon", source: "src/Icon.tsx", props: ["Label"] }),
    ]);

    const py = `# url=https://www.figma.com/design/KEY/Shop?node-id=3-4
# component=Card
# instance.get_string('Commented')
label = instance.get_string('Label')
disabled = instance.get_boolean('Disabled')`;
    expect(parseCodeConnect(py, "card.figma.py")).toEqual([expect.objectContaining({ nodeId: "3:4", component: "Card", props: ["Label", "Disabled"] })]);
    expect(isCodeConnectFile("card.figma.py")).toBe(true);
    expect(isCodeConnectFile("card.figma.swift")).toBe(true);
  });

  it("resolves enum mapping spreads and constant expressions", () => {
    const legacy = `
const BRAND = 'brand'
const Sizes = { Small: 'sm', Large: 'lg' }
const shared = { Primary: BRAND, Secondary: 'sec' + 'ondary' }
const prefix = 'btn-'
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', {
  props: {
    variant: figma.enum('Variant', {
      ...shared,
      ...{ Inline: 'in' },
      Large: Sizes.Large,
      Small: \`\${prefix}sm\`,
      Dynamic: getValue('x'),
    }),
    size: figma.enum('Size', { ...shared, Primary: 'override' }),
  },
})
`;
    const entries = parseCodeConnect(legacy, "src/Button.figma.tsx");
    expect(entries[0]!.mappings).toEqual({
      variant: {
        Primary: "brand",
        Secondary: "secondary",
        Inline: "in",
        Large: "lg",
        Small: "btn-sm",
        Dynamic: "getValue('x')",
      },
      size: { Primary: "override", Secondary: "secondary" },
    });

    const template = `// url=https://www.figma.com/design/KEY/Shop?node-id=5-2
// component=Icon
const sizes = { Small: 'sm' }
const prefix = 'icon-'
const size = instance.getEnum('Size', { ...sizes, Large: \`\${prefix}lg\`, Dynamic: compute() })
`;
    const t = parseCodeConnect(template, "src/Icon.figma.ts");
    expect(t[0]!.mappings).toEqual({ Size: { Small: "sm", Large: "icon-lg", Dynamic: "compute()" } });
  });

  it("resolves enum mappings from variables, member chains, spreads and TS enums", () => {
    const src = `
const base = { Small: 'sm' }
const Sizes = { ...base, Large: 'lg' }
const Theme = { Size: { XL: 'xl' } }
const groups = { variant: { Primary: 'primary' } }
enum Kind { Info = 'info', Warn = 'warn' }
const map = { Ghost: 'ghost' }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', {
  props: {
    size: figma.enum('Size', { Small: Sizes.Small, Large: Sizes.Large, XL: Theme.Size.XL }),
    kind: figma.enum('Kind', { Info: Kind.Info, Warn: Kind.Warn }),
    variant: figma.enum('Variant', { ...groups.variant }),
    state: figma.enum('State', map),
  },
})
`;
    const entries = parseCodeConnect(src, "src/Button.figma.tsx");
    expect(entries[0]!.mappings).toEqual({
      size: { Small: "sm", Large: "lg", XL: "xl" },
      kind: { Info: "info", Warn: "warn" },
      variant: { Primary: "primary" },
      state: { Ghost: "ghost" },
    });

    const template = `// url=https://www.figma.com/design/KEY/Shop?node-id=5-2
// component=Icon
const map = { Small: 'sm' }
const Theme = { Size: { Large: 'lg' } }
const size = instance.getEnum('Size', map)
const variant = instance.getEnum('Variant', { Large: Theme.Size.Large })
`;
    const t = parseCodeConnect(template, "src/Icon.figma.ts");
    expect(t[0]!.mappings).toEqual({ Size: { Small: "sm" }, Variant: { Large: "lg" } });
  });

  it("resolves TS enum member references and auto numeric members", () => {
    const src = `
enum Size { Small = 'sm', Tiny = Small }
enum Level { Low, Mid, High }
enum Mixed { A = 5, B }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', {
  props: {
    size: figma.enum('Size', { Small: Size.Small, Tiny: Size.Tiny }),
    level: figma.enum('Level', { Low: Level.Low, Mid: Level.Mid, High: Level.High }),
    mixed: figma.enum('Mixed', { A: Mixed.A, B: Mixed.B }),
  },
})
`;
    const entries = parseCodeConnect(src, "src/Button.figma.tsx");
    expect(entries[0]!.mappings).toEqual({
      size: { Small: "sm", Tiny: "sm" },
      level: { Low: "0", Mid: "1", High: "2" },
      mixed: { A: "5", B: "6" },
    });
  });

  it("resolves variables and spreads in non-JS templates", () => {
    const py = `# url=https://www.figma.com/design/KEY/Shop?node-id=5-2
# component=Card
shared = {"Small": "sm"}  # map with a "}" and ' inside the comment
extra = {**shared, "Large": "lg"}
size = instance.get_enum("Size", extra)
variant = instance.get_enum("Variant", {**shared, "Ghost": "ghost"})
`;
    const p = parseCodeConnect(py, "card.figma.py");
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ nodeId: "5:2", component: "Card", props: ["Size", "Variant"] });
    expect(p[0]!.mappings).toEqual({
      Size: { Small: "sm", Large: "lg" },
      Variant: { Small: "sm", Ghost: "ghost" },
    });

    const swift = `// url=https://www.figma.com/design/KEY/Shop?node-id=5-3
// component=Card
let shared = ["Small": "sm"]
let size = instance.enum("Size", shared)
let variant = instance.enum("Variant", ["Small": "sm", "Large": "lg"])
`;
    const s = parseCodeConnect(swift, "card.figma.swift");
    expect(s[0]!.mappings).toEqual({
      Size: { Small: "sm" },
      Variant: { Small: "sm", Large: "lg" },
    });

    const kt = `// url=https://www.figma.com/design/KEY/Shop?node-id=5-4
// component=Card
val shared = { Small: "sm" }
val size = instance.getEnum("Size", shared)
`;
    const k = parseCodeConnect(kt, "card.figma.kt");
    expect(k[0]!.mappings).toEqual({ Size: { Small: "sm" } });
  });

  it("uses the later prop spread when props collide", () => {
    const src = `
const shared = { variant: figma.enum('Variant', { Primary: 'old' }) }
const first = { props: { ...shared, variant: figma.enum('Variant', { Primary: 'new' }), label: 1 } }
const second = { props: { variant: figma.enum('Variant', { Primary: 'direct' }), ...shared } }
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-1', first)
figma.connect(Button, 'https://www.figma.com/design/KEY/Shop?node-id=7-2', second)
`;
    const entries = parseCodeConnect(src, "src/Button.figma.tsx");
    expect(entries.map((e) => [e.nodeId, e.props])).toEqual([
      ["7:1", ["variant", "label"]],
      ["7:2", ["variant"]],
    ]);
    expect(entries[0]!.mappings).toEqual({ variant: { Primary: "new" } });
    expect(entries[1]!.mappings).toEqual({ variant: { Primary: "old" } });
  });

  it("skips URLs without a node id", () => {
    expect(parseCodeConnect(`figma.connect(Button, 'https://www.figma.com/design/KEY/Shop')`, "Button.figma.tsx")).toEqual([]);
  });
});
