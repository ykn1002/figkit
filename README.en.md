<p align="center"><img src="docs/figkit.svg" width="112" height="112" alt=""></p>

<h1 align="center">Figkit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@ykn1002/figkit"><img src="https://img.shields.io/npm/v/@ykn1002/figkit.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js 20+">
</p>

<p align="center"><a href="README.md">中文</a> | English</p>

Figkit is a Figma toolchain for coding agents: a `figkit` CLI, a Figma desktop plugin, and an optional MCP server. It condenses a design into structured text an agent can work from directly, and can edit Figma files declaratively with JSON ops through `figkit apply`. For everyday work — reading designs, editing designs and reading comments — it can largely replace the official Figma MCP.

<p align="center"><img src="docs/demo.gif" alt="figkit design and figkit apply demo" width="860"></p>

## Features

- **Read designs**: `figkit design` prints a compact layer tree — auto layout (flex/grid), exact sizes and CSS values, design tokens by name, component definitions with per-instance overrides; supports a token budget, variable-mode resolution, and optional asset export.
- **Match your codebase**: when run in a project it scans CSS/SCSS/Less variables, Tailwind themes, text-style classes, components and icons, and points design colours, fonts and components at what the project already has (`--project` picks a folder or turns this off).
- **Inspect**: `outline` lists pages and top-level frames, `find` searches layers or text, `css` prints Figma Dev Mode CSS, `tokens` exports variables and styles, `screenshot` renders PNGs.
- **Export assets**: `assets` writes icons as SVG, images as their original files and pattern tiles as PNG, deduplicated and reusing icons the project already has.
- **Write to Figma**: `figkit apply` runs a JSON ops list covering nodes, text, fills/strokes/effects/images, vectors, variables/collections/modes, styles, components/instances/variants/properties, prototype reactions and pages; preflight first, one undo step per batch.
- **Diff changes**: `figkit design --save` stores a baseline; `figkit diff` lists only changed layers and tokens.
- **Comments**: `figkit comments` reads comments and replies through the Figma REST API (needs a token).
- **Pixel comparison**: `figkit compare` renders your implementation and pixel-diffs it against Figma, naming differing layers (optional; needs a local browser).
- **Diagnostics and logs**: `figkit status` / `figkit doctor` diagnose the connection; logs go to `$TMPDIR/figkit/hub.log`.

## Compared with the official Figma MCP

For everyday work — reading designs, editing designs and reading comments — Figkit can largely replace the official Figma MCP. The differences:

| Capability | Figkit | Official Figma MCP |
|---|---|---|
| Read designs | `figkit design` prints a compact layer tree and maps tokens to your CSS / Tailwind / components | `get_design_context` / `get_metadata` / `get_variable_defs` |
| Screenshots and assets | `screenshot`, `assets` | `get_screenshot`, `download_assets` |
| Write to Figma | `figkit apply` declarative JSON ops: preflight, one undo step per batch, plugin write approval | `use_figma` runs arbitrary Plugin API JS — more expressive |
| Comments | `comments` reads comments and replies (read-only) | `get_comments`, `set_comment_resolved_state` |
| New files, FigJam / Slides / Make / Spec | Not supported | Supported |
| Code Connect, design-system search, shaders / 3D / motion, image / diagram generation | Not supported | Supported |
| Runtime | Local CLI + Figma desktop plugin (patched Figma for view-only files) | Official MCP server (desktop or remote) |
| Quota | Local, no extra call quota | Subject to your Figma plan quota |
| Read-only Plugin API fields | `openTypeFeatures`, `annotations`, `flowStartingPoints` cannot be written | Same when writing through `use_figma` |

## Setup

Requirements: Node.js 20+ and the Figma desktop app (Figma only runs imported plugins in the desktop app).

```bash
npm install -g @ykn1002/figkit
figkit setup --skills-dir ~/.claude/skills
```

`figkit setup`:

1. Links the bundled `figkit` skill into the given skills folder (without `--skills-dir` it uses `$FIGKIT_SKILLS_DIR`, then `$CLAUDE_CONFIG_DIR/skills`; if none is set it only prints the path)
2. Prints the plugin manifest path: import it once in Figma via `Plugins → Development → Import plugin from manifest…`
3. Checks for a browser for `compare --url` (Chrome / Playwright Chromium)

After that, run `Plugins → Development → Figkit` in Figma and keep its small window open. The first `figkit` command starts a local hub (default `127.0.0.1:38451`); it exits after an hour without requests.

> **View-only files need patched Figma**: for files where you only have view/comment access, Figma hides the `Plugins → Development → Import plugin from manifest…` entry. In that case, use [sublimter/figma-plugins-patch](https://github.com/sublimter/figma-plugins-patch) to build a separate copy (it neither touches your original Figma nor changes file permissions) and import `$(npm root -g)/figkit/plugin/manifest.json` there; see the `figma-design` skill for the full steps.

Optional MCP server (for clients without a shell): `claude mcp add --scope user figkit -- figkit mcp`.

## Quick start

Read a frame (from your project root):

```bash
figkit design "https://www.figma.com/design/<fileKey>/<name>?node-id=12-34" -d src/assets --screenshot
```

You can also pass a node id (`12:34`), or omit the target to use the current Figma selection. `figkit format` explains the `design` output legend; the full format is in [docs/FORMAT.md](docs/FORMAT.md).

Edit Figma:

```bash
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

## Commands

A target is a Figma URL (quoted), a node id (`12:34`), or nothing for the current selection. With several files connected, pass the global `--file NAME|KEY`; `--port N` or `FIGKIT_PORT` changes the hub port.

| Command | Description |
|---|---|
| `figkit design [target]` | Read the layer tree. `--budget N` token budget (default 8000); `-d DIR` also export assets; `--screenshot` include a PNG; `--project DIR\|none` scan the codebase; `--mode COLLECTION=MODE` resolve variables under a mode; `--save [FILE]` save a baseline; `--all-components` include unused components in the baseline; `--json`. |
| `figkit diff [target]` | Compare against a `design --save` baseline: added, removed and changed layers, token and component-definition changes. `--base FILE`, `--update`, `--all-components`, `--json`. |
| `figkit screenshot [target]` | Render PNG (up to 2×, tiled when tall). `-o PATH`, `--scale N`, `--full PATH`, `--json`. |
| `figkit assets [target]` | Export icons as SVG, images as original files and pattern tiles as PNG, deduplicated. `-d DIR` (default `figma-assets`), `--as auto\|svg\|png`, `--scale N`, `--current-color`, `--skip-images`, `--prefix NAME`, `--project DIR`, `--json`. |
| `figkit compare [target]` | Pixel-diff your implementation against Figma and list differing layers. `--url URL --selector CSS [--wait-for CSS]` or `--image PNG`; `--threshold N`, `-o PATH`, `--json`. |
| `figkit tokens` | List variables and styles. `--format list\|css\|json`, `--filter TEXT`, `--json`. |
| `figkit outline` | List pages and top-level frames. `--page NAME\|*`, `--depth N`, `--json`. |
| `figkit find <query>` | Search layers. `--text` search text content, `--type TYPE`, `--page NAME`, `--within ID`, `--limit N`, `--json`. |
| `figkit css <target>` | Print Figma Dev Mode CSS. `--json`. |
| `figkit status` | Connected files and selections. `--json`, `--verbose` (same as `doctor`). |
| `figkit doctor` | Diagnose CLI / hub / Figma / plugin connection. `--json`. |
| `figkit apply <FILE\|->` | Run a JSON ops list. `--dry-run`, `--continue`, `--json`. |
| `figkit comments [target]` | Read comments and replies. `--unresolved`, `--node ID`, `--cache-ttl SEC`, `--json`. |
| `figkit setup` | Link the skill, show the plugin manifest, check the browser. `--skills-dir DIR`. |
| `figkit update` | Update Figkit to the latest npm release (a git checkout tells you to update with git). |
| `figkit serve [--idle MIN]` | Run the hub in the foreground (exits after 60 idle minutes by default; 0 = never). |
| `figkit mcp` | Run as an MCP server over stdio. |
| `figkit format` | Print the `design` output legend. |

`design`, `screenshot`, `assets`, `compare`, `tokens`, `outline`, `find`, `css`, `status`, `doctor`, `diff`, `comments` and `apply` all support `--json`.

## Writing to Figma (apply)

`figkit apply` hands a JSON `ops` array to the plugin and runs the ops in order.

### Conventions

- Top level is `{ "ops": [...] }`; every op needs an `op` field.
- Creating ops may declare a batch-unique `ref`, referenced later as `$ref` (`id`, `parent`, `ids`, `variable`, `style`, `component`, `image`, reaction `destinationId`, …).
- `parent` accepts a node id, page id, `$ref` or `page:Page name`.
- Colours are `#rrggbb` / `#rrggbbaa`; `path` for images/SVG is read by the CLI and sent with the request; sizes are px, angles deg, opacity 0–1.
- Variable references accept a variable id, library key, `Collection/Name` (both collection and variable names may contain `/`, e.g. `Memo Color/Light/bg/canvas`) or a unique name; `null` unbinds.

### Supported ops

- **Nodes & structure**: `createNode` (FRAME / RECTANGLE / TEXT / ELLIPSE / LINE / POLYGON / STAR / COMPONENT / SECTION / SLICE), `update`, `setText` (with runs / rangeStyles rich text), `deleteNode`, `select`, `zoomTo`, `reparent`, `reorder`, `clone`, `group`, `ungroup`, `createPage`, `setCurrentPage`, `deletePage`, `setPluginData`
- **Paints / effects / images / vectors**: `uploadImage`, `setImageFill`, `createSvg`, `createVector`, `booleanOp`, `flatten`, `outlineStroke`, `setEffects` (shadow, blur, noise, texture, glass, shader), `setLayoutGrids`, `setGuides`, `applyStyle`
- **Variables & styles**: `createCollection` / `renameCollection` / `deleteCollection`, `addMode` / `renameMode` / `removeMode`, `createVariable` / `setVariableValue` / `updateVariable` / `deleteVariable` / `importVariable`, `setNodeMode` / `clearNodeMode`, `createPaintStyle` / `createTextStyle` / `createEffectStyle` / `createGridStyle`, `updateStyle` / `deleteStyle`, `bindVariable`
- **Components & instances**: `createComponent`, `convertToComponent`, `createInstance` (local id / name / `$ref`, library key, `fromInstance`, `componentSet` + `variant`), `importComponent`, `importComponentSet`, `setInstanceProperties`, `swapComponent`, `resetOverrides`, `detachInstance`, `addComponentProperty` / `editComponentProperty` / `deleteComponentProperty`, `combineVariants`, `setComponentPropertyReferences`
- **Prototype reactions**: `setReactions` (`trigger`, `actions` array, `transition`; `destinationId` accepts `$ref`)

Full field reference, examples and implementation status: [docs/apply-plan.md](docs/apply-plan.md).

### Execution and safety

- **Two-stage validation**: the CLI validates the JSON locally (shape, required fields, colours, ref order, image paths, …) and exits 2 without contacting Figma on bad input; the plugin preflights every op (targets, node types, fonts, variables/styles/component properties, …) and exits 1 without writing anything on failure.
- **Execution**: after preflight, ops run in order; it stops at the first failure by default (`--continue` keeps going); `--json` returns per-op results. All changes in a batch form one undo step in Figma (Cmd+Z); failures are not rolled back, earlier ops stay applied.
- **Write auth**: the hub generates a random write token at startup in `~/.config/figkit/write-token-<port>` (0600); the CLI sends it with `apply`, the hub validates and strips it. The plugin only accepts hubs that declare write support.
- **Plugin write approval**: the plugin window has an `Allow figkit apply to write to this file while this window is open` checkbox, on by default; unticking makes the plugin refuse apply for that window. The plugin cannot verify the localhost hub identity, so untick it when you are not running `figkit apply` yourself.
- **File permissions**: writing to a view-only file (view/comment access) fails; ask for edit access or copy the file to Drafts.
- **Multiple files**: with several Figma files connected, `apply` requires `--file NAME|KEY`.
- **Not possible via the Plugin API**: generating HTML/code into Figma, generating images/charts/shaders (place existing images or reference existing shaders), writing comments or Code Connect, `flowStartingPoints`, `openTypeFeatures`, `annotations`.

## Configuration and environment variables

- **Comments token**: `FIGMA_ACCESS_TOKEN` (or `FIGMA_API_KEY`), or `FIGMA_OAUTH_TOKEN` (`Authorization: Bearer`, expires), or put it in `~/.config/figkit/config.env` (`chmod 600`; also accepts `~/.config/figkit/.env`, `~/.config/figkit.env`, `~/.config/figma-mcp.env`)
- **`FIGKIT_PORT`**: hub port, default 38451
- **`FIGKIT_SKILLS_DIR`**: default skills folder for `figkit setup`
- **`FIGKIT_BROWSER`**: browser path for `compare --url`
- **`FIGKIT_CACHE_DIR`**: cache directory, default `~/.cache/figkit`
- **`FIGKIT_LOG_FILE`**: log file, default `$TMPDIR/figkit/hub.log`
- **`FIGKIT_LOG_LEVEL`**: `debug|info|warn|error|silent`
- **`FIGKIT_DEBUG=1`**: also mirror debug logs to stderr
- **`FIGKIT_NO_UPDATE_CHECK=1`**: disable the daily npm version check
- **`FIGKIT_NO_PROJECT_CACHE=1`**: disable the project-scan cache
- Baseline defaults to `.figkit/baseline.json`; project-scan ignore rules live in `.figkitignore` at the project root (gitignore-style)

## Project layout

```
src/            CLI, hub and tool implementations (design / diff / apply / comments, …)
src/shared/     protocol and apply field vocabulary
plugin/         Figma plugin (src/code.ts, src/apply*.ts, src/ui.html)
skills/         bundled figkit skill
docs/           FORMAT.md (output format), apply-plan.md (apply spec), internals.md
test/           vitest tests and a fake Figma API
```

## Development

```bash
npm ci
npm run check          # typecheck + tests + build
npm run build          # build CLI and plugin
npm run demo           # demo the design output
npm run release:sync   # sync versions, pack and update local skill / agent-kit assets
```

## Documentation

- [docs/FORMAT.md](docs/FORMAT.md): `figkit design` output format
- [docs/apply-plan.md](docs/apply-plan.md): `figkit apply` op list, field spec and implementation status
- [docs/internals.md](docs/internals.md): architecture, security, output fidelity and development notes
- [CHANGELOG.md](CHANGELOG.md): release history

## License

MIT. See [LICENSE](LICENSE).
