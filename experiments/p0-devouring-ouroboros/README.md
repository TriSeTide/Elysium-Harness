# P0 Devouring Ouroboros 技术验证

这是 [Devouring Ouroboros 需求与架构规划](../../docs/architecture/devouring-ouroboros.zh.md) 的 P0 实验，不是可发布插件。目标是在不依赖真实 Ayla 后端的情况下验证：

- 透明置顶 Electron 宿主、鼠标穿透/命中区域、拖动与占位动作/气泡；
- 整个 Windows 桌面的截图与按截图坐标点击（含多显示器/DPI 坐标映射）；
- Ayla Pet Gateway 的 Placement、租约、epoch、能力授权、长轮询命令、超时；
- 标准 MCP stdio 工具面（`pet_state` / `pet_pose` / `pet_say` / `pet_move` / `pet_look` / `desktop_click`）；
- DSH 插件注册 MCP，以及 standalone（`sessionController.prompt`）与 managed（`daybreakSentinel.publish`）两种入站投递。

## 目录

| 路径 | 作用 |
|---|---|
| `src/gateway.mjs` | 本地模拟 Ayla Pet Gateway；HTTP long-poll + `/mcp/tool` + `/events`。 |
| `src/mcp-server.mjs` | stdio MCP server；由 DSH `mcpManager` 或任意 MCP 客户端启动。 |
| `src/host/` | Electron 透明桌宠宿主；当前形象是可替换的占位蛇，不是 Live2D 模型。 |
| `src/host/coords.cjs` | 截图坐标 → 物理桌面坐标的换算（origin + scale）。 |
| `src/host/windows-desktop.ps1` | 整个桌面截图（PNG/JPEG、缩放）、鼠标点击、屏幕信息；使用 GDI + `mouse_event`。 |
| `src/click-target/` | 验证“整个桌面点击”的安全目标窗口，仅记录点击日志。 |
| `src/plugin/` | P0 的 DSH 插件原型（纯 ESM）；生产插件仍需 TypeScript、Host+Client、设置页。 |
| `scripts/smoke.mjs` | Gateway + MCP + 模拟宿主冒烟。 |
| `scripts/e2e-electron.mjs` | 真实 Electron 宿主 + 真实桌面截图/点击端到端测试（会打开窗口并移动鼠标，游戏/工作时不要运行）。 |
| `scripts/real-dsh-check.mjs` | 在临时 DSH profile 中无界面启动真实 DSH，验证真实 `mcpManager` 启动 P0 MCP。 |
| `test/plugin.test.mjs` | 插件 standalone/managed 投递的无界面测试。 |
| `test/gateway.test.mjs` | 租约过期、旧 epoch 取消与迟到结果拒绝测试。 |
| `test/coords.test.mjs` | 截图缩放/origin 坐标换算测试。 |

## 运行

使用 DSH 自带的 Node 24.22.3：

```powershell
$node = 'E:\DSH-Desktop\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$electron = '<path>\node_modules\electron\dist\electron.exe'

& $node .\scripts\smoke.mjs
& $node --test .\test\*.test.mjs

# 需要先安装 Electron 44.11.5；会打开窗口并点击安全目标窗口
$env:P0_ELECTRON = $electron
& $node .\scripts\e2e-electron.mjs
```

没有 `P0_ELECTRON` 时脚本会找本目录的 `node_modules/electron/dist/electron.exe`。装 Electron 后要把 `ELECTRON_RUN_AS_NODE` 从子进程环境里移除（测试脚本已经处理）。`e2e-electron.mjs` 会打开真实窗口、移动鼠标并点击安全目标窗口，运行前请让用户暂时不要动鼠标。

真实 DSH 挂载检查使用**临时** DSH home，不修改用户当前 profile：

```powershell
$home2 = Join-Path $env:TEMP 'p0-dsh-home'
$env:DSH_HOME = $home2
# 创建临时 profile（p0 名称不是内置 web，必须带 --from-default-profile）
& 'E:\DSH-Desktop\resources\runtime\cli\bin\dsh.cmd' --profile p0 --from-default-profile web --dump-config
# 编辑 $home2\profiles\p0\package.json：在 dependencies 加入
#   "@trisetide/devouring-ouroboros-p0": "link:E:/Elysium-AyerElysia/Elysium/Elysium-Harness/experiments/p0-devouring-ouroboros/plugin"
# 并在 dsh.profile.bundles 末尾加入 @trisetide/devouring-ouroboros-p0
& 'E:\DSH-Desktop\resources\runtime\primary-runtime\dependencies\node\bin\node.exe' `
  'E:\DSH-Desktop\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs' `
  --dir "$home2\profiles\p0" install
$env:P0_DSH_HOME = $home2
& 'E:\DSH-Desktop\resources\runtime\primary-runtime\dependencies\node\bin\node.exe' .\scripts\real-dsh-check.mjs
```

## 已知限制（P0）

- `src/host` 是占位 2D 蛇，**没有验证 Live2D Cubism 运行时、模型加载、动作参数和口型**；本地没有可核实可用于直播的 Live2D 模型，旧爱莉模型也禁止直播。
- 命中区使用主进程每 33ms 轮询光标位置并与桌宠矩形比较；实测桌宠区域点击产生 `tap` 互动事件，透明区域点击穿透到下方安全目标窗口。悬停进入桌宠时会重新 `setAlwaysOnTop/moveTop`，避免后创建的顶层窗口（例如测试目标）盖住桌宠。**拖动、右键和双击尚未单独验证**。
- 全局能力（`screen.read` / `desktop.input`）在 P0 用 `L2_CAPABILITIES` 直接授予；真实流程必须由主人/目标电脑本机逐项同意。
- Gateway 只监听 `127.0.0.1`、无 TLS/持久化/多租户；不是生产网关。
- 真实 DSH 挂载已验证到“真实 `mcpManager` 启动 P0 MCP 子进程”，但没有通过真实模型/UI 读取工具列表、没有验证 Daybreak 订阅后唤醒完整回合。
- 整个桌面截图默认 JPEG 质量 82、最大宽 1600（1920×1080 → 1600×900，约 130–200 KB）；`desktop_click` 会按 `scale` 反算物理坐标。缩放后的 Electron 端到端测试已通过：截图坐标 (458,271) 换算为物理 (550,325)，命中安全目标窗口中心。
- OBS、直播弹幕、Android 宿主、访客迁移属于后续阶段，P0 未开始。

## 产物与隐私

`artifacts/` 已在 `.gitignore` 中，只有日志/测试记录会写入，不应提交到仓库。测试产生的桌面截图包含当前桌面内容，验证后已删除，不进入版本库。
