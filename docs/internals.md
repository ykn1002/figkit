# Internals

## What makes the output faithful

- **Exact conversions.**
  - Linear gradients are converted analytically: the angle comes from the gradient's transform, and each stop is re-projected onto the CSS gradient line. The colours match Figma at every pixel, even on non-square boxes. Radial and conic gradients are converted too.
  - Figma blur radii are halved for CSS `blur()`.
  - Percent letter-spacing becomes `em`, and `AUTO` line-height becomes `normal`.
  - Per-side stroke weights, stroke alignment and corner smoothing are kept, and so are image crop, tile and filter values. TILE images carry their original pixel size, and pattern fills keep the source node (exported as the tile PNG), scale, alignment and spacing.
- **Real layout semantics.** Auto layout maps to row, col or grid with gap, padding, alignment, wrap and fill/hug sizing. Free-positioned layers get CSS `left/top` computed from the unrotated box, plus their constraints and rotation.
- **Boxes as CSS sees them.**
  - Padding and positions count from inside an inside border, as under `box-sizing: border-box`, because Figma draws inside strokes without moving the content.
  - A fixed box smaller than its auto-layout content says so (`h:fixed(content 40)`), because CSS would grow it to fit.
  - Line heights carry what Figma renders (`14/normal≈17`, `14/135%≈19`).
- **Tokens are names.** Variables and styles appear as `$name`, with their value and code syntax (`var(--…)`) in the table, so the agent can map them onto the codebase's tokens.
- **Components like code.**
  - A component used twice or more is printed once, with its property API.
  - Each instance lists only its props and true overrides. Overrides are matched by Figma's instance layer ids, so layers that share a name don't confuse them.
  - Hidden layers that a boolean property toggles stay in the definition.
- **Less noise, nothing lost.**
  - Default layer names are dropped, and icons collapse to one `svg` line.
  - Identical or alternating siblings fold into one pattern plus their content.
  - Large frames are spent breadth-first, so the agent sees the whole structure first.

## Pointing at the codebase

`figkit design` and `figkit assets` read the project they run in (the current folder, or `--project DIR`) on the local machine. Nothing is sent anywhere. The scan reads:
- CSS custom properties and SCSS and Less variables, with aliases (`--color-bg: var(--white)`) listed first;
- classes that set only text properties, matched to the design's typography;
- class names and component files (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`), matched to component names;
- SVG files, compared by drawing, so colour, stroke width, size and path syntax don't matter.

It skips hidden folders, dependencies, build output and the assets folder Figkit writes to. It doesn't run from the home folder or the filesystem root, and it stops after 30,000 entries or 2 s.

A `.figkitignore` file in the project root adds gitignore-style patterns (`generated/`, `*.stories.tsx`, `src/legacy`, `!keep.tsx`; backslash escapes like `my\ file.css` work), on top of git's own ignore rules. The parsed index is cached in `$FIGKIT_CACHE_DIR/project` (default `~/.cache/figkit/project`) and reused while the file list, file sizes and mtimes are unchanged; set `FIGKIT_NO_PROJECT_CACHE=1` to disable it. Incomplete scans are not cached.

The agent gets the short format legend once: from `figkit format`, which the skill tells it to run first, or as MCP server instructions. That keeps each output small.

## Why a CLI first

MCP tool definitions sit in the agent's context in every request, whether or not the session touches Figma. Figkit's tools and their legend would cost about 3k tokens there. As a CLI with a skill, Figkit costs nothing until Figma work starts. Its output can go to files and through `grep`, and a person can run the same commands. The MCP server shares the implementation (`src/tools/ops.ts`) for clients without a shell.

## Architecture

```
Figma (plugin sandbox)          plugin UI iframe        Figkit processes
 extract.ts: SceneNode → raw ─▶ WebSocket ─────────▶ hub (`figkit serve`, or the first MCP server; 127.0.0.1:38451)
 handlers: export, images,                              ▲   └─ each `figkit` command / other MCP server joins as a peer
 tokens, search, css                                    │
                                     raw snapshot ──▶ build (IR) ─▶ components ─▶ render (text, budget)
```

- **Thin plugin.** The plugin sends a near-lossless raw snapshot. All interpretation happens in plain, unit-tested TypeScript in the Figkit process, so improving the output rarely needs a plugin update.
- **Hub and peers.** The plugin needs a long-lived process to stay connected to.
  - A `figkit` command joins the running hub, or starts `figkit serve` in the background first.
  - An MCP server becomes the hub itself when none is running.
  - If the hub exits, a peer MCP server takes over and the plugin reconnects.
  - Each side reports its version when it connects. A command from a newer Figkit stops a `figkit serve` hub from an older one and starts its own, so an update takes effect without waiting for the old hub to idle out. A hub that an MCP server runs is left alone. A plugin on another version is named in a warning, since Figma keeps running its old code until it is restarted.
- **Security.**
  - The socket listens on loopback only.
  - Connections that send an `Origin` must come from Figma (`null` or `*.figma.com`) and may only act as the plugin. Connections without one (Node) may only act as peers. A web page you visit cannot drive Figkit.
  - Reads are read-only. Writes (`apply`) are predefined, whitelisted ops executed by the plugin; the hub validates a per-port write token (`~/.config/figkit/write-token-<port>`, 0600) before forwarding and strips it. The plugin only accepts writes from a hub that declares write support, and the plugin UI has an "Allow figkit apply to write to this file" checkbox (on by default; untick to refuse writes) because the plugin cannot authenticate the process listening on localhost. No code is ever evaluated in the plugin sandbox.
  - The only automatic request to the internet is the update check: once a day the hub asks `registry.npmjs.org` for the latest version of the package. It carries nothing about your designs or your project. `FIGKIT_NO_UPDATE_CHECK=1` turns it off.
  - `figkit comments` is the one explicit exception: Figma's Plugin API cannot read comments, so it calls `GET /v1/files/:key/comments` on `api.figma.com` with `FIGMA_ACCESS_TOKEN` (or `FIGMA_OAUTH_TOKEN`, sent as `Authorization: Bearer`; from the environment, or from `~/.config/figkit/config.env`, `~/.config/figkit/.env`, or the older flat `~/.config/figkit.env` / `~/.config/figma-mcp.env`). Token values are redacted from error messages. It never falls back to REST automatically. Figma puts comments in Tier 2 (per-minute limit: about 5/min for View/Collab, 25–100/min for Dev/Full), separate from the Tier 1 monthly file-read quota. A short 429 waits for `Retry-After` and retries up to twice; the error message reports Figma's retry-after, plan-tier and seat-limit headers. `--cache-ttl SEC` keeps the last fetched comments in `$FIGKIT_CACHE_DIR/comments` (default `~/.cache/figkit/comments`); the cache is off by default.
  - `figkit doctor` probes the hub port and local plugin state; it does not start a hub or send design data anywhere.
- **Screenshots when Figma is hidden.** Figma stops PNG exports while its window isn't rendered, but snapshots and SVG exports keep working. If a PNG doesn't arrive in time, `screenshot` and `compare` render the SVG export in Chromium and say so. The wait is 10 s, or 2.5 s when the plugin reports that Figma draws no frames (`FIGKIT_RASTER_WAIT_MS` overrides both). One Chromium instance serves every SVG fallback in a command.
- **Logs.** Every command writes `info` lines (and `debug` with `FIGKIT_DEBUG=1` or `FIGKIT_LOG_LEVEL=debug`) to the log file (`$TMPDIR/figkit/hub.log`, or `FIGKIT_LOG_FILE`) and `warn`/`error` lines to stderr; `FIGKIT_LOG_LEVEL` changes the level for both. Key steps (resolve, snapshot stats, render stats, project scan and cache, asset export, compare, REST calls) log their inputs, outcomes and timings; tokens are never logged.
- **`compare` on `file://` pages.** Chromium blocks CSS masks, ES modules and `fetch()` on `file://`. For the render, `compare` therefore serves the page's folder on a loopback port, or the current folder when the page is inside it.

## Development

To run Figkit from a clone instead of npm:

```bash
npm ci && npm run build
npm link          # puts this checkout's `figkit` on your PATH
figkit setup        # links the skill from this checkout
```

```bash
npm run check     # typecheck (server + plugin) → tests → build
npm run demo      # design output for the fake product card
npm run dev       # rebuild on change (re-run the plugin in Figma to reload it)
```

The build writes the plugin's files only when they change. Figma reloads a development plugin whenever its files are written, and that reload drops any request in flight.

The tests run the real plugin extractor against an in-memory fake of the Figma Plugin API (`test/fake-figma.ts`). They also cover:
- the renderer and the gradient math;
- hub/peer failover and origin checks;
- every CLI command through a fake plugin connection, including `compare --url` in headless Chromium when a browser is available;
- end-to-end MCP calls.

If the plugin import fails on an older Figma version, remove `"dev"` from `editorType` and the `capabilities` line in `plugin/manifest.json`.
