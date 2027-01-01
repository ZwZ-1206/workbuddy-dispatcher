# Changelog

记录 `workbuddy-dispatcher` 从最初原型一路打磨到 v1.5.0 完全体、被 `WorkBuddy 5.14.2` 背刺后被迫写出 v1.6.0、最终靠 Windows 离屏子会话在 v2.0.0 绝地反杀超越 v1.5.0 的完整演进史

---

## [2.1.0] - 2027-01-01（跨年献礼 · DSH 原生 Cordis 插件 + 五端真机大满贯 + 全屏游戏免打扰）

> 🎆 **2027 新年快乐！** 跨年零点顺手补上了打 CS2 踩出来的全屏游戏防打扰守卫，祝大家新的一年额度管饱、发版丝滑、排位连胜！

### 新增
- **DeepSeek Harness (DSH) 原生 Cordis 插件（`dsh-plugin/` + `scripts/install-dsh-plugin.mjs` + `npm run install:dsh`）**：
  - 无需额外配置 MCP，一键挂载 DSH 原生右侧栏 **「WorkBuddy 控制台」** 标签页、对话顶栏 **`WorkBuddy`** 快捷入口、设置页专区，以及 3 个原生 DSH 工具（`dispatch_workbuddy`、`workbuddy_bridge_status`、`open_workbuddy_console`）
  - 安装器将物理包壳稳定存放在 `~/.dsh/profiles/<profile>/.local-plugins/dsh-workbuddy-dispatcher/`（并通过相对 `file:` 依赖同步 `pnpm-lock.yaml` + 镜像到 `node_modules`），同时采用 Cordis v4 原生异步 `apply(ctx)` 入口与卸载竞态保护，规避 `pnpm` 自删与仓库移动导致 DSH 启动报错
- **浅色/深色自适应控制台主题（`scripts/build-console.mjs` + `src/console-app.mjs` + `dsh-plugin/client.js`）**：
  - 新增 `html[data-wb-theme="light"]` 浅色磨砂主题，DSH 内嵌 iframe 直接对接 DSH 原生 `data-ds-dark-theme` / `colorScheme` DOM 契约，经 `MutationObserver` + `postMessage` 实时同步深浅色切换；Antigravity 暗色透明壁纸体验保持 100% 不变
  - `console-app.mjs` 自动检测内嵌 iframe 环境（`window.self !== window.top`）启用透明底座
- **一键独立桌面控制台启动命令（`scripts/open-console.mjs` + `npm run console`）**：
  - 为纯 WorkBuddy 自驱、Codex CLI、Claude Code 等无侧边栏宿主提供 Edge `--app=` 无边框原生桌面窗口，无需打包大体积 `.exe`，且 `#k=` 鉴权密钥全程不经过大模型
- **全屏游戏免打扰签到守卫（`scripts/daily-checkin.mjs`）**：
  - 定时签到拉起子会话前通过 Win32 `SHQueryUserNotificationState` 检测 `QUNS_RUNNING_D3D_FULL_SCREEN` / `QUNS_BUSY` / `QUNS_PRESENTATION_MODE`，打 CS2 等全屏游戏时自动静默跳过、绝不中途拉起 BgDesk 虚拟显示会话，退出全屏后由 30 分钟重试自动补领
- **五端真机全链路实测通过**：
  - 完成 **Antigravity、DeepSeek Harness (DSH)、Cursor (Grok Build)、Codex CLI (v0.155.1)、WorkBuddy 自驱** 五端真机联调（含自驱模式 10.5 秒 0 积分新标签页零递归闭环验证）

### 修复与优化（含两轮红队终审加固）
- **修复子会话冷启动 WorkBuddy 超时 & RDP 修饰键卡死假点火 Bug（`src/child-session-sender.mjs` + `src/config.mjs`）**：
  - 改为直接通过 `bgdesk call launch` 启动主 `WorkBuddy.exe`（并立即检查 `launchRes.ok` + 补齐异步注册表 exe 解析），冷启动恢复至约 2 秒秒起
  - 发单前自动释放 Windows RDP Child Session 中可能因主桌面 `Alt+Tab` 卡死的 `Alt` 修饰键、点击渲染区安全空白再发 `Ctrl+N` 并清空草稿；同时收紧 OCR 点火真校验与失败自愈兜底，彻底消除假点火与假阳性确认
- **加固 DSH 路由鉴权与 401 自动恢复闭环（`dsh-plugin/index.mjs` + `src/dashboard.mjs` + `src/console-app.mjs` + `dsh-plugin/client.js`）**：
  - `/workbuddy-dispatcher/info` 补齐 `GET`-only、`requestRejection`、loopback/`trustedHosts` 校验与同源拦截，去除错误栈泄露；DSH `open_workbuddy_console` 永远不向模型回显 `#k=`
  - `dashboard.mjs` 在 `dsh-app://app` 内嵌 iframe 密钥过期/缺失时返回 `401` 而非 `403`，打通 `wb-auth-expired` 自动重拉刷新闭环；`close()` 补齐 `server.closeAllConnections?.()` 防止重载时端口漂移
- **对齐 MCP 工具协议与参数边界（`src/index.mjs` + `src/dispatcher.mjs`）**：
  - `workbuddy_bridge_status` 补齐 `annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }` 与 `childSession` 状态摘要字段；统一钳制 `maxRework` / `timeoutMs` / `maxPreviewChars` 并过滤 `null`/空白串
- 修复 `package.json` 中 `install:skill` 脚本参数，改为精确指向 `--skill-only`

---

## [2.0.1] - 2026-12-31（通用分流 Skill + 三轮红队终审加固版）

### 新增
- **通用多宿主分流 Skill & 一键安装器（`skills/delegate-workbuddy/SKILL.md` + `scripts/install-plugin.mjs` + `plugin.json`）**：
  - 仓库自带宿主无关的路由 Skill，支持 Antigravity、Claude Code、Codex CLI、Cursor 与 DeepSeek Harness 开箱即用，补齐无非阻塞定时器宿主的低频异步验收闭环
  - 新增 `npm run install:skill`（仅装路由 Skill，避免与手动全局 MCP 配置双进程撞车）与 `npm run install:plugin`（Antigravity 一键整包安装：插件清单 + 图标 + Skill + 动态 `mcp_config.json`）
  - 安装器自动剥离 Windows UTF-8 BOM、拒绝静默覆盖损坏的 JSON、保留用户已有 `mcpServers` 与自定义 `command`/`env`，全新安装写入空 `env: {}` 不锁死海外版模型

### 修复与加固（经三轮红队审计 + 真机 stdio 冒烟实测）
- **MCP 握手与鉴权纵深加固（`src/index.mjs`）**：
  - 9 个内部 `console_*` 工具改为连接前默认 `.disable()`（fail-closed，非 UI 宿主 0 条通知），Antigravity 握手后开启并通过 `debouncedNotificationMethods` 将 `notifications/tools/list_changed` 折叠为至多 1 条
  - `workbuddy_bridge_status` 与通用状态载荷仅返回无密钥 `dashboard.baseUrl`；`open_workbuddy_console` 同时校验持久化 `brain` 与 MCP 客户端身份，杜绝自驱模式提取 `#k=` 密钥绕过隔离
  - 补充 `process.stdout` `EPIPE` 断管清理
- **控制台并发保存与焦点修复（`src/console-app.mjs` + `src/dashboard.mjs`）**：
  - `#checkinTime` 聚焦判定补齐 `document.hasFocus()` 并新增 `window` `blur` 监听，彻底修复点击 iframe 外或切窗口后编辑丢失与整页重绘永久冻结
  - `savePatch` 与 `saveCheckin` 双向 epoch 对称保护与统一 `saving` 状态；独立页与兜底页遇到 `401` 均自动清理失效密钥并中止无效重连
- **多版本严格隔离、环境变量与全异步化（`src/config.mjs` + `src/console-config.mjs` + `src/cdp-sender.mjs` + `src/fast-sender.mjs`）**：
  - `resolveDesktopWorkBuddyExe` 严格隔离国内版 `cn` 与海外版 `ai` 路径，绝不跨版本互兜误杀进程或击穿子会话单实例互斥
  - `loadConsoleConfig(env)` 融合环境变量默认值，修复干净机器配置 `WORKBUDDY_EDITION` / `WORKBUDDY_BACKEND` / `WORKBUDDY_CDP_PORT` 无效及 UI/后端状态割裂
  - `cdp-sender.mjs` 清空全部同步 `execFileSync`、按当前 `SessionId` 停止进程、`reconnectWorkBuddyCdp` 全程持 `ignition.lock` 且持锁后二次探活、补齐 Node 20 `WebSocket` 守卫；全仓库统一 `/^WorkBuddy\s*AI/i` 带空格进程名识别
- **签到、并发互斥与中文路径修复（`src/checkin-scheduler.mjs` + `scripts/daily-checkin.mjs` + `src/child-session-sender.mjs` + `src/dispatcher.mjs` + `scripts/open-console-window.ps1`）**：
  - 定时签到 `.vbs` 改用带 BOM 的 `UTF-16LE` 写入，注册表与计划任务查询统一设 UTF-8 输出并走 `-EncodedCommand`，彻底兼容中文用户名与中文目录
  - `daily-checkin.mjs` 补齐 `bgdesk up` 后 20s `ready` 轮询；`child-session-sender.mjs` 单飞串行化 `bgdesk up`；`dispatcher.mjs` 拦截并发同名 `reportFile` 互相踩踏并幂等释放异步计数
  - `open-console-window.ps1` 强制校验本地 loopback `#k=` 密钥并正确转义含空格 profile 路径

---

## [2.0.0] - 2026-12-31（Zero-Disruption Child Session Edition · 绝地反杀版）

> 背景：在真机实测证伪 UIA 无障碍树与 `PostMessageW` 后台盲发后，转向微软官方 Windows Child Sessions (`WTSEnableChildSessions`) + 开源 [BgDesk](https://github.com/enwong93-sketch/background-computer-use)（MIT），在 100% 合规不改官方安装包的前提下，从隐身性、响应延迟到安全隔离全面超越曾经的 v1.5.0 巅峰

### 新增与架构升级
- **零感子会话引擎（`src/child-session-sender.mjs`，默认后端 `desktop-childsession`）**：
  - 将 WorkBuddy `5.14.2+` 运行在独立的离屏 Windows 子会话中，主桌面实现 **0 焦点丢失、0 鼠标抢夺、0 剪贴板冲突、0 白闪、0 任务栏占位**
  - **全链路纯异步 + `7,829ms → 6ms` 零阻塞优化**：消灭所有热路径同步 `PowerShell` 阻塞（含 `child-session`、`fast-sender`、`checkin-scheduler`、`config` 注册表扫描），主桌面单实例冲突检测改用原生 `tasklist.exe`（约 **40ms**，失败闭环拦截绝不静默降级抢焦点）
  - **全仓库统一跨进程心跳锁**：`child` / `fast` / `cdp` / `daily-checkin` 四条链路统一复用带 5s 心跳、Token 归属校验、PID 存活检测与原子 `rename` 抢占的 `ignition.lock`；发信增加 `committed` 提交点防双扣费、>24KB 超长提示词自动 14K 分片粘贴绕过 Windows 命令行上限、`bgdesk up` 后自动轮询等待 `ready`
  - 经真机验证，子会话内的 WorkBuddy 可通过全局 Windows Named Pipe (`wb-browser-*`) 直接跨 Session 遥控主桌面已登录 Chrome 扩展
  - 通过子会话离线 OCR（显式优先加载 `zh-Hans-CN` 语言包，按最底行合理性校验）复活精确积分消耗统计（解析 `共消耗 ◇X 积分`）与当前模型识别
  - **Win11 家庭版自动兜底降级**：检测到本机未安装 BgDesk 或不支持 Child Sessions 时，自动降级至 `desktop-fast` 隐形快传保底可用（坦诚提示体验不如专业版子会话彻底无感）
- **控制台「超低延迟离屏监工」玻璃视窗（`src/console-app.mjs` + `scripts/build-console.mjs`）**：
  - **BgDesk 原生 WebSocket 脏帧推送流**：摒弃每帧截图缩放，后端直接用 Node 24 原生 `WebSocket` 订阅 BgDesk `/ws` 二进制脏帧 JPEG 流（令牌与 Cookie 严格不出后端内存），静止画面 **0 帧传输 / 0% CPU**，闲置 20 秒自动休眠
  - **交互延迟 `~1,350ms → ~330ms`**：引入跨重启单调递增 `sinceRev` 版本号零拷贝跳过（`0ms` / 140 字节）+ 点击回执捎带最新帧（Round-Trip Collapse）+ 280ms 活跃 / 800ms 空闲自适应刷新
  - `<canvas>` + `createImageBitmap` + `bitmap.close()` 零内存膨胀绘制（解码后二次校验 `rev` 防乱序覆盖）、`keepStage` 重绘保活零黑闪、点击水波反馈、滚轮点击激活透传、外置细工具条不挡 WorkBuddy 输入框
- **纵深安全加固（`src/index.mjs` + `src/dashboard.mjs`）**：
  - **宿主能力级工具隔离**：握手阶段探测 `io.modelcontextprotocol/ui` / `com.google.antigravity/ui` 能力，对 Claude Code / Codex / Cursor / WorkBuddy 自驱等非 MCP App 宿主自动禁用全部 9 个 `console_*` 内部工具，堵死自驱模型绕过防套娃护栏或越权控屏路径
  - **本地看板强鉴权与抗崩兜底**：`127.0.0.1` 严格校验本端口 `Host` / `Origin` / `Sec-Fetch-Site`，每进程生成 128-bit 随机 `X-WB-Key`（仅经 URL `#k=...` 片段透传前端，API 绝不回显）；修复 `GET // HTTP/1.1` 畸形 URL 触发 `unhandledRejection` 打崩 MCP 进程漏洞，补充 `stdin` EOF 自动退出清理防孤儿进程
- **每日 100 积分升级「子会话像素圆点扫描 + 领取后二次核验」（`scripts/daily-checkin.mjs` + `src/checkin-scheduler.mjs`）**：
  - 共享 `ignition.lock` 防与派单撞车；像素级自动识别左下角轮播圆点行（DPI 无关）、重锚定防轮播换页误点、领取后二次 OCR 核验才记录成功，并配置每 30 分钟重试持续 3 小时；主桌面兜底增加 `WindowFromPoint` 顶层校验防误点编辑器

### 修复
- 修复控制台每日签到时间框（`<input type="time">`）敲完第一位数字即触发全量重绘丢焦点的问题，改为防抖 + 失焦/回车提交并在聚焦期间冻结 DOM 重建
- 修复切换至其他模式再切回「零感子会话」时因热路径阻塞和状态竞态导致偶发加载失败跳回保底卡片的问题
- 修复 WS 握手阶段代际抬高导致 Promise 挂死、重启 MCP 后版本号归零导致前端永久卡「断连」、以及快速连点画布触发误拒的问题
- 修复 `src/dispatcher.mjs` 在非 CDP 桌面引擎下返回字段仍硬编码 `backend: "desktop-cdp"` 的问题
- 修复 Windows PowerShell 5.1 传 `-Command` 中文正则乱码（统一改用 UTF-16LE `-EncodedCommand` + UTF-8 输出）及冷启动输入框聚焦时机

---

## [1.6.0] - 2026-12-31（Phoenix Edition · 抗更新三引擎妥协版）

> 背景：就在 v1.5.0 准备推上 GitHub 的前几分钟，腾讯推送了 `WorkBuddy 5.14.2`，在 `app.asar` 里加入 `stripBlockedDebugLaunchArgs()` 并锁死 Electron Fuse，直接剥离所有 `--remote-debugging-port` 参数，把 v1.5.0 的零闪烁 CDP 链路一刀端了

### 新增
- **`desktop-fast` 隐形快传引擎（`src/fast-sender.mjs`）**：作为 WorkBuddy 国内版 `5.14.2+` 的默认后端，100% 合规、不改官方安装包
  - `GetLastInputInfo()` 打字避让：检测到用户最近 550ms 内有键鼠操作时自动等待最多 3 秒，不打断输入
  - 剪贴板无损备份与还原（UTF-8 临时文件 + STA 读写），不覆盖用户原本复制的内容
  - 瞬态 `WS_EX_LAYERED (alpha=0)` 隐形切换窗口（约 0.3s）→ `Ctrl+N` → `Ctrl+V` → `Enter` → 立刻 `ForceForeground` 还原前景窗口焦点
  - 发信 4.5 秒后走纯后台零焦点 `PrintWindow` + Windows 原生离线 `Windows.Media.Ocr` 扫描限流横幅，撞频控才补点一次确认
- **三引擎自由切换**：控制台「苦力」支持在 `WorkBuddy 国内版 · 隐形快传`、`WorkBuddy AI · CDP`、`CodeBuddy CLI` 之间一键切换
- **每日签到离线 OCR 兜底（`scripts/daily-checkin.mjs`）**：CDP 不可用时自动回退到后台 `PrintWindow` + `Windows.Media.Ocr` 识别左下角签到入口

### 坦诚说明（相比 v1.5.0 的退步）
- 国内版 `5.14.2+` 失去 CDP 后，无法实时读取 DOM 生成进度和精确消耗积分，发信瞬间也无法做到 v1.5.0 那种绝对 0 窗口焦点切换

---

## [1.5.0] - 2026-12-30（曾经的完全体巅峰 · 绝唱）

### 新增
- **双端玻璃态控制台（`src/console-app.mjs` + `scripts/build-console.mjs`）**：同时作为 Antigravity 原生侧边栏（SEP-1865 MCP App）和本地独立网页运行，透明底座透出宿主壁纸
- **6 大「大脑」通用接入**：支持 Antigravity、DeepSeek Harness (DSH)、Claude Code、Codex CLI、Cursor、WorkBuddy 自驱，自动生成对应接入配置片段；选中 `WorkBuddy 自驱` 时自动锁定防套娃护栏（子任务禁派单 + 并发 ≤ 4）
- **任务日志抽屉 & 方块卡片**：整块收起为可折叠抽屉（`grid-template-rows: 0fr → 1fr` 真实高度过渡），展开后以自适应列数方块卡片展示状态（进行中 / 已完成 / 失败）、来源项目、任务指向、模型与消耗积分，支持翻页与详情展开
- **渲染与微交互精修**：数据签名比对跳过无变化轮询重绘、`<details>` 展开态持久化、420px 窄侧栏双列适配、状态灯相位锁定、卡片光标聚光灯、胶囊乐观切换与失败回滚
- **系统级「每日 100 积分自动领取」（`src/checkin-scheduler.mjs` + `scripts/daily-checkin.mjs`）**：控制台内可直接开关、改时间、点「立即领取」，底层直接托管 Windows 任务计划程序 + 隐形 VBS 启动器，关掉 IDE 照常执行；CDP 模式下自动穿透 Shadow DOM 翻遍左下角轮播点，跳过广告卡精准领走 `Buddy加油站` 100 积分
- **一键重连 CDP**：顶栏在 CDP 离线时按需出现「连接 CDP」按钮，一键自愈拉起调试实例

---

## [1.4.0] - 2026-12-30（错峰点火真并发）

### 新增
- **跨进程原子锁 `ignition.lock`**：把多任务并发时最容易冲突的“新建会话 → 注入提示词 → 确认开跑”串行化在几秒内完成，点火确认后立刻释放锁，后续全部丢后台真并发（支持 1~6 并发配置）
- **本地 Chrome 多标签页并发验证**：确认同一个已登录 Chrome 浏览器内多任务分标签页抓资料互不串台
- **免费底线 + 限流自动续跑**：默认使用免费 `Hy4.1 flash`，撞 429 频控横幅时自动点击「消耗积分使用该模型」继续执行，不中断长任务

### 改进
- 历史记录自动提取真实来源项目名与简明任务概述，状态统一收敛为 进行中 / 已完成 / 失败

---

## [1.3.0] - 2026-12-29（Electron CDP 后台静默直连）

### 新增
- **纯本地 CDP 静默驱动（`src/cdp-sender.mjs`）**：彻底告别抢焦点的模拟键鼠和会互踢的 CLI，直连 `127.0.0.1:9222`，通过 `Input.insertText` 注入提示词并触发 DOM 点击发送，WorkBuddy 最小化在后台也能安静干活
- **自动探测与自愈启动**：零硬编码个人路径，自动扫描安装目录最高版本；9222 端口未开时自动带调试参数拉起客户端，并顺手处理启动阻塞弹窗
- **快捷方式生成脚本（`scripts/create-cdp-shortcut.ps1`）**：一键在桌面/开始菜单生成带 `--remote-debugging-port=9222` 的启动入口

---

## [1.2.0] - 2026-12-29（零依赖本地 Web 监控看板）

### 新增
- **本地 HTTP + SSE 实时看板（`src/dashboard.mjs`）**：纯 Node 原生模块实现，零新增第三方依赖；仅绑定 `127.0.0.1:18765`，端口被占自动顺延 `18766~18775`，支持 `WB_DASHBOARD_PORT=0` 关闭
- **隐私隔离持久化**：派单历史统一落盘至 `~/.workbuddy-dispatcher/history.jsonl`，严禁写入 Git 仓库目录

---

## [1.1.0] - 2026-12-29（独立版 CLI 适配与分流铁律）

### 变更
- 从早期内置无头入口切换到官方全局 `codebuddy` CLI（默认 `free: hy4.1-flash` / `flagship: kimi-k3-1`），跑通首个端到端只读总结闭环
- 确立三条「任务路由铁律」与回复末尾 `[分工回执]` 透明标注（后因实测发现桌面版 WorkBuddy 与 CLI 同账号在服务端互踢登录态，于 v1.3.0 转向常驻桌面端）

---

## [1.0.0] - 2026-12-28（初版原型）

### 新增
- 本地 stdio MCP 服务器骨架（`dispatch_workbuddy` / `workbuddy_bridge_status`）
- 只读报告落盘验收状态机（`report.md` 校验）、最多 2 次返工自动熔断、180s 超时进程树回收与路径穿越/符号链接逃逸拦截
