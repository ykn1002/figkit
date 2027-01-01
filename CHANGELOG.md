# Changelog

## 0.5.0 — 2027-01-01

- MCP server 新增 `apply` 工具：通过 MCP 也能声明式写入 Figma，和 `figkit apply` 使用同一套 JSON ops（本地校验、插件预检、整批撤销、写入审批），支持 `dry_run`、`continue_on_error`，`format: "json"` 返回每个 op 的 id / ref
- README（中英文）和 `figkit` skill 更新 MCP 写入说明

## 0.4.2 — 2027-01-01

- 去掉 README 和补丁文档里的来源署名文案
- 测试改用系统分配的可用端口并放宽超时，修复并行测试偶发失败

## 0.4.1 — 2027-01-01

- 内置 `figma-plugins-patch` 补丁脚本（`tools/figma-plugins-patch/`，含 Windows 兼容脚本）和 `docs/figma-patch.md`，只读文件可直接构建补丁版 Figma
- `figkit` skill 移除对私有 `figma-design` skill 的引用
- README 精简并突出「无额度限制、不依赖官方 MCP」，修正 Code Connect 支持说明（支持读取项目已有映射，不支持创建/上传）
- `release:sync` 兼容 scoped 包名的 tgz 文件名，同步更新 skill 文档里的版本号

## 0.4.0 — 2027-01-01

首个公开版本。

- **读取设计稿**：`figkit design` 输出紧凑图层树（自动布局、尺寸、CSS 值、token、组件定义与实例覆盖），可对齐项目 CSS / Tailwind / 组件，支持 token 预算、变量 mode 解析和资源导出。
- **检查与导出**：`outline`、`find`、`css`、`tokens`、`assets`、`screenshot`、`compare`。
- **声明式写入**：`figkit apply` 执行 JSON ops 清单（节点、文本、填充/描边/效果/图片、矢量、变量/集合/mode、样式、组件/实例/变体/属性、原型交互、页面），两段校验、整批一次撤销、插件写入审批。
- **设计变更对比**：`figkit design --save` 保存基线，`figkit diff` 列出变化。
- **评论**：`figkit comments` 通过 Figma REST API 读取评论和回复。
- **MCP server**：`figkit mcp` 以 stdio MCP server 运行，供没有 shell 的客户端使用。
- **插件与 skill**：Figma 桌面插件（`plugin/`）和内置 `figkit` skill（`figkit setup` 链接到 skills 目录）。
