<p align="center"><img src="docs/figkit.svg" width="112" height="112" alt=""></p>

<h1 align="center">Figkit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@ykn1002/figkit"><img src="https://img.shields.io/npm/v/@ykn1002/figkit.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js 20+">
</p>

<p align="center">中文 | <a href="README.en.md">English</a></p>

Figkit 是一套面向 coding agent 的 Figma 工具链：`figkit` CLI + Figma 桌面插件（可选 MCP server）。它把设计稿压缩成 agent 能直接使用的结构化文本，也支持通过 `figkit apply` 用 JSON 清单声明式修改 Figma 文件。日常读设计稿、改设计稿和读评论，可以基本替代官方 Figma MCP。

<p align="center"><img src="docs/demo.gif" alt="figkit design 与 figkit apply 演示" width="860"></p>

## 特性

- **读取设计稿**：`figkit design` 输出紧凑的图层树——自动布局（flex/grid）、精确尺寸与 CSS 值、按名称列出的设计 token、组件定义与实例级覆盖；支持 token 预算、变量 mode 解析，并可顺便导出图标和图片。
- **对齐代码库**：在项目目录运行时，自动扫描 CSS/SCSS/Less 变量、Tailwind 主题、文本样式类、组件和图标，把设计稿中的颜色、字体、组件指向项目已有实现（`--project` 可指定目录或关闭）。
- **定位与检查**：`outline` 列页面和顶层 frame，`find` 搜图层或文案，`css` 取 Figma Dev Mode CSS，`tokens` 导出变量和样式，`screenshot` 出 PNG。
- **资源导出**：`assets` 把图标导出为 SVG、图片导出为原文件、pattern 瓦片导出为 PNG，自动去重并复用项目已有图标。
- **写入 Figma**：`figkit apply` 执行 JSON ops 清单，覆盖节点、文本、填充/描边/效果/图片、矢量、变量/集合/mode、样式、组件/实例/变体/属性、原型交互、页面等；先预检再写入，整批一次撤销。
- **设计变更对比**：`figkit design --save` 保存基线，`figkit diff` 只列出变化的图层和 token。
- **评论**：`figkit comments` 通过 Figma REST API 读取评论和回复（需要 token）。
- **像素比对**：`figkit compare` 把实现页面渲染后与 Figma 做像素 diff，定位差异图层（可选，需要本地浏览器）。
- **诊断与日志**：`figkit status` / `figkit doctor` 诊断连接，日志写入 `$TMPDIR/figkit/hub.log`。

## 和官方 Figma MCP 的对比

日常读设计稿、改设计稿、读评论，Figkit 可以基本替代官方 Figma MCP；两者差异如下：

| 能力 | Figkit | 官方 Figma MCP |
|---|---|---|
| 读取设计稿 | `figkit design` 输出紧凑图层树，可对齐项目 CSS / Tailwind / 组件 | `get_design_context` / `get_metadata` / `get_variable_defs` |
| 截图与资源 | `screenshot`、`assets` | `get_screenshot`、`download_assets` |
| 写入 Figma | `figkit apply` 声明式 JSON ops：先预检、整批一次撤销、插件写入审批 | `use_figma` 执行任意 Plugin API JS，表达力更强 |
| 评论 | `comments` 读取评论和回复（只读） | `get_comments` 读取、`set_comment_resolved_state` 标记已解决 |
| 新建文件、FigJam / Slides / Make / Spec | 不支持 | 支持 |
| Code Connect、设计系统搜索、shader / 3D / motion、生成图片 / 图表 | 不支持 | 支持 |
| 运行环境 | 本地 CLI + Figma 桌面插件（只读文件需补丁版 Figma） | 官方 MCP server（桌面或远程） |
| 调用额度 | 本地运行，无额外调用额度 | 受 Figma 账号套餐额度限制 |
| Plugin API 只读项 | `openTypeFeatures`、`annotations`、`flowStartingPoints` 不能写 | 通过 `use_figma` 写入时同样不能写 |

## 安装

要求：Node.js 20+、Figma 桌面客户端（Figma 只在桌面端运行导入的插件）。

```bash
npm install -g @ykn1002/figkit
figkit setup --skills-dir ~/.claude/skills
```

`figkit setup` 会：

1. 把内置的 `figkit` skill 链接到指定 skills 目录（不传 `--skills-dir` 时用 `$FIGKIT_SKILLS_DIR`，再退到 `$CLAUDE_CONFIG_DIR/skills`；都没有则只打印路径，不写入）
2. 打印插件 manifest 路径：在 Figma 中 `Plugins → Development → Import plugin from manifest…` 导入一次
3. 检查 `compare --url` 需要的浏览器（Chrome / Playwright Chromium）

之后每次使用：在 Figma 中运行 `Plugins → Development → Figkit`，保持插件小窗口打开。第一条 `figkit` 命令会自动启动本地 hub（默认 `127.0.0.1:38451`），空闲一小时后退出。

> **只读文件需要补丁版 Figma**：对只有查看/评论权限的文件，Figma 会隐藏 `Plugins → Development → Import plugin from manifest…` 入口。此时用 [sublimter/figma-plugins-patch](https://github.com/sublimter/figma-plugins-patch) 生成一个独立副本（不改原版 Figma，也不改文件权限），在副本里导入 `$(npm root -g)/figkit/plugin/manifest.json` 即可；完整步骤见 `figma-design` skill。

可选 MCP server（给没有 shell 的客户端）：`claude mcp add --scope user figkit -- figkit mcp`。

## 快速开始

读取一个 frame（在项目根目录执行）：

```bash
figkit design "https://www.figma.com/design/<fileKey>/<name>?node-id=12-34" -d src/assets --screenshot
```

也可以直接传节点 id（`12:34`），或省略 target 使用 Figma 当前选中项。`figkit format` 会解释 `design` 输出的图例，完整格式见 [docs/FORMAT.md](docs/FORMAT.md)。

修改 Figma：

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
figkit apply ops.json --dry-run   # 只校验，不写入
figkit apply ops.json             # 执行
```

## 命令

target 可以是 Figma URL（加引号）、节点 id（`12:34`）或省略表示当前选中项。多文件连接时用全局参数 `--file NAME|KEY` 指定文件；`--port N` 或 `FIGKIT_PORT` 修改 hub 端口。

| 命令 | 说明 |
|---|---|
| `figkit design [target]` | 读取设计稿图层树。`--budget N` token 预算（默认 8000）；`-d DIR` 同时导出资源；`--screenshot` 附截图；`--project DIR\|none` 扫描代码库；`--mode COLLECTION=MODE` 按变量模式解析；`--save [FILE]` 保存基线；`--all-components` 基线包含未用组件；`--json`。 |
| `figkit diff [target]` | 对比 `design --save` 基线：列出新增、删除、修改的图层，以及 token 和组件定义变化。`--base FILE`、`--update`、`--all-components`、`--json`。 |
| `figkit screenshot [target]` | 渲染 PNG（最多 2×，长图自动分片）。`-o PATH`、`--scale N`、`--full PATH`、`--json`。 |
| `figkit assets [target]` | 导出图标（SVG）、图片原文件和 pattern 瓦片（PNG），自动去重。`-d DIR`（默认 `figma-assets`）、`--as auto\|svg\|png`、`--scale N`、`--current-color`、`--skip-images`、`--prefix NAME`、`--project DIR`、`--json`。 |
| `figkit compare [target]` | 将实现页面与 Figma 做像素比对并列出差异图层。`--url URL --selector CSS [--wait-for CSS]` 或 `--image PNG`；`--threshold N`、`-o PATH`、`--json`。 |
| `figkit tokens` | 列出变量和样式。`--format list\|css\|json`、`--filter TEXT`、`--json`。 |
| `figkit outline` | 列出页面和顶层 frame。`--page NAME\|*`、`--depth N`、`--json`。 |
| `figkit find <query>` | 搜索图层。`--text` 搜文案、`--type TYPE`、`--page NAME`、`--within ID`、`--limit N`、`--json`。 |
| `figkit css <target>` | 输出 Figma Dev Mode CSS。`--json`。 |
| `figkit status` | 查看已连接文件和选中项。`--json`、`--verbose`（同 `doctor`）。 |
| `figkit doctor` | 诊断 CLI / hub / Figma / 插件连接。`--json`。 |
| `figkit apply <FILE\|->` | 执行 JSON ops 清单。`--dry-run`、`--continue`、`--json`。 |
| `figkit comments [target]` | 读取评论和回复。`--unresolved`、`--node ID`、`--cache-ttl SEC`、`--json`。 |
| `figkit setup` | 链接 skill、显示插件 manifest、检查浏览器。`--skills-dir DIR`。 |
| `figkit update` | 更新 Figkit 到 npm 最新版（git checkout 环境会提示用 git 更新）。 |
| `figkit serve [--idle MIN]` | 前台运行 hub（默认空闲 60 分钟退出，0 = 不退出）。 |
| `figkit mcp` | 以 stdio MCP server 运行。 |
| `figkit format` | 打印 `design` 输出格式图例。 |

`design`、`screenshot`、`assets`、`compare`、`tokens`、`outline`、`find`、`css`、`status`、`doctor`、`diff`、`comments`、`apply` 都支持 `--json`。

## 写入 Figma（apply）

`figkit apply` 把一个 JSON `ops` 数组交给插件按顺序执行。

### 通用约定

- 顶层结构 `{ "ops": [...] }`；每个 op 必须有 `op` 字段。
- 创建类 op 可带 `ref`（批内唯一），后续用 `$ref` 引用（`id`、`parent`、`ids`、`variable`、`style`、`component`、`image`、reaction `destinationId` 等）。
- `parent` 支持节点 id、页面 id、`$ref`、`page:页面名`。
- 颜色用 `#rrggbb` / `#rrggbbaa`；图片/SVG 的 `path` 由 CLI 读文件并随请求发送；数值单位 px，角度 deg，不透明度 0–1。
- 变量引用支持变量 id、库 key、`集合/名称`（集合名和变量名都可以含 `/`，如 `Memo Color/Light/bg/canvas`）或唯一名称；传 `null` 解除绑定。

### 支持的 op

- **节点与结构**：`createNode`（FRAME / RECTANGLE / TEXT / ELLIPSE / LINE / POLYGON / STAR / COMPONENT / SECTION / SLICE）、`update`、`setText`（含 runs / rangeStyles 富文本）、`deleteNode`、`select`、`zoomTo`、`reparent`、`reorder`、`clone`、`group`、`ungroup`、`createPage`、`setCurrentPage`、`deletePage`、`setPluginData`
- **填充 / 效果 / 图片 / 矢量**：`uploadImage`、`setImageFill`、`createSvg`、`createVector`、`booleanOp`、`flatten`、`outlineStroke`、`setEffects`（阴影、模糊、噪声、纹理、玻璃、shader）、`setLayoutGrids`、`setGuides`、`applyStyle`
- **变量与样式**：`createCollection` / `renameCollection` / `deleteCollection`、`addMode` / `renameMode` / `removeMode`、`createVariable` / `setVariableValue` / `updateVariable` / `deleteVariable` / `importVariable`、`setNodeMode` / `clearNodeMode`、`createPaintStyle` / `createTextStyle` / `createEffectStyle` / `createGridStyle`、`updateStyle` / `deleteStyle`、`bindVariable`
- **组件与实例**：`createComponent`、`convertToComponent`、`createInstance`（本地 id / 名称 / `$ref`、库 key、`fromInstance`、`componentSet` + `variant`）、`importComponent`、`importComponentSet`、`setInstanceProperties`、`swapComponent`、`resetOverrides`、`detachInstance`、`addComponentProperty` / `editComponentProperty` / `deleteComponentProperty`、`combineVariants`、`setComponentPropertyReferences`
- **原型交互**：`setReactions`（`trigger`、`actions` 数组、`transition`；`destinationId` 支持 `$ref`）

完整字段规范、示例和实现状态见 [docs/apply-plan.md](docs/apply-plan.md)。

### 执行与安全

- **两段校验**：CLI 本地校验 JSON（格式、必填、颜色、ref 顺序、图片路径等），非法输入退出码 2，不发请求；插件预检所有 op（目标、节点类型、字体、变量/样式/组件属性等），预检失败退出码 1，不写入任何内容。
- **执行**：预检通过后按顺序执行；默认遇错即停，`--continue` 继续执行后续 op；`--json` 返回逐条结果。整批变更在 Figma 中是一个撤销步骤（Cmd+Z）；失败不回滚，已执行的部分会保留。
- **写鉴权**：hub 启动时生成随机写 token，写到 `~/.config/figkit/write-token-<port>`（0600）；CLI 调 `apply` 时携带，hub 校验后转发并剥离。插件只接受声明写能力的 hub。
- **插件写入审批**：插件窗口有 `Allow figkit apply to write to this file while this window is open` 勾选框，默认开启；取消勾选后插件会拒绝该窗口的 apply。插件无法验证 localhost hub 身份，所以不在运行 `figkit apply` 时建议取消勾选。
- **文件权限**：目标文件只读（仅查看/评论）时写入失败，需要编辑权限或复制到 Drafts。
- **多文件**：同时连接多个 Figma 文件时 `apply` 必须带 `--file NAME|KEY`。
- **Plugin API 做不到**：生成 HTML/代码到 Figma、生成图片/图表/shader（只能放已有图片或引用已有 shader）、写评论/Code Connect、`flowStartingPoints`、`openTypeFeatures`、`annotations`。

## 配置与环境变量

- **评论 token**：`FIGMA_ACCESS_TOKEN`（或 `FIGMA_API_KEY`），或 `FIGMA_OAUTH_TOKEN`（`Authorization: Bearer`，会过期），或写入 `~/.config/figkit/config.env`（`chmod 600`；也兼容 `~/.config/figkit/.env`、`~/.config/figkit.env`、`~/.config/figma-mcp.env`）
- **`FIGKIT_PORT`**：hub 端口，默认 38451
- **`FIGKIT_SKILLS_DIR`**：`figkit setup` 默认链接 skill 的目录
- **`FIGKIT_BROWSER`**：`compare --url` 使用的浏览器路径
- **`FIGKIT_CACHE_DIR`**：缓存目录，默认 `~/.cache/figkit`
- **`FIGKIT_LOG_FILE`**：日志文件，默认 `$TMPDIR/figkit/hub.log`
- **`FIGKIT_LOG_LEVEL`**：`debug|info|warn|error|silent`
- **`FIGKIT_DEBUG=1`**：debug 日志同时输出到 stderr
- **`FIGKIT_NO_UPDATE_CHECK=1`**：关闭每日 npm 版本检查
- **`FIGKIT_NO_PROJECT_CACHE=1`**：关闭代码库扫描缓存
- 基线文件默认 `.figkit/baseline.json`；项目扫描忽略规则写在项目根的 `.figkitignore`（gitignore 风格）

## 项目结构

```
src/            CLI、hub、工具实现（design / diff / apply / comments 等）
src/shared/     协议与 apply 字段词表
plugin/         Figma 插件（src/code.ts、src/apply*.ts、src/ui.html）
skills/         内置 figkit skill
docs/           FORMAT.md（输出格式）、apply-plan.md（apply 规范）、internals.md
test/           vitest 测试与 fake Figma API
```

## 开发

```bash
npm ci
npm run check          # typecheck + 测试 + 构建
npm run build          # 构建 CLI 与插件
npm run demo           # 演示 design 输出
npm run release:sync   # 同步版本号、打包并更新本地 skill / agent-kit 资源
```

## 文档

- [docs/FORMAT.md](docs/FORMAT.md)：`figkit design` 输出格式
- [docs/apply-plan.md](docs/apply-plan.md)：`figkit apply` op 清单、字段规范和实现状态
- [docs/internals.md](docs/internals.md)：架构、安全、输出忠实度与开发说明
- [CHANGELOG.md](CHANGELOG.md)：版本变更记录

## License

MIT，见 [LICENSE](LICENSE)。
