# Figkit apply（声明式写入）方案

分支：`feat/apply`

## 背景与目标

给 Figkit 增加声明式写入：CLI 读取一个 JSON 操作清单，经 hub 转发给 Figma 插件，由插件按白名单逐个执行。

- 不执行任意 JS（插件沙箱无 `eval`），只做预定义动作。
- 只作用于 Figma 桌面端当前打开、运行着 Figkit 插件的文件。
- 覆盖 Figma Plugin API 的完整可写面，不做生成类能力。
- 只改设计稿，不自动提交/发布；所有变更在 Figma 里可用一次 Cmd+Z 整体撤销。

## 命令与输入

```bash
figkit apply ops.json            # 也支持 - 从 stdin 读
figkit apply ops.json --dry-run  # 只做本地 + 插件端预检，不写入
figkit apply ops.json --json     # 结构化结果
figkit apply ops.json --continue # 遇错继续执行后续 op
figkit apply ops.json --file NAME|KEY  # 多文件连接时必须显式指定
```

退出码：`0` 全部成功；`1` 运行时/插件/Figma 报错；`2` 参数或 JSON 校验失败。

```json
{
  "ops": [
    {
      "op": "createNode",
      "ref": "hero",
      "type": "FRAME",
      "parent": "page:Screens",
      "name": "图文卡片",
      "x": 0,
      "y": 0,
      "width": 353,
      "height": 150,
      "radius": 16,
      "layoutMode": "VERTICAL",
      "itemSpacing": 12,
      "padding": 16
    },
    {
      "op": "setImageFill",
      "id": "$hero",
      "path": "/tmp/memo-images/memo-cafe.jpg",
      "scaleMode": "FILL",
      "filters": { "contrast": 0.1, "saturation": 0.1 }
    },
    {
      "op": "createVariable",
      "ref": "accent",
      "collection": "Memo Color/Light",
      "name": "accent",
      "type": "COLOR",
      "values": { "default": "#f5b700" },
      "scopes": ["FRAME_FILL", "SHAPE_FILL", "TEXT_FILL"]
    },
    {
      "op": "bindVariable",
      "id": "$hero",
      "field": "fills.0.color",
      "variable": "$accent"
    },
    {
      "op": "setText",
      "id": "12:34",
      "text": "周末咖啡馆手记"
    },
    {
      "op": "applyStyle",
      "id": "12:34",
      "type": "text",
      "style": "Memo/Large Title"
    },
    {
      "op": "createInstance",
      "ref": "todo",
      "component": "Todo/Row",
      "parent": "$hero",
      "x": 0,
      "y": 100
    },
    {
      "op": "setInstanceProperties",
      "id": "$todo",
      "properties": { "Label": "整理照片" }
    },
    {
      "op": "deleteNode",
      "ids": ["12:99"]
    }
  ]
}
```

### 通用约定

- 顶层只支持 `ops` 数组；每个 op 必须有 `op` 字段；按数组顺序执行。
- 创建类 op 可带 `ref`（字符串，批内唯一），后续 op 用 `$ref` 引用。
- 目标引用：节点用 `id`（节点 id 或 `$ref`）；parent 用节点 id、页面 id、`$ref` 或 `page:页面名`。
- 颜色写 `#rrggbb` 或 `#rrggbbaa`，CLI 转 0–1；数值单位：位置/尺寸/圆角/间距为 px，角度为 deg，不透明度 0–1。
- 图片 `path` 由 CLI 读文件转 base64 发给插件（插件沙箱读不了本地文件），插件用 `figma.createImage`；也支持 `base64`、`hash`、`$imgRef`。
- `--file NAME|KEY` 选择目标 Figma 文件；连接了多个插件时 `apply` 必须显式指定，避免写错文件。
- 所有输出不打印 token 和图片 base64 内容。

## 动作清单

### A. 节点与结构

| op | 内容 |
|---|---|
| `createNode` | FRAME / RECTANGLE / TEXT / ELLIPSE / LINE / POLYGON / STAR / COMPONENT / SECTION / SLICE；parent（节点 id、页面 id、`page:名称`、`$ref`）、name、x/y、width/height、rotation、visible、locked、opacity、fills/strokes/effects、cornerRadius、auto layout、constraints、clipsContent、mask、layoutGrids、guides、exportSettings、文字属性、ELLIPSE 的 arcData |
| `createSvg` | SVG 字符串或 `path` 文件 → `createNodeFromSvg`，返回 id/ref |
| `createVector` | `vectorPaths`（SVG path + windingRule）或 `vectorNetwork`，返回 id/ref |
| `booleanOp` | union / subtract / intersect / exclude，输入节点 refs → 新节点 |
| `flatten` / `outlineStroke` | 拍平为矢量 / 描边转轮廓 |
| `update` | 全量属性更新：name、x/y、width/height（含 `resizeWithoutConstraints`）、rotation、`relativeTransform`（旋转/斜切矩阵）、visible、locked、opacity、blendMode、cornerRadius + 四角独立 + cornerSmoothing、strokeWeight + 四边独立权重、strokeAlign/Cap/Join、dashPattern、miterLimit、clipsContent、constraints、auto layout 全部（layoutMode 含 GRID、itemSpacing、counterAxisSpacing、padding*、主轴/交叉轴对齐、counterAxisAlignContent、layoutWrap、itemReverseZIndex、sizing modes、layoutSizing、layoutAlign、layoutGrow、layoutPositioning=ABSOLUTE、min/max 宽高、strokesIncludedInLayout、gridRowGap/gridColumnGap/gridRowCount/gridColumnCount/gridRowSizes/gridColumnSizes/gridAutoTracks、子项 gridRowSpan/gridColumnSpan）、isMask/maskType、layoutGrids、guides、exportSettings、reactions、componentPropertyReferences、description（组件/组件集）、devStatus（`{ type: "READY_FOR_DEV" | "COMPLETED", description? }` 或 `null`，仅页面/分区顶层节点）、ELLIPSE 的 arcData；VECTOR 节点可改 `vectorPaths` / `vectorNetwork` / handleMirroring；PAGE 节点可改 name、backgrounds、prototypeBackgrounds |
| `setText` | 见 B |
| `reparent` | 移到新 parent，可选 index、x/y |
| `reorder` | front / back / forward / backward / index |
| `clone` | 复制节点，可指定 parent、x/y、name |
| `group` / `ungroup` | 分组 / 取消分组 |
| `deleteNode` | 批量删除 ids（节点、页面均可） |
| `select` / `zoomTo` | 设置当前选中 / 视口滚到节点 |
| `createPage` / `setCurrentPage` | 新建页面 / 切当前页 |

### B. 文字

| op | 内容 |
|---|---|
| `setText` | 支持 `text`（整段替换）或 `runs`（`[{ text, fontName?, fontSize?, ...style }]` 拼接成富文本）；`rangeStyles`（`[{ start, end, ...style }]` 对最终文本按范围应用样式）。可设 fontName（含 style 与 variable font 的 variationSettings，如 `{ wght: 590 }`；`fontWeight` 本身只读）、fontSize、fontStyle、fills、lineHeight、letterSpacing、textCase、textDecoration + Style/Offset/Thickness/Color/SkipInk、hyperlink、textStyleId、fillStyleId、listOptions、listSpacing、indentation、paragraphSpacing、paragraphIndent、textWrapStyle、hangingPunctuation、hangingList、leadingTrim、文本范围变量绑定；整节点可设 fontName、fontSize、lineHeight、letterSpacing、paragraphSpacing、paragraphIndent、textAlignHorizontal/Vertical、textAutoResize、textCase、textDecoration、textTruncation、maxLines、textStyleId、fillStyleId、listOptions、textWrapStyle、leadingTrim。改前对所有用到的字体 `loadFontAsync`。`openTypeFeatures` 在 Plugin API 里只读，不能显式开关（如 liga/clig） |
| `applyStyle` | 文本节点/文本范围应用 text style、fill style；支持 `range: { start, end }` |

### C. 填充 / 描边 / 效果 / 图片

| op / 写法 | 内容 |
|---|---|
| Paint 对象（fills/strokes） | SOLID（color、opacity、visible、blendMode）；GRADIENT_LINEAR / RADIAL / ANGULAR / DIAMOND（stops、gradientTransform）；IMAGE（image、scaleMode、imageTransform、scalingFactor、filters：exposure/contrast/saturation/temperature/tint/highlights/shadows、opacity）；`{ "variable": "集合/名称" }` paint 级绑定变量；支持多 paint 叠层 |
| `uploadImage` | path / base64 → `figma.createImage` → hash / ref |
| `setImageFill` | 节点 + image（path / `$img` / hash）+ scaleMode（FILL/FIT/CROP/TILE）+ imageTransform + filters |
| `bindVariable` | 节点字段：width、height、min/max 宽高、itemSpacing、counterAxisSpacing、padding*、visible、cornerRadius、四角独立圆角、strokeWeight、四边独立描边、opacity、gridRowGap/gridColumnGap、fills/strokes/effects/layoutGrids、textRangeFills、字符/文字字段（fontFamily、fontSize、fontStyle、fontWeight、letterSpacing、lineHeight、paragraphSpacing、paragraphIndent）、paint 级 color（`fills.0.color`）、effect 级 color/radius/spread/offsetX/offsetY（`effects.0.color`）、layout grid 字段、组件属性值；文本范围绑定用 `field: "textRange.fontSize"` + `start`/`end`；`variable: null` 解除绑定 |
| `setEffects`（或 `update.effects`） | DROP_SHADOW、INNER_SHADOW、LAYER_BLUR、BACKGROUND_BLUR、NOISE（monotone/duotone/multitone）、TEXTURE、GLASS、SHADER（按 id 引用，或用 `listAvailableShaders` + `importShaderById` 导入可用 shader；真机未验证） |
| `applyStyle` | paint / text / effect / grid style 按本地名称、id、库样式 key（`importStyleByKeyAsync`）或 `fromNode`（复用现有节点的样式 id）应用到节点，支持清除（detach） |
| `setLayoutGrids` | 帧的 grid / columns / rows 布局网格（可绑定 grid style） |
| `setGuides` | 帧参考线 |

### D. 变量与样式

| op | 内容 |
|---|---|
| `createCollection` / `renameCollection` / `deleteCollection` | 变量集合 |
| `addMode` / `renameMode` / `removeMode` | 集合 mode 管理（Free/Starter 限制由 Figma 报错透传） |
| `createVariable` | collection、name、type（COLOR/FLOAT/STRING/BOOLEAN）、values（default + 各 mode，值支持 alias）、description、scopes、codeSyntax（WEB/ANDROID/iOS） |
| `setVariableValue` | variable + mode + value（含 alias） |
| `updateVariable` | 改名、description、scopes、codeSyntax |
| `deleteVariable` | 删除变量 |
| `importVariable` | 库变量按 key 导入（`importVariableByKeyAsync`）并返回 id/ref |
| `setNodeMode` / `clearNodeMode` | 给节点设置/清除某个集合的显式 mode（浅色/深色局部覆盖） |
| `createPaintStyle` / `createTextStyle` / `createEffectStyle` / `createGridStyle` | 名称、description、属性；支持字段级变量绑定（Figma 允许的字段） |
| `updateStyle` / `deleteStyle` | 修改 / 删除样式 |

### E. 组件与变体

| op | 内容 |
|---|---|
| `createComponent` / `convertToComponent` | 新建组件节点 / 把节点转组件 |
| `createInstance` | 按组件 id / 名称 / ref，或库组件 key（`importComponentByKeyAsync`）、已有实例的 `fromInstance` 创建实例到 parent，可指定 x/y、name；也支持 `componentSet` + `variant` 按变体属性匹配组件集内变体 |
| `importComponent` / `importComponentSet` | 库组件 / 组件集按 key 导入（`importComponentByKeyAsync` / `importComponentSetByKeyAsync`），返回 id/ref |
| `setInstanceProperties` | 按属性名或属性 key 设置实例属性（TEXT / BOOLEAN / INSTANCE_SWAP / VARIANT / SLOT）；友好名会按组件属性定义解析成完整 key |
| `swapComponent` | 实例替换主组件 |
| `resetOverrides` | 重置实例覆盖 |
| `detachInstance` | 分离实例 |
| `addComponentProperty` | 支持 BOOLEAN / TEXT / INSTANCE_SWAP / VARIANT / SLOT；SLOT 支持 preferredValues、slotSettings（minChildren、maxChildren、allowPreferredValuesOnly）、description |
| `editComponentProperty` / `deleteComponentProperty` | 修改 / 删除组件属性 |
| `combineVariants` | 多个组件合并为 COMPONENT_SET |
| `setComponentPropertyReferences` | 把子层 visible / characters / mainComponent（以及 SLOT 的 slotContentId，写入未验证）绑定到组件属性；支持友好属性名 |
| `update` 的 description | 组件 / 组件集说明 |

### F. 原型交互

| op | 内容 |
|---|---|
| `setReactions` | 节点 reactions，结构同 Figma Reaction：`trigger`（ON_CLICK / ON_HOVER / ON_PRESS / ON_DRAG / AFTER_TIMEOUT / MOUSE_ENTER / LEAVE / UP / DOWN 等）、`actions` 数组（每项 `type`：NODE / BACK / CLOSE / URL / CONDITIONAL / SET_VARIABLE / SET_VARIABLE_MODE 等；destinationId 支持 `$ref`；Figma 已拒绝旧的单个 `action` 字段）、`transition`（DISSOLVE / SMART_ANIMATE / SCROLL_ANIMATE 或 MOVE_IN / MOVE_OUT / PUSH / SLIDE_IN / SLIDE_OUT 带 direction、matchLayers，duration、easing；也可为 null）；传 `[]` 清空 |

### G. 页面 / 视图 / 导出

| op | 内容 |
|---|---|
| `createPage` / `setCurrentPage` / `deletePage` | 页面管理 |
| `update` PAGE | 页面名称、backgrounds、prototypeBackgrounds |
| `select` / `zoomTo` | 选中节点 / 视口定位 |
| `exportSettings`（update 字段） | 节点导出配置：format（PNG/SVG/JPG/PDF）、constraint（SCALE/WIDTH/HEIGHT + value）、suffix、contentsOnly、useAbsoluteBounds、svgOutlineText 等 |
| `setPluginData`（可选） | 节点 pluginData / sharedPluginData 写入，用于打标记 |

## 关键字段规范

### 引用与查找

- `ref` 只能在创建它的 op 之前不存在、批内唯一；`$ref` 只能引用前面已定义的 ref（不支持前向引用）。
- 节点/样式/变量/组件的名称查找：同名多个时报错并列出候选 id；建议优先用 id、key、`$ref`。
- 库资源解析优先级：
  - 样式：`fromNode`（现有节点的 fill/stroke/text/effect/grid style id）> `key`（`importStyleByKeyAsync`）> 本地 id > 本地名称。
  - 组件：`fromInstance`（现有实例的主组件）> `key`（`importComponentByKeyAsync`）> 本地 id > 本地名称；组件集按 `variant` 匹配子组件。
  - 变量：`$ref` > id > `key`（`importVariableByKeyAsync`）> `集合/名称` > 唯一名称。

### Paint / Effect

- Paint 直接使用 Figma Paint 字段，颜色可用 `#rrggbb[aa]` 简写；gradientStops 的 position 0–1；gradientTransform 为 2×3 矩阵（Figma `Transform`）。
- IMAGE paint 的 `image` 可由 CLI 解析 `path` → base64 → hash，或引用前面 `uploadImage` 的 ref/hash。
- Effect 使用 Figma Effect 字段：
  - `DROP_SHADOW` / `INNER_SHADOW`：color、offset `{ x, y }`、radius、spread、blendMode、visible、showShadowBehindNode。
  - `LAYER_BLUR` / `BACKGROUND_BLUR`：radius、visible、blurType。
  - `NOISE`：noiseType（MONOTONE/DUOTONE/MULTITONE）、color、secondaryColor、opacity、noiseSize / noiseSizeVector、density、blendMode、visible。
  - `TEXTURE`：noiseSize / noiseSizeVector、radius、clipToShape、visible。
  - `GLASS`：radius、lightIntensity、lightAngle、refraction、depth、dispersion、visible。
  - `SHADER`：shaderId（需已导入）、properties、visible。
- 多 paint / 多 effect 用数组按顺序传入；更新 fills/strokes/effects 是整体替换，不是合并。

### 文字 runs

- `runs` 示例：`[{ "text": "剩余次数：", "fontSize": 12, "fills": ["#999999"] }, { "text": "8次", "fontSize": 12, "fills": ["#333333"] }]`，拼接后写入 `characters`，再按区间应用各段样式。
- `rangeStyles` 示例：`[{ "start": 0, "end": 4, "textDecoration": "UNDERLINE", "hyperlink": { "type": "URL", "value": "https://..." } }]`。
- 先写 `characters`，再设 `textStyleId` / 范围样式；涉及字体先全部 `loadFontAsync`。

### 变量绑定路径

- 节点字段：直接写字段名（`fills`、`strokes`、`cornerRadius`、`itemSpacing`、`paddingTop`、`width`、`height`、`visible`、`opacity`、`fontSize`、`lineHeight`、`letterSpacing`、`paragraphSpacing`、`paragraphIndent` 等）。
- paint / effect / layoutGrid 级：`fills.0.color`、`strokes.0.color`、`effects.0.color`、`effects.0.radius`、`layoutGrids.0.sectionSize`。
- 文本范围：`field: "textRange.fontSize"` 等 + `start` / `end`。
- paint 级绑定用 `figma.variables.setBoundVariableForPaint(paint, field, variable)` 返回新 paint 后整体写回；节点字段用 `setBoundVariable(field, variable)`（传 Variable 对象，不传 id 字符串）。

### Reactions

```json
{
  "op": "setReactions",
  "id": "12:34",
  "reactions": [
    {
      "trigger": { "type": "ON_CLICK" },
      "actions": [
        {
          "type": "NODE",
          "destinationId": "$dialog",
          "navigation": "OVERLAY",
          "transition": { "type": "MOVE_IN", "direction": "LEFT", "matchLayers": false, "duration": 0.3, "easing": { "type": "EASE_OUT" } }
        }
      ]
    }
  ]
}
```

## 执行语义

1. **CLI 本地校验**：JSON 结构、op 白名单、必填字段、颜色格式、数值范围、ref 定义与引用顺序、图片文件存在且可读；错误退出码 2，不发请求。
2. **插件端预检**（`--dry-run` 到此结束，不写入）：
   - 按需 `loadAllPagesAsync()`（`documentAccess: dynamic-page` 下访问非当前页需要），兼容异步读取 API。
   - 解析所有 `$ref`，建立临时符号表（创建类 op 按声明类型登记），校验目标存在、节点类型与字段合法。
   - 校验字体可加载、变量/样式/组件/库 key 可解析、reaction destination 存在、组件属性名可解析。
   - 输出预检报告：解析后的目标、缺失项、警告；不调用 `commitUndo`。
3. **顺序执行**：预检全部通过后才写入；默认遇错即停，`--continue` 继续后续 op。每个 op 返回 `{ index, op, ok, id?, ref?, hash?, error? }`。
4. **撤销分组**：执行结束（含中途失败）在 `finally` 中调用一次 `figma.commitUndo()`，整批变更成为一个撤销步骤；Figma 无事务，已执行的 op 不回滚，返回明细便于清理或重跑。
5. **超时与负载**：单次请求 300s；图片 base64 随请求传输；大批量拆多个文件，单批建议 ≤ 200 op。
6. **日志**：`log.info` 记 apply 开始/结束/文件/op 数/耗时；`log.debug` 记每个 op 的解析目标与结果；`log.warn`/`log.error` 记失败与预检警告；不打印 token、图片 base64。

结果结构（`--json`）：

```json
{
  "ok": true,
  "file": "备忘录",
  "applied": 5,
  "results": [
    { "index": 0, "op": "createNode", "ok": true, "ref": "hero", "id": "12:345" },
    { "index": 1, "op": "setImageFill", "ok": true }
  ],
  "warnings": []
}
```

## 安全

- **写 token**：hub 启动时生成随机 token，写 `~/.config/figkit/write-token-<port>`（权限 0600，默认 port 38451；支持 `FIGKIT_PORT`）；CLI 调 `apply` 时携带，hub 校验后才转发，转发时剥离 token；读方法不变。
- **能力协商**：插件 hello 与 hub welcome 增加 `write: true` 能力标记；CLI 只向声明 `write` 的插件发 `apply`；插件只接受来自声明 `write` 的 hub 的 `apply`（避免新插件连到旧 hub 绕过 token 校验），并在插件 UI 提供「Allow figkit apply to write to this file while this window is open」勾选框（默认开启，取消勾选即拒绝转发 apply；因为插件无法验证 localhost:38451 上的进程确实是真 hub）。旧插件/旧 hub 给出明确的「请更新并重新运行 Figkit」错误。
- **文件选择**：多个 Figma 文件连接时 `apply` 必须 `--file` 指定，不能默认写最近活跃文件。
- **插件 UI**：显示当前是否可写（connected to 0.4.0+ hub），写入时显示进度；不提供自动写入开关。
- **威胁模型**：同用户本机进程可读 token 文件，等价于同用户本机文件权限；浏览器页面因 Origin 校验不能作为 peer；token 每次 hub 重启轮换；日志不输出 token。
- 不改变现有读请求的鉴权与 Origin 规则。

## 兼容与版本

- `PROTOCOL_VERSION` 保持 1，只新增 `apply` 方法与 `write` 能力标记；旧客户端/旧插件互通仍只读。
- 版本升 0.4.0，去掉 README/package/manifest 中的「read-only」表述；插件名称改为 `Figkit`（manifest 同步）。
- `capabilities: ["inspect"]` 不影响写入（真机已验证）。
- 同步 `skills/figma-implement/SKILL.md` 与发布资产（按现有同步流程）。

## 实现拆分

### Phase 1：协议、鉴权、骨架

- `src/shared/protocol.ts`：`ApplyOp` / `ApplyParams` / `ApplyResult` / `apply` method、`write` 能力标记。
- `src/bridge/hub.ts`：token 生成/校验、多文件要求、能力协商、日志。
- `src/cli.ts` + `src/tools/apply.ts`：`apply` 命令、JSON 解析与本地校验、`--dry-run` / `--json` / `--continue`。
- `plugin/src/apply.ts`：handler 骨架、预检框架、ref 符号表、`commitUndo`。
- 首批 op：`createNode`、`update`、`setText`、`deleteNode`、`select`。
- 测试：schema/ref 校验、token 拒绝、旧插件/旧 hub 能力错误、fake-figma 写入基础。

### Phase 2：样式、填充、效果、图片、矢量

- `setImageFill` / `uploadImage` / `applyStyle` / `setEffects` / `bindVariable`。
- `createSvg` / `createVector` / `booleanOp` / `flatten` / `outlineStroke`。
- `setLayoutGrids` / `setGuides` / `exportSettings`。
- 测试：paint/effect/gradient/image 序列化与校验；fake-figma 补齐对应方法。

### Phase 3：变量、组件、原型、页面

- 变量集合与变量、mode、样式创建/更新/删除、库变量导入。
- 组件创建/转换、实例创建（含库组件、fromInstance、componentSet+variant）、实例属性、组件属性与引用、组件集合并。
- `setReactions`、`devStatus`、页面操作、`setPluginData`。
- 测试：fake-figma 变量/样式/组件/reactions 行为；hub 端到端 apply。

### Phase 4：文档、版本、真机验证

- 更新 `skills/figma-implement/SKILL.md`、`docs/`、README。
- 版本 0.4.0，`npm run release:sync`，更新本地 skill 资产。
- 真机冒烟（先复制到 Drafts 或新建测试文件）：
  - 建节点/自动布局、写图片与 filters、文字 runs/样式、渐变/阴影/模糊/蒙版。
  - 变量创建/绑定/mode、远程样式/组件 fromNode/fromInstance/applyStyle、组件集与实例属性。
  - reactions、devStatus、commitUndo 整体撤销、无 token 拒绝、多文件必须 `--file`。
  - 用 `figkit design` / `screenshot` 读回确认；`npm run check` 全绿。

## 涉及文件

- `src/shared/protocol.ts`
- `plugin/src/apply.ts`（新，按 节点/文字、paint/效果、变量/样式、组件、原型 拆内部模块）
- `plugin/src/code.ts`
- `plugin/src/ui.html`
- `plugin/manifest.json`
- `src/bridge/hub.ts`
- `src/tools/apply.ts`（新）
- `src/tools/ops.ts`
- `src/cli.ts`
- `skills/figma-implement/SKILL.md`
- `docs/`
- `test/apply.test.ts`（新）、`test/fake-figma.ts`、`test/fake-plugin.ts`、`test/cli.test.ts`

## 风险与注意事项

- **Figma dynamic-page 异步 API**：样式设置用 `setTextStyleIdAsync` / `setFillStyleIdAsync` / `setStrokeStyleIdAsync` / `setEffectStyleIdAsync` / `setGridStyleIdAsync` / `setRangeTextStyleIdAsync` / `setRangeFillStyleIdAsync`；变量用 `getVariableByIdAsync` / `getVariableCollectionByIdAsync`；reactions 用 `setReactionsAsync`；不要用已废弃的同步 id 版本。
- **字体**：修改任何影响文字渲染的属性前必须 `loadFontAsync`，runs 里所有字体都要先加载；加载失败在预检阶段报错。
- **自动布局顺序**：子节点先 append 到 auto-layout 父级，再设置 `layoutSizingHorizontal/Vertical` 的 HUG/FILL；`resize()` 会重置 sizing 模式，需先 resize 再设 sizing；修改 layoutMode 在相关属性之前。
- **实例子层**：实例内部子层 id 为 `I<instance>;<mainLayerId>`，只允许改可覆盖属性；不支持的修改报错并指出 op。
- **大文件**：预检不要全量序列化，只按 id 查询；`loadAllPagesAsync` 仅在必要时调用。
- **部分失败**：Figma 无事务，靠预检 + 返回明细 + `commitUndo` 缓解；`--continue` 时明确报告失败 op 索引。
- **未验证项**：`capabilities: ["inspect"]` 是否阻止写入、SLOT `slotContentId` 引用写入、SHADER 效果写入、`importShaderById` 可用性；实现时先做小范围真机验证。

## 插件 API 仍做不到的

- HTML / 代码 → Figma 设计稿（官方 `html_to_figma` 一类能力）。
- 生成图片、图表、创建 Shader（只能放已有图片、引用或导入已有 shader；图片可用本地 gpt-image2 生成后再 apply）。
- Code Connect 写入、评论写入（评论可通过 REST 另做）。
- 页面 `flowStartingPoints` 在插件 API 里是只读的。
- 文字 `openTypeFeatures`（如显式关闭 liga/clig）在插件 API 里只读，apply 不能改。
- 节点 `annotations` 在插件 API 里是只读的（AnnotationsAPI 只能管理标注分类）。
- SHADER 效果写入：typings 有相关字段，但真机未验证。

## 实现状态（0.4.0）

- Phase 1–3 已实现：`figkit apply`（`--dry-run` / `--json` / `--continue` / `--file`）、hub 写 token 与 `write` 能力协商、插件端预检/顺序执行/单次 `commitUndo()`，以及上述动作清单全部 op。
- 代码位置：`src/shared/apply.ts`（字段词汇与 REF_OPS）、`src/tools/apply.ts`（CLI 本地校验/颜色归一化/文件读取）、`src/bridge/hub.ts`（token/能力/多文件）、`plugin/src/apply.ts` + `apply-core.ts` / `apply-media.ts` / `apply-vars.ts` / `apply-components.ts`。
- 补充约定：
  - `booleanOp` 用 `operation`（`union|subtract|intersect|exclude`）；`reorder` 用 `to`（`front|back|forward|backward` 或索引）。
  - `applyStyle` 的 `type` 为 `paint|text|effect|grid`（大小写均可），来源四选一：`style`（id/$ref/本地名称）、`key`（库 key）、`fromNode`、`detach: true`；paint 可用 `field: fills|strokes`，text 可用 `range: { start, end }`。
  - `bindVariable` 的 `variable` 可为 `null` 解除绑定；路径支持 `fills.N.color`、`strokes.N.color`、`effects.N.color|radius|spread|offsetX|offsetY`、`layoutGrids.N.sectionSize|count|offset|gutterSize`、`textRange.<字段>`（配 `start`/`end`）、`componentProperties.<名称>` 及节点/文本绑定字段。
  - `createInstance` 组件来源四选一：`component`（id/名称/$ref）、`key`（库组件）、`fromInstance`、`componentSet` + `variant`。
  - `addComponentProperty` 可用 `ref` 引用属性全名；`setComponentPropertyReferences`、`editComponentProperty`、`deleteComponentProperty`、`setInstanceProperties` 均支持友好名或 `$ref`。
  - `setReactions` / `update.reactions` 的 `destinationId` 支持 `$ref`。
  - 文本样式 `createTextStyle`/`updateStyle` 的 `bindings` 支持字段级变量绑定。
- 测试：`test/apply.test.ts`、`test/apply-ops.test.ts`（291 用例，fake Plugin API 覆盖变量/样式/组件/实例/图片/矢量/交互）。
- 仍未真机验证：SHADER 效果导入/写入、库资源 key 成功导入、多 mode（Free 计划限制）、`createSlot` 插入 slot 内容。
