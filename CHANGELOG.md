# Changelog

记录 `workbuddy-dispatcher` 从最初原型一路打磨到 v1.5.0 完全体、再被 `WorkBuddy 5.14.2` 精准背刺后被迫重构出 v1.6.0 的完整演进史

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
