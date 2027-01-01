---
name: figma-implement
description: Implement a Figma frame or component faithfully in code with the `figkit` CLI (design, assets) and write Figma edits with `figkit apply`. Use when the user shares a Figma link, mentions the selected frame in Figma, or asks to build, match, or edit UI in a Figma design.
---

# Implementing a Figma design with Figkit

`figkit` reads and writes the live Figma file through the Figkit plugin; no Figma MCP server is used. Writes are opt-in with `figkit apply` (needs edit access). `[target]` is a Figma URL (in quotes, because it contains `&`), node ids like `12:34`, or nothing for the current selection. When a session also has the Figkit MCP tools (`get_design`, …), they take the same options.

- **`figkit` is not installed:** ask the user to install Figkit (the `figkit-0.4.0.tgz` bundled with the `figma-design` skill includes this skill) and run `figkit setup --skills-dir <skills folder>`.
- **No Figma file is connected:** ask the user to do what the error says, and wait for them. If the team's `figma-design` skill is installed, follow its patched-Figma launch and plugin steps; otherwise run `figkit doctor` and follow its next steps.
- **A line starting with `figkit:`** (a newer Figkit, or a plugin on another version): pass it on in your report. Updating is up to the user.

## 1. Read

1. Run `figkit format` and read it before the first `figkit design`. It is the legend for the layer tree (sizing, `→`, `src:`, `+N more`, `//` lines), and `figkit design` doesn't repeat it.
2. From the project's root, run `figkit design [target] -d <the project's asset folder>` and read the whole output before writing code. The layer tree and its values are enough to write the code; no screenshot is needed.
   - When the task names several frames or components (a screen and its component set, say), pass every link in this one call. Components and tokens they share are then printed once.
   - `-d` writes the icons the project doesn't have yet as SVG, the images as their original files, and pattern tiles as PNG. Use each layer's `src:` path; you don't need to open the files. Add `--current-color` for monochrome icons that should inherit the text colour, and follow the project's icon conventions (sprite, components). If the project keeps its icons as components rather than files, point `-d` at a scratch folder outside the project and turn the icons you need into components, so no unused SVG files are left behind.
   - Only run `figkit screenshot` (or `figkit design --screenshot`) when the user explicitly asks to look at the design visually.
   - `--components names` gives a smaller output when the codebase already has most of the components.
   - `--mode Collection=Mode` (repeatable) resolves bound variables under another variable mode (e.g. `--mode Theme=Dark`); the header then prints `modes: Theme=Dark`.
   - Before building a part marked `… +N layers not shown`, do what the marker says: `figkit design <id> -d <same folder>`, or a bigger `--budget` when the target itself was cut.
3. Look up what has no `→` in the project's theme object (styled-components, MUI, Chakra…) or tokens file, which Figkit doesn't read.

## 2. Build

- **Components:** use the ones the codebase already has and map the Figma variants onto their props. `// code connect:` marks components mapped by a Code Connect file by Figma node id and takes precedence; `// project has:` marks those Figkit matched by name. Build any other repeated component once.
- **Icons:** use the project's or library's icon named in `src:` as written, with the layer's size and colour.
- **Colours:** for every colour, `$token` or raw, use the project token after `→`, or else one with the same name or the same value (compare across hex/rgb notation; `$token@0.5` is that token at 50% opacity, e.g. `bg-primary/50`). Write a literal colour only when no token matches.
  - Same name, different value: use the project token and mention the difference in your summary.
  - Value merely close: keep the literal and list the near miss in your summary.
- **Typography:** use the project's text style or utilities after `→`, and keep the exact line-height and letter-spacing.
- **Layout:** on responsive containers, prefer the `fill`/`hug` behaviour over hard-coding the frame width.
- **Notes:** follow `// note:` and `// on click → …`. They come from the designer.

## 3. Verify

1. Check your implementation against the layer lines from `figkit design` (sizes, gaps, padding, colours, typography, assets); when the design changes, `figkit diff` lists the changed layers.
2. Search your changes for literal colours (`#`, `rgb(`, `hsl(`, arbitrary Tailwind values like `bg-[#…]`) and check each one against the **Colours** rule.
3. When the design itself is unclear, `figkit css <id>` shows Figma's own Dev Mode CSS as a cross-check.
4. Screenshots and pixel comparison are not part of the default flow: only run `figkit screenshot` or `figkit compare` when the user explicitly asks for a visual check.

## 4. Write (only when asked)

`figkit apply <ops.json|-> [--dry-run] [--json] [--continue] [--file NAME|KEY]` applies a JSON `ops` list to the open file. Exit codes: 0 all ok, 1 runtime/preflight failure, 2 invalid input (nothing sent).

- Start with `--dry-run`; the plugin preflights every op (targets, types, fonts, refs) before writing anything.
- The Figkit plugin window has `Allow figkit apply to write to this file while this window is open` ticked by default. If apply is refused because writing was disabled, ask the user to tick it and retry.
- Use `ref` on creating ops and `$ref` in later ops (`id`, `parent`, `ids`, `variable`, `style`, `component`, `image`, reaction `destinationId`, …). `parent` is a node id, page id, `$ref` or `page:页面名`.
- Variable references accept an id, a library key, `Collection/Name` (collection and variable names may contain `/`, e.g. `Memo Color/Light/bg/canvas`) or a unique name.
- Colours are `#rrggbb` / `#rrggbbaa`; `path` files (images/SVG) are read by the CLI and sent as data; all changes in one batch are one Cmd+Z undo step in Figma.
- Ops: `createNode` (FRAME/RECTANGLE/TEXT/ELLIPSE/LINE/POLYGON/STAR/COMPONENT/SECTION/SLICE), `update`, `setText` (text or runs/rangeStyles), `deleteNode`, `select`, `reparent`, `reorder`, `clone`, `group`, `ungroup`, `zoomTo`, `createPage`/`setCurrentPage`/`deletePage`, `setPluginData`; `uploadImage`/`setImageFill`, `createSvg`, `createVector`, `booleanOp`, `flatten`, `outlineStroke`, `setEffects`, `setLayoutGrids`/`setGuides`, `applyStyle`, `bindVariable`; `createCollection`/`renameCollection`/`deleteCollection`, `addMode`/`renameMode`/`removeMode`, `createVariable`/`setVariableValue`/`updateVariable`/`deleteVariable`/`importVariable`, `setNodeMode`/`clearNodeMode`, `createPaintStyle`/`createTextStyle`/`createEffectStyle`/`createGridStyle`, `updateStyle`/`deleteStyle`; `createComponent`/`convertToComponent`, `createInstance`, `importComponent`/`importComponentSet`, `setInstanceProperties`, `swapComponent`, `resetOverrides`, `detachInstance`, `addComponentProperty`/`editComponentProperty`/`deleteComponentProperty`, `combineVariants`, `setComponentPropertyReferences`, `setReactions`.
- If the file is view-only in Figma, writing fails; ask the user for edit access or to copy the file to Drafts. Details and examples: `docs/apply-plan.md` in the Figkit repository.
- After writing, read the result back with `figkit design` / `figkit outline` if you need to confirm structure; do not take screenshots for visual verification unless the user asks.

## 5. Comments (only when asked)

`figkit comments <link> [--unresolved] [--node ID] [--cache-ttl SEC] [--json]` reads review comments through the Figma REST API (not the local plugin); call it only when the user asks for comments or a review. Never switch to an official Figma MCP for comments.

- Token: `FIGMA_ACCESS_TOKEN`, or OAuth token `FIGMA_OAUTH_TOKEN` (sent as `Authorization: Bearer`; it expires), or `~/.config/figkit/config.env` (`chmod 600`; never print the token to chat or logs).
- Rate limit: Figma comments are Tier 2 (per minute; about 5/min for View/Collab seats), separate from the Tier 1 monthly file-read quota.
- `--json` returns flat `comments` and `threads` grouped by thread; `--cache-ttl SEC` caches the last fetch in `$FIGKIT_CACHE_DIR/comments` (off by default).

`figkit help` lists every command and option. When the user names a screen but gives no link, find it with `figkit outline` (pages and top-level frames) or `figkit find <text>` (layer names; `--text` for text content). To bootstrap a theme, use `figkit tokens --format css`. To export the target layers themselves rather than the icons and images inside them, use `figkit assets --as svg|png`. When a design is edited after you implemented it, save a baseline with `figkit design <link> --save` (default `.figkit/baseline.json`, or `--save FILE`) first, then run `figkit diff <link> --base FILE` (or no `--base` for the default) to list only the layers that changed; without a target it falls back to the baseline's target when nothing is selected, and `--update` refreshes the baseline after diffing (baselines are gzip-compressed JSON; `figkit diff` reads them). Add `--all-components` to both commands to include components that have no instance in the target. `--project DIR` (default: the current folder; `--project none` turns the project scan off) points the project scan at another codebase. Command logs go to `$TMPDIR/figkit/hub.log` (`FIGKIT_LOG_FILE` overrides the path; `FIGKIT_LOG_LEVEL=debug|info|warn|error|silent` sets the level; warnings and errors also reach stderr).
