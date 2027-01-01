<p align="center"><img src="docs/figkit.svg" width="112" height="112" alt=""></p>

<h1 align="center">Figkit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@ykn1002/figkit"><img src="https://img.shields.io/npm/v/@ykn1002/figkit.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js 20+">
</p>

<p align="center"><a href="README.md">中文</a> | English</p>

Figkit is a Figma toolchain for coding agents: a `figkit` CLI, a Figma desktop plugin and an optional MCP server. It condenses a design into structured text an agent can work from directly, and edits Figma files declaratively with JSON ops.

<p align="center"><img src="docs/demo.gif" alt="figkit design and figkit apply demo" width="860"></p>

## Highlights

- **No call quota, no dependency on the official MCP**: the CLI and Figma desktop plugin talk through a local hub and run entirely locally for reading and writing designs (only reading comments goes through the Figma REST API, which needs a token and is rate-limited) — not through the official Figma MCP service, so there are no call-count or plan quotas to hit.
- **Context-efficient for agents**: `figkit design` condenses a design into a compact layer tree — auto layout (flex/grid), exact sizes and CSS values, tokens, component definitions with per-instance overrides — with an 8000-token budget by default and automatic truncation.
- **Aligned with your codebase**: scans your CSS/SCSS/Less variables, Tailwind theme, text styles, components and icons, and points design colours, fonts and components at what the project already has.
- **Read and write**: `figkit apply` edits Figma declaratively with JSON ops — preflight before writing, one undo step per batch, plugin write approval; `design --save` + `diff` list only changed layers and tokens.
- **Replaces the official Figma MCP for daily use**: reading designs, editing designs and reading comments are covered (see the table below for differences).
- **Open source and extensible**: MIT licensed, with a bundled `figkit` skill for agents and an optional `figkit mcp` for clients without a shell.

## Compared with the official Figma MCP

| Capability | Figkit | Official Figma MCP |
|---|---|---|
| Read designs | `figkit design` prints a compact layer tree and maps tokens to your CSS / Tailwind / components | `get_design_context` / `get_metadata` / `get_variable_defs` |
| Screenshots and assets | `screenshot`, `assets` | `get_screenshot`, `download_assets` |
| Write to Figma | `figkit apply` / MCP `apply` declarative JSON ops: preflight, one undo step per batch, write approval | `use_figma` runs arbitrary Plugin API JS — more expressive |
| Comments | `comments` reads comments and replies (read-only; uses the Figma REST API with a token and Tier 2 rate limits) | `get_comments`, `set_comment_resolved_state` |
| New files, FigJam / Slides / Make / Spec | Not supported | Supported |
| Code Connect | Reads existing Code Connect files in the project and annotates the matching code components and props in `design` output | Reads, creates and uploads mappings |
| Design-system search, shaders / 3D / motion, image / diagram generation | Not supported | Supported |
| Runtime | Local CLI + Figma desktop plugin (patched Figma for view-only files) | Official MCP server (desktop or remote) |
| Quota | Reading/writing designs is local with no call-count or quota limits (comments use the Figma REST API and its rate limits) | Subject to your Figma plan and official MCP quotas |
| Read-only Plugin API fields | `openTypeFeatures`, `annotations`, `flowStartingPoints` cannot be written | Same when writing through `use_figma` |

## Setup

Requirements: Node.js 20+ and the Figma desktop app.

```bash
npm install -g @ykn1002/figkit
figkit setup --skills-dir ~/.claude/skills
```

`figkit setup` links the bundled `figkit` skill, prints the plugin manifest path (import it once in Figma via `Plugins → Development → Import plugin from manifest…`), and checks for a browser for `compare`. After that, run `Plugins → Development → Figkit` in Figma and keep its window open; the first `figkit` command starts a local hub (default `127.0.0.1:38451`).

> View-only files (view/comment access) hide the development plugin entry. The patch scripts are bundled in `tools/figma-plugins-patch/`; follow [docs/figma-patch.md](docs/figma-patch.md) to build a separate Figma copy (it neither touches your original Figma nor changes file permissions) and import `$(npm root -g)/@ykn1002/figkit/plugin/manifest.json` there.

Or install from GitHub Packages (needs a GitHub classic PAT with `read:packages`):

```bash
echo "@ykn1002:registry=https://npm.pkg.github.com" >> ~/.npmrc
echo "//npm.pkg.github.com/:_authToken=<YOUR_GITHUB_TOKEN>" >> ~/.npmrc
npm install -g @ykn1002/figkit
```

Optional MCP server: `claude mcp add --scope user figkit -- figkit mcp` (read tools plus the `apply` write tool).

## Quick start

```bash
# Read a frame (run from your project root to match your codebase)
figkit design "https://www.figma.com/design/<fileKey>/<name>?node-id=12-34" -d src/assets

# Edit Figma declaratively
cat > ops.json <<'EOF'
{
  "ops": [
    { "op": "createNode", "ref": "card", "type": "FRAME", "parent": "page:Home", "width": 353, "height": 150, "radius": 16, "fills": [{ "type": "SOLID", "color": "#ffffff" }] },
    { "op": "createNode", "ref": "title", "type": "TEXT", "parent": "$card", "text": "周末咖啡馆手记", "fontSize": 18, "fills": [{ "type": "SOLID", "color": "#1c1c1e" }] },
    { "op": "setImageFill", "id": "$card", "path": "/tmp/photo.jpg", "scaleMode": "FILL" }
  ]
}
EOF
figkit apply ops.json --dry-run   # validate only, write nothing
figkit apply ops.json             # execute
```

A target is a Figma URL, a node id (`12:34`), or nothing for the current selection; with several files connected, add `--file NAME|KEY`. Output format: [docs/FORMAT.md](docs/FORMAT.md).

## Common commands

| Command | Description |
|---|---|
| `figkit design [target]` | Read the layer tree. `--budget`, `-d DIR` export assets, `--project DIR\|none`, `--mode COLLECTION=MODE`, `--save` save a baseline |
| `figkit diff [target]` | Compare against the baseline: added/removed/changed layers and token changes |
| `figkit outline` / `find <query>` | List pages and frames / search layers and text |
| `figkit tokens` / `css` | List variables and styles / print Dev Mode CSS |
| `figkit assets` / `screenshot` / `compare` | Export icons and images / render PNG / pixel-diff against your implementation |
| `figkit apply <FILE\|->` | Run a JSON ops list. `--dry-run`, `--continue`, `--json` |
| `figkit comments [target]` | Read comments and replies (needs a token) |
| `figkit status` / `doctor` | Check the connection / diagnose issues |
| `figkit setup` / `update` / `serve` / `mcp` / `format` | Environment setup, update, hub, MCP server, output legend |

All read commands support `--json`; run `figkit help` for every option.

## Writing to Figma (apply)

- Top level is `{ "ops": [...] }`; creating ops may declare a `ref`, referenced later as `$ref`; `parent` accepts a node id, page id, `$ref` or `page:Page name`.
- Colours are `#rrggbb` / `#rrggbbaa`; `path` for images/SVG is read by the CLI and sent with the request; variable references accept an id, library key, `Collection/Name` (names may contain `/`) or a unique name.
- Ops cover nodes and structure (`createNode`, `update`, `setText`, `clone`, `group`, `createPage`, …), paints/effects/images/vectors (`setImageFill`, `createSvg`, `booleanOp`, `setEffects`, …), variables and styles (`createVariable`, `bindVariable`, `applyStyle`, …), components and instances (`createComponent`, `createInstance`, `combineVariants`, …) and prototype reactions (`setReactions`). Full list and fields: [docs/apply-plan.md](docs/apply-plan.md).
- **Safety**: CLI local validation (exit 2) → plugin preflight (exit 1, writes nothing) → sequential execution, one undo step per batch; failures are not rolled back and earlier ops stay applied. The hub write token lives at `~/.config/figkit/write-token-<port>` (0600); plugin write approval is on by default.
- **Limits**: writing to a view-only file fails — get edit access or copy it to Drafts; multiple connected files require `--file`; read-only Plugin API fields (`openTypeFeatures`, `annotations`, `flowStartingPoints`) cannot be written, nor can apply generate images/diagrams/HTML, create or upload Code Connect mappings, or write comments.

## Configuration

- Comments token: `FIGMA_ACCESS_TOKEN` (or `FIGMA_API_KEY`) / `FIGMA_OAUTH_TOKEN`, or in `~/.config/figkit/config.env` (`chmod 600`)
- Common environment variables: `FIGKIT_PORT` (hub port, default 38451), `FIGKIT_LOG_LEVEL`, `FIGKIT_DEBUG=1`, `FIGKIT_NO_UPDATE_CHECK=1`; logs default to `$TMPDIR/figkit/hub.log`
- Baseline defaults to `.figkit/baseline.json`; project-scan ignore rules live in `.figkitignore`

## Project layout

```
src/            CLI, hub and tool implementations (design / diff / apply / comments, …)
plugin/         Figma plugin (src/code.ts, src/apply*.ts, src/ui.html)
skills/         bundled figkit skill
tools/          bundled patched-Figma scripts (figma-plugins-patch)
docs/           FORMAT.md, apply-plan.md, figma-patch.md, internals.md
test/           vitest tests and a fake Figma API
```

## Development

```bash
npm ci
npm run check          # typecheck + tests + build
npm run demo           # demo the design output
npm run release:sync   # sync versions, pack and update local skill / agent-kit assets
```

## Documentation

- [docs/FORMAT.md](docs/FORMAT.md): `figkit design` output format
- [docs/apply-plan.md](docs/apply-plan.md): `figkit apply` op list, field spec and implementation status
- [docs/internals.md](docs/internals.md): architecture, security, output fidelity and development notes
- [docs/figma-patch.md](docs/figma-patch.md): full steps for using patched Figma on view-only files (Chinese)
- [CHANGELOG.md](CHANGELOG.md): release history

## License

MIT. See [LICENSE](LICENSE).
