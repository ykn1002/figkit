<p align="center"><img src="docs/figkit.svg" width="112" height="112" alt=""></p>

<h1 align="center">Figkit</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@ykn1002/figkit"><img src="https://img.shields.io/npm/v/@ykn1002/figkit.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js 20+">
</p>

<p align="center">中文 | <a href="README.en.md">English</a></p>

Figkit 是一套面向 coding agent 的 Figma 工具链：`figkit` CLI + Figma 桌面插件（可选 MCP server）。它把设计稿压缩成 agent 能直接使用的结构化文本，也支持用 JSON 清单声明式修改 Figma 文件。

<p align="center"><img src="docs/demo.gif" alt="figkit design 与 figkit apply 演示" width="860"></p>

## 项目特色

- **无额度限制，不依赖官方 MCP**：CLI + Figma 桌面插件通过本地 hub 通信，读写设计稿完全本地运行（只有读评论走 Figma REST API，需要 token 并受其限流），不走官方 Figma MCP，不受其调用次数和账号套餐额度限制。
- **为 agent 省上下文**：`figkit design` 把设计稿压成紧凑图层树——自动布局（flex/grid）、精确尺寸与 CSS 值、token、组件定义与实例覆盖，默认 8000 token 预算，超出自动截断。
- **对齐你的代码库**：自动扫描项目 CSS/SCSS/Less 变量、Tailwind 主题、文本样式、组件和图标，把设计稿里的颜色、字体、组件直接指向项目已有实现。
- **可读也可写**：`figkit apply` 用 JSON ops 声明式改设计稿，先预检再写入、整批一次撤销、插件写入审批；`design --save` + `diff` 只列出变化的图层和 token。
- **日常可替代官方 Figma MCP**：读设计稿、改设计稿、读评论都覆盖（差异见下表）。
- **开源可扩展**：MIT 协议，内置 `figkit` skill 供 agent 直接使用；可选 `figkit mcp` 给没有 shell 的客户端。

## 和官方 Figma MCP 的对比

| 能力 | Figkit | 官方 Figma MCP |
|---|---|---|
| 读取设计稿 | `figkit design` 输出紧凑图层树，可对齐项目 CSS / Tailwind / 组件 | `get_design_context` / `get_metadata` / `get_variable_defs` |
| 截图与资源 | `screenshot`、`assets` | `get_screenshot`、`download_assets` |
| 写入 Figma | `figkit apply` / MCP `apply` 声明式 JSON ops：预检、整批撤销、写入审批 | `use_figma` 执行任意 Plugin API JS，表达力更强 |
| 评论 | `comments` 读取评论和回复（只读；走 Figma REST API，需 token、受 Tier 2 限流） | `get_comments`、`set_comment_resolved_state` |
| 新建文件、FigJam / Slides / Make / Spec | 不支持 | 支持 |
| Code Connect | 读取项目已有 Code Connect 文件，`design` 输出标注对应的代码组件和 props | 读取、创建和上传映射 |
| 设计系统搜索、shader / 3D / motion、生成图片 / 图表 | 不支持 | 支持 |
| 运行环境 | 本地 CLI + Figma 桌面插件（只读文件需补丁版 Figma） | 官方 MCP server（桌面或远程） |
| 调用额度 | 读写设计稿本地运行，无调用次数和额度限制（评论走 Figma REST API，受其限流） | 受 Figma 账号套餐和官方 MCP 额度限制 |
| Plugin API 只读项 | `openTypeFeatures`、`annotations`、`flowStartingPoints` 不能写 | 通过 `use_figma` 写入时同样不能写 |

## 安装

要求 Node.js 20+ 和 Figma 桌面客户端。

```bash
npm install -g @ykn1002/figkit
figkit setup --skills-dir ~/.claude/skills
```

`figkit setup` 会链接内置 `figkit` skill、打印插件 manifest 路径（在 Figma 里 `Plugins → Development → Import plugin from manifest…` 导入一次），并检查 `compare` 需要的浏览器。之后在 Figma 运行 `Plugins → Development → Figkit` 并保持窗口打开；第一条 `figkit` 命令会自动启动本地 hub（默认 `127.0.0.1:38451`）。

> 只读文件（仅查看/评论权限）会隐藏开发插件入口。项目内置补丁脚本 `tools/figma-plugins-patch/`，按 [docs/figma-patch.md](docs/figma-patch.md) 构建独立的 Figma 副本（不改原版 Figma，也不改文件权限），在副本里导入 `$(npm root -g)/@ykn1002/figkit/plugin/manifest.json` 即可。

也可从 GitHub Packages 安装（需要 GitHub classic PAT，scope 含 `read:packages`）：

```bash
echo "@ykn1002:registry=https://npm.pkg.github.com" >> ~/.npmrc
echo "//npm.pkg.github.com/:_authToken=<YOUR_GITHUB_TOKEN>" >> ~/.npmrc
npm install -g @ykn1002/figkit
```

可选 MCP server：`claude mcp add --scope user figkit -- figkit mcp`（提供读工具和 `apply` 写工具）。

## 快速开始

```bash
# 读取 frame（在项目根目录运行会自动对齐代码库）
figkit design "https://www.figma.com/design/<fileKey>/<name>?node-id=12-34" -d src/assets

# 声明式修改设计稿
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

target 支持 Figma URL、节点 id（`12:34`）或省略用当前选中项；多文件连接时加 `--file NAME|KEY`。输出格式见 [docs/FORMAT.md](docs/FORMAT.md)。

## 常用命令

| 命令 | 说明 |
|---|---|
| `figkit design [target]` | 读取图层树。`--budget`、`-d DIR` 导资源、`--project DIR\|none`、`--mode COLLECTION=MODE`、`--save` 存基线 |
| `figkit diff [target]` | 对比基线，列出新增/删除/修改的图层与 token 变化 |
| `figkit outline` / `find <query>` | 列出页面和 frame / 搜索图层和文案 |
| `figkit tokens` / `css` | 列出变量和样式 / 输出 Dev Mode CSS |
| `figkit assets` / `screenshot` / `compare` | 导出图标图片 / 渲染 PNG / 与实现页像素比对 |
| `figkit apply <FILE\|->` | 执行 JSON ops 清单。`--dry-run`、`--continue`、`--json` |
| `figkit comments [target]` | 读取评论和回复（需要 token） |
| `figkit status` / `doctor` | 查看连接、诊断问题 |
| `figkit setup` / `update` / `serve` / `mcp` / `format` | 环境配置、更新、hub、MCP server、输出格式图例 |

所有读取类命令都支持 `--json`；完整参数见 `figkit help`。

## 写入 Figma（apply）

- 顶层 `{ "ops": [...] }`；创建类 op 可带 `ref`，后续用 `$ref` 引用；`parent` 支持节点 id、页面 id、`$ref`、`page:页面名`。
- 颜色用 `#rrggbb` / `#rrggbbaa`；图片/SVG 的 `path` 由 CLI 读取后随请求发送；变量引用支持 id、库 key、`集合/名称`（名称可含 `/`）或唯一名称。
- op 覆盖节点与结构（`createNode`、`update`、`setText`、`clone`、`group`、`createPage`…）、填充/效果/图片/矢量（`setImageFill`、`createSvg`、`booleanOp`、`setEffects`…）、变量与样式（`createVariable`、`bindVariable`、`applyStyle`…）、组件与实例（`createComponent`、`createInstance`、`combineVariants`…）、原型交互（`setReactions`）。完整清单与字段见 [docs/apply-plan.md](docs/apply-plan.md)。
- **安全**：CLI 本地校验（退出码 2）→ 插件预检（退出码 1，不写入）→ 顺序执行，整批一次撤销；失败不回滚，已执行部分保留。hub 写 token 存于 `~/.config/figkit/write-token-<port>`（0600）；插件窗口写入审批默认开启。
- **限制**：只读文件写入失败，需要编辑权限或复制到 Drafts；多文件必须带 `--file`；Plugin API 只读项（`openTypeFeatures`、`annotations`、`flowStartingPoints`）不能写，也不能生成图片/图表/HTML、创建或上传 Code Connect 映射，或写评论。

## 配置

- 评论 token：`FIGMA_ACCESS_TOKEN`（或 `FIGMA_API_KEY`）/ `FIGMA_OAUTH_TOKEN`，或写入 `~/.config/figkit/config.env`（`chmod 600`）
- 常用环境变量：`FIGKIT_PORT`（hub 端口，默认 38451）、`FIGKIT_LOG_LEVEL`、`FIGKIT_DEBUG=1`、`FIGKIT_NO_UPDATE_CHECK=1`；日志默认 `$TMPDIR/figkit/hub.log`
- 基线默认 `.figkit/baseline.json`，项目扫描忽略规则写在 `.figkitignore`

## 项目结构

```
src/            CLI、hub、工具实现（design / diff / apply / comments 等）
plugin/         Figma 插件（src/code.ts、src/apply*.ts、src/ui.html）
skills/         内置 figkit skill
tools/          内置补丁版 Figma 脚本（figma-plugins-patch）
docs/           FORMAT.md、apply-plan.md、figma-patch.md、internals.md
test/           vitest 测试与 fake Figma API
```

## 开发

```bash
npm ci
npm run check          # typecheck + 测试 + 构建
npm run demo           # 演示 design 输出
npm run release:sync   # 同步版本号、打包并更新本地 skill / agent-kit 资源
```

## 文档

- [docs/FORMAT.md](docs/FORMAT.md)：`figkit design` 输出格式
- [docs/apply-plan.md](docs/apply-plan.md)：`figkit apply` op 清单、字段规范和实现状态
- [docs/internals.md](docs/internals.md)：架构、安全、输出忠实度与开发说明
- [docs/figma-patch.md](docs/figma-patch.md)：只读文件使用补丁版 Figma 的完整步骤
- [CHANGELOG.md](CHANGELOG.md)：版本变更记录

## License

MIT，见 [LICENSE](LICENSE)。
