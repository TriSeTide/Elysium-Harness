# P0 Devouring Ouroboros 技术验证报告

> 日期：2027-01-01，2027-01-02 继续验证。状态：**部分通过**，P0 实验代码位于 [`experiments/p0-devouring-ouroboros/`](../../experiments/p0-devouring-ouroboros/README.md)。未开始生产插件实现。

## 1. 环境

- Windows，虚拟桌面物理分辨率 1920×1080，系统缩放 125%；Electron 报告的工作区为 1536×864 DIP。
- Node 24.22.3（使用 DSH 自带 runtime），Electron 44.11.5（独立安装到临时目录，仅用于本报告验证）。
- 验证期间没有连接真实 Ayla 后端；Gateway 为本地模拟服务。

## 2. 已验证

| 项目 | 结果 | 证据 |
|---|---|---|
| Gateway 能力授权 | 通过 | `scripts/smoke.mjs`：L0 下 `pet_pose`/`pet_say` 成功；未授权 `pet_look` 返回 `capability_denied`；授予 L2 后截图与点击成功。 |
| 超时语义 | 通过 | 宿主不响应时 `pet_say` 返回 `timeout_unknown`，不伪造成功、不自动重试。 |
| 位置/租约/epoch | 通过 | `rest` 后工具返回 `not_placed`；短 TTL 不续租后自动回到 `resting` 且 epoch 递增。 |
| 旧 epoch 取消与迟到结果 | 通过 | `test/gateway.test.mjs`：`rest` 会立即取消等待中的命令并返回 `stale_epoch`；旧宿主迟到结果被 409 `stale_epoch` 拒绝；租约到期同样取消等待命令。 |
| MCP 协议 | 通过 | stdio `initialize` / `tools/list` / `tools/call`；工具名 `pet_state`、`pet_pose`、`pet_say`、`pet_move`、`pet_look`、`desktop_click`；`pet_look` 返回 image content block 与尺寸元数据。 |
| 透明宿主外观与占位动作 | 通过 | 真实 Electron 桌面宿主接受 L2 放置，完成 `pet_pose` / `pet_say` / `pet_move`；截图可见透明窗口中的占位蛇与气泡。 |
| 真实 Live2D 模型 | 通过 | 用户提供的 `Elysia-Classic-Stage`（3328×4992，17 个表情、15 个 Show 动作 + Idle）经 `pixi-live2d-display 0.4.0` + PixiJS 6.5.10 + 官方 Cubism Core 在 Electron 透明宿主加载；`Idle#0`、`Show#1`、`Show#12`、`Show#0` 及表达式「笑容 OK」「轻合右眼」调用均返回 true；截图可见角色渲染。 |
| 整个桌面截图 | 通过 | Windows PowerShell GDI 捕获/压缩为 1600×900 JPEG；宿主经 Gateway/MCP 返回截图；坐标原点、缩放与尺寸元数据正确。 |
| 整个桌面点击 | 通过 | 在真实屏幕上点击安全目标窗口中心；目标页记录到对应 DIP `screenX/screenY`，证明点击实际到达目标，而非只相信 RPC 返回值。缩放后再次通过：截图坐标 (458,271) → 物理 (550,325)。 |
| 插件 standalone / managed | 通过（模拟 ctx） | `test/plugin.test.mjs` 2/2：注册 `ayla-pet` stdio MCP；standalone 调 `sessionController.prompt`；managed 注册两个 Daybreak kind 并调用 `daybreakSentinel.publish`，且不双投。 |
| 真实 DSH 挂载 | 通过（启动级） | 临时 DSH profile 安装 P0 bundle 后，`real-dsh-check.mjs` 无界面启动真实 DSH web（`--no-open --port 0`），观察到真实 `mcpManager` 启动了 P0 `mcp-server.mjs` 子进程。 |
| 截图压缩 | 通过（helper + 坐标单测 + 真实 e2e） | JPEG quality 82、最大宽 1600：1920×1080 → 1600×900，约 130–200 KB（此前 PNG 约 0.5–1.2 MB）；`scale=0.8333`。真实 e2e 用缩放截图点击并通过。 |
| 鼠标命中区/穿透 | 通过 | 真实 Electron 宿主悬停在安全目标窗口上方：点击桌宠矩形产生 `pet-interaction` 的 `tap`，目标窗口未收到点击；点击透明区域时目标窗口收到点击且没有产生桌宠互动。 |
| 拖动/右键/双击 | 未单独验证 | 代码有交互分支，自动测试只覆盖单击与穿透。 |

已执行的命令（非 UI 部分）：

```text
node scripts/smoke.mjs
  P0 gateway/MCP smoke PASSED. Commands delivered: pet_pose, pet_say, pet_look, desktop_click

node --test test/plugin.test.mjs
  tests 2 / pass 2 / fail 0   （后续与 gateway/coords 一起 6/6 通过）

node scripts/real-dsh-check.mjs
  PASS real DSH mcpManager launched P0 MCP server: {"pid":35780,...,"name":"DeepSeek Harness.exe"}
```

Electron 端到端测试在用户允许抢前台后重跑通过（包括缩放截图、命中区与透明区穿透）；用于验证的桌面截图已从本机 `artifacts/` 删除。

## 3. 关键发现

1. **DPI 坐标必须换算。** Electron 的 `BrowserWindow.getBounds()` 与页面 `screenX/screenY` 是 DIP，125% 缩放下目标窗口中心 DIP 为 440,260，物理像素为 550,325。第一次按 DIP 坐标直接调用 GDI/`mouse_event` 导致映射错误与一次测试失败；改用 `screen.dipToScreenPoint`（或明确物理坐标）后通过。生产实现必须统一约定：MCP 截图坐标 = 物理截图像素，宿主负责 `origin` 与 DPI 映射，不能用 DIP 直接当物理坐标。
2. **整个桌面点击可由系统级 `mouse_event` 完成，但需要目标回执。** 点击是否命中窗口不能以 RPC 返回 `clicked:true` 为准，必须用目标窗口日志/屏幕回读或窗口响应验证。P0 用安全目标窗口记录第一次点击后才判通过。
3. **截图体积需要控制。** 1920×1080 PNG 约 0.5–1.2 MB；完整桌面在复杂内容下可达数 MB，经 Gateway/MCP 传输会挤占上下文与超时预算。正式实现应压缩、降采样或分块，并设置保留期限。
4. **租约续期必须由宿主心跳驱动且由 Gateway 校验。** P0 在 `heartbeat` 中续租、在 `poll`/工具调用前检查过期；过期后 epoch 递增、宿主隐藏。真实实现还需把旧宿主 epoch 的迟到结果明确拒绝。
5. **本机环境存在 `ELECTRON_RUN_AS_NODE=1`。** 从 DSH 进程启动 Electron 测试时必须清除该变量，否则 Electron 会以普通 Node 运行并报 `Cannot find module 'electron'`。
6. **Linux/Cubism 与资源授权仍未验证。** 本次没有使用任何 Live2D 模型；占位蛇仅验证 Electron 透明窗口与协议，不等于 Live2D 渲染通过。
7. **旧 epoch 的迟到结果必须拒绝。** 2027-01-02 补充：Placement 变化会立即取消 pending 命令；Gateway 对旧宿主迟到的 `/host/results` 返回 409 `stale_epoch`；租约到期定时器也会取消等待命令，而不是等 MCP 超时。相关单测 2/2 通过。
8. **截图压缩与坐标缩放。** 默认 JPEG 82、最大宽 1600；返回 `width/height` 为图片尺寸，`desktopWidth/desktopHeight` 为物理桌面尺寸，`scale` 用于 `desktop_click` 反算。缩放后的真实 Electron e2e 已通过。
9. **真实 DSH 挂载已验证到 mcpManager 启动 P0 MCP 子进程。** 使用临时 DSH home/profile，`--no-open --port 0`，未接触用户当前 profile；尚未通过真实模型验证工具列表或 Daybreak 唤醒完整回合。
10. **顶层窗口的 z-order 与命中区。** 测试中第二个安全目标窗口 `moveTop()` 后盖住了原本置顶的桌宠窗口；宿主在光标进入桌宠矩形时重新 `setAlwaysOnTop` + `moveTop()` 后点击才正确落到桌宠。命中判定改用主进程每 33ms 读取 `screen.getCursorScreenPoint()` 与桌宠矩形（CSS 60,140,220×250）比较；这比依赖转发 mousemove 稳定。真实产品若旁边有其他置顶浮窗，也需要同样处理。
11. **真实 Live2D 模型已接入。** `local-models/` 保存用户提供的 `Elysia-Classic-Stage`（不进仓库）；模型经本机 loopback HTTP 服务加载，不依赖 file:// XHR。全尺寸 3328×4992 缩到 220×250 的桌宠区域后为全身小图，说明 P0 的显示区域需要为正式桌面宠物放大/取景。
12. **动作优先级与串行化。** `Idle` 必须用 `MotionPriority.IDLE`，显式动作 `Show#n` 若紧跟上一次动作需用 `FORCE` 或被同优先级拒绝（返回 false）；连续姿态/表情调用过快会互相覆盖，正式实现应按动作完成/用户输入排队，而不是无脑并发。

## 4. 未验证/待办

- Live2D 性能预算（三张 4096 贴图的内存/帧率）、语音口型同步、更多动作到语义动作的映射、模型分发授权。
- 拖动、右键、双击的自动化验证（单击命中与透明区穿透已通过）。
- 在真实 DSH 临时 profile 中确认工具列表出现在真实模型工具面，以及 Daybreak 订阅/唤醒完整回合（已确认 `mcpManager` 启动 P0 MCP 子进程）。
- 多显示器混合 DPI 的坐标映射；当前只有单显示器 125%。
- 真实模型工具调用闭环（当前只到 mcpManager 启动子进程）。
- OBS 工具、直播弹幕、Android 宿主、访客迁移与真实 Ayla 账号/位置后端。

## 5. 建议下一步

1. 先做 **Live2D 模型授权与运行时 PoC**，通过后再把占位蛇替换为真实渲染。
2. 为整个桌面能力补“本机逐项同意 + 急停 + 审计”的真实 UI 流程；P0 中只有本地 admin 授权，不能直接上线。
3. 在临时 DSH profile 中挂载 P0 插件，验证真实 `mcpManager` 与 Daybreak；不要在用户当前运行 profile 中直接启用。
4. 把不同置顶窗口下的命中区/穿透行为、拖动与多显示器 DPI 纳入验收。
