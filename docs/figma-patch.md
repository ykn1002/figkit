# 补丁版 Figma（只读文件运行 Figkit 插件）

Figma 桌面端对只读设计文件会隐藏 `Plugins → Development → Import plugin from manifest…` 入口，导致 Figkit 插件没法在别人的设计稿里运行。社区补丁 [sublimter/figma-plugins-patch](https://github.com/sublimter/figma-plugins-patch) 会复制一份独立的 Figma 副本并恢复插件入口，只恢复菜单和本地开发插件，不改文件的服务端权限，也不动原版 Figma。

补丁源码已内置在本仓库 `tools/figma-plugins-patch/`（含兼容 Windows 的 `scripts/patch-figma.py` 和 `scripts/launch-experiment.cmd`），不需要另外克隆上游仓库；原版许可见 `tools/figma-plugins-patch/LICENSE`。

## 环境要求

- 已安装 Figma 桌面客户端
- Python 3、Node.js 22+（至少 22.13.0）
- macOS：系统自带 `ditto`、`codesign`
- Windows：系统 PowerShell

依赖已放在 `tools/figma-plugins-patch/vendor/`，不需要 `npm install`。

## 安装与构建

先把内置的补丁目录复制到用户目录（npm 全局安装的路径如下，git 仓库里是 `tools/figma-plugins-patch`）：

```bash
# macOS
cp -R "$(npm root -g)/@ykn1002/figkit/tools/figma-plugins-patch" ~/figma-plugins-patch
cd ~/figma-plugins-patch
python3 scripts/patch-figma.py --check    # 确认 compatible 为 true
python3 scripts/patch-figma.py
```

```powershell
:: Windows（Python 命令可能是 python 或 py -3）
Copy-Item -Recurse "$(npm root -g)\@ykn1002\figkit\tools\figma-plugins-patch" "$env:USERPROFILE\figma-plugins-patch"
cd $env:USERPROFILE\figma-plugins-patch
python scripts\patch-figma.py --check     # 确认 compatible 为 true
python scripts\patch-figma.py
```

- **macOS** 产物在 `~/figma-plugins-patch/.local/Figma Plugin Experiment.app`，原版 `/Applications/Figma.app` 不变。
- **Windows** 产物在 `%USERPROFILE%\figma-plugins-patch\.local\Figma Plugin Experiment\`（里面有 `Figma.exe` 和 `resources\app.asar`），原版 `%LOCALAPPDATA%\Figma` 不变。
  - 脚本自动在 `%LOCALAPPDATA%\Figma\app-*`、`%LOCALAPPDATA%\Figma`、`%ProgramFiles%\Figma` 里找 `resources\app.asar`，也可以 `--source <Figma 安装目录>` 手动指定。
  - 复制后如果副本 `Figma.exe` 的 Electron ASAR 完整性校验 fuse 是开启状态，脚本会把它关掉并在报告里输出 `asarIntegrityFuseDisabled`；`--check` 的 `asarIntegrityFuse` 字段显示原版状态。

## 导入 Figkit 插件（只需一次）

1. 找到 Figkit 的插件目录：npm 全局安装时为 `$(npm root -g)/@ykn1002/figkit/plugin/`；git 仓库里为 `plugin/`（git checkout 需要先 `npm ci && npm run build` 生成 `plugin/dist/`）。
2. 在补丁版 Figma 里打开设计文件，`Plugins → Development → Import plugin from manifest…`，选该目录下的 `manifest.json`。
3. 之后每次在补丁版 Figma 里运行 `Plugins → Development → Figkit`，保持插件小窗口开着。

`figkit update` 会替换同一路径下的插件文件，不用重新导入；更新后关掉插件窗口再运行一次。

## 日常启动

```bash
# macOS
# 1. 先通过 Figma → Quit 退出原版
# 2. 启动补丁版
cd ~/figma-plugins-patch && bash scripts/launch-experiment.sh
```

```powershell
:: Windows
:: 1. 先退出原版 Figma（启动脚本会检查原版进程是否已退出）
:: 2. 启动补丁版
cd %USERPROFILE%\figma-plugins-patch
scripts\launch-experiment.cmd
```

打开设计文件，运行 `Plugins → Development → Figkit`，然后 `figkit status` 确认连接。只读权限即可，不需要编辑权限。

## 原版 Figma 升级后重建

补丁副本不会自动升级。原版 Figma 升级后先检查兼容性，再重建：

```bash
# macOS
cd ~/figma-plugins-patch
python3 scripts/patch-figma.py --check    # 看 compatible 是否为 true
rm -rf ".local/Figma Plugin Experiment.app"
python3 scripts/patch-figma.py
```

```powershell
:: Windows
cd %USERPROFILE%\figma-plugins-patch
python scripts\patch-figma.py --check
rmdir /s /q ".local\Figma Plugin Experiment"
python scripts\patch-figma.py
```

`compatible` 为 `false` 时等上游 [sublimter/figma-plugins-patch](https://github.com/sublimter/figma-plugins-patch) 更新后再试；更新 Figkit 后 `tools/figma-plugins-patch/` 里的补丁脚本也会跟着更新，重新复制到 `~/figma-plugins-patch` 覆盖即可。

## 恢复原版 / 卸载

- **恢复原版**：退出补丁版 Figma，正常打开原版 Figma 即可。
- **卸载**：

  ```bash
  npm uninstall -g @ykn1002/figkit
  rm -rf ~/figma-plugins-patch      # Windows 在资源管理器删除 %USERPROFILE%\figma-plugins-patch
  # 如果手动复制过 skill，再删所用 Agent 的 skills 目录里的 figkit
  ```

## 常见问题

- **补丁版 Figma 弹权限或要求重新登录**：副本用的是本地临时签名（macOS），按提示允许/登录即可；Windows 副本与原版共用 `%APPDATA%\Figma` 配置。
- **找不到 Plugins 菜单**：确认打开的是补丁版副本，不是原版。
- **`figkit status` 没连接**：确认 Figkit 插件在补丁版 Figma 里运行且窗口没关。
- **Windows 提示找不到 Figma 安装目录**：用 `--source "C:\Users\<你>\AppData\Local\Figma\app-<版本>"` 指定包含 `Figma.exe` 和 `resources\app.asar` 的目录。
- **Windows 上启动脚本提示请先退出原版**：通过 Figma 菜单完全退出原版再运行 `launch-experiment.cmd`。

> 补丁源码来自 [sublimter/figma-plugins-patch](https://github.com/sublimter/figma-plugins-patch)（MIT，`tools/figma-plugins-patch/LICENSE`），Windows 兼容脚本的 asar 补丁逻辑和 fuse 处理已用模拟目录验证过，但还没有在真实 Windows + Figma 上实测。
