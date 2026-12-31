# workbuddy-dispatcher (v2.0.1 · 跨代反杀版！)

把全仓扫描、多文档归纳、本地已登录 Chrome 调研这些重体力活外包给本地 WorkBuddy / CodeBuddy，替主 AI 省额度的本地 MCP 调度插件 + 双端玻璃态控制台

支持 Antigravity / DeepSeek Harness (DSH) / Claude Code / Codex CLI / Cursor / WorkBuddy 自驱，纯本地跑，不搞反代，不碰官方安装包和账号凭证

---

## 爽翻了！从被 `5.14.2` 背刺到直接跨代直升 `v2.0.0`：物理级绝地反杀！

本来这项目是打算以 v1.5.0 收官发布的——纯本地 Electron CDP 零闪烁后台干活、错峰点火真并发、每日 21:30 穿透 Shadow DOM 精准领 100 积分、双端玻璃态控制台，一切都打磨到艺术品级别

**结果就在准备推 GitHub 的前一秒，腾讯精准空投了 `WorkBuddy 5.14.2`！**
官方在 `app.asar` 里硬加 `stripBlockedDebugLaunchArgs()` + 锁死 Electron Fuse，一刀把 `--remote-debugging-port` 和 `--inspect` 端了个干净，网页端把 `CODEBUDDY_API_KEY` 锁进付费标准版，桌面端和 CLI 同账号还互相踢下线

我们不碰破解、不改官方二进制，先被迫退守做了 **v1.6.0 隐形快传妥协版**——能跑通，但发信瞬间还是得切 0.3 秒透明焦点，心里憋着一口恶气

### 然后，直接跨代直升 `v2.0.0` 绝地反杀！
实测排除了 UIA 无障碍树和 `PostMessageW` 盲发之后，直接祭出微软官方文档公开的操作系统级大杀器：**Windows Child Sessions (`WTSEnableChildSessions`)** + 开源项目 [BgDesk](https://github.com/enwong93-sketch/background-computer-use)（MIT），把 WorkBuddy `5.14.2` 整只塞进一块完全不可见的离屏并行桌面会话里！

**为什么敢直接从 `v1.6.0` 跨代暴跳 `v2.0.0`？因为这回不止复活了 v1.5.0，而是从底盘到流畅度全面碾压当年的 v1.5.0！**

- **比 v1.5.0 更彻底的物理级隐身**：主桌面 **0 焦点丢失、0 鼠标抢夺、0 剪贴板污染、0 白闪**，连**主桌面任务栏都不占格子**，写代码打游戏聊微信完全感觉不到它在背后狂干活！
- **隔空遥控你眼前的已登录 Chrome（真机已验！）**：离屏子会话里的 WorkBuddy 直接通过全局 Windows Named Pipe (`wb-browser-*`) 连上你主桌面的 Chrome 扩展，就在你眼皮底下新开标签页逛论坛/抓资料！真碰到要扫码登录的网页，页面就在眼前主桌面，顺手扫完就行，连会话都不用切！
- **终身免疫官方热更新**：子会话走 Windows 内核级真键鼠输入，不依赖任何调试端口！以后腾讯就算升到 6.0、9.0，把 Electron 启动参数全焊死也彻底拿我们没辙！
- **侧边栏内置「超低延迟离屏监工」玻璃视窗**：
  - 放弃笨重的每帧截图缩放，后端直接用 Node 原生 `WebSocket` 接管 BgDesk `/ws` 脏帧推送流——画面不动时 **0 帧传输、0% CPU、闲置 20 秒自动休眠**
  - **点击延迟从 ~1,350ms 压到 ~330ms**：`sinceRev` 单调版本号跳过静止帧（`0ms` / 140 字节）+ 点击回执直接捎带最新一帧（省掉整整一轮 RPC），活跃期 `280ms` / 静止期 `800ms` 双档自适应
  - `<canvas>` + `createImageBitmap` 零内存泄漏绘制、重绘保活零黑闪、点击带紫色涟漪反馈、滚轮点击激活透传、外置细工具条不挡 WorkBuddy 输入框，点右上角还能随时弹 31fps 独立接管小窗！
- **全链路纯异步 + `7,829ms → 6ms` 瞬时响应**：热路径上的同步 PowerShell 阻塞全部清零，状态刷新稳在 **6ms**，主桌面冲突检测换原生 `tasklist.exe`（约 **40ms**），切模式或拨定时签到开关时监工画面完全不卡不断流；超长提示词（>24KB）自动分片粘贴不撞 Windows 命令行上限，四套引擎共用同一套带 5 秒心跳 + Token 校验 + 原子抢占的 `ignition.lock`，发车后绝不误降级双扣费！
- **精确积分 + 每日 100 积分像素级自动领取全面复活**：离屏子会话离线 OCR 精准读出 `共消耗 ◇X 积分` 写回日志卡片；每日定时签到在离屏桌面里自动像素扫描左下角轮播圆点行（无视 DPI 缩放）、撞广告卡自动翻页、领完二次 OCR 实锤才记成功，失败每 30 分钟自动补跑持续 3 小时，主桌面一像素都不闪！

---

## 四引擎架构（Win11 专业版 / 家庭版说明）

| 引擎 | 适用环境 | 真实体验（不吹牛） |
|---|---|---|
| **`desktop-childsession`（v2.0 默认）** | Windows 10/11 专业版 / 企业版 + BgDesk | **物理级 0 焦点 / 0 鼠标 / 0 剪贴板**，跨会话直连主桌面 Chrome，侧边栏内置 ~330ms 离屏监工，体验天花板！ |
| **`desktop-fast`（家庭版兜底降级）** | Windows 11 家庭版 / 未装 BgDesk | 透明切窗快传 + 剪贴板无损还原 + `PrintWindow` 离线 OCR；能跑通但发信瞬间仍会切约 0.3s 焦点，体验确实不如专业版子会话彻底无感 |
| **`desktop-cdp`** | WorkBuddy AI 海外版 / 未封 CDP 旧版 | 完整保留 v1.5.0 原生 CDP 引擎 |
| **`cli`** | CodeBuddy CLI | 纯无头命令行并发，注意与国内桌面端同账号互踢 |

```mermaid
flowchart LR
    B["🧠 任意 MCP 大脑\nAntigravity / DSH / Claude Code / Codex / Cursor / WorkBuddy"]
    M["workbuddy-dispatcher v2.0.0\n全异步 stdio MCP + 玻璃态控制台 + WS 脏帧监工 + 心跳锁"]
    W0["🌌 WorkBuddy · 零感子会话\n(Win11 Pro + BgDesk · 0 焦点)"]
    W1["⚡ WorkBuddy · 隐形快传\n(家庭版兜底降级 · 离线 OCR)"]
    W2["🔌 WorkBuddy AI (CDP) / CodeBuddy CLI"]
    C["🌐 主桌面已登录 Chrome\n(全局命名管道跨会话直连)"]

    B -->|stdio MCP| M
    M --> W0
    M -.->|家庭版兜底| W1
    M --> W2
    W0 <-->|wb-browser-*| C
    W0 & W1 & W2 -->|落盘 report.md| M
```

---

## 安装与使用

### 1. 克隆并构建控制台
> 要求 Node.js 20+，推荐 **Node.js 22.4+ / 24+** 以启用原生 WebSocket 超低延迟监工（旧版自动回退到截图流）

```bash
git clone https://github.com/ZwZ-1206/workbuddy-dispatcher.git
cd workbuddy-dispatcher
npm install
npm run build:ui
```

### 2. 开启 Win11 专业版零感子会话（强烈推荐！）
> Win11 家庭版跳过此步，插件会自动降级到「隐形快传」保底运行

1. 安装开源项目 [BgDesk](https://github.com/enwong93-sketch/background-computer-use)（v2.0.0+，自带运行时免装 .NET SDK）：
   ```powershell
   irm https://raw.githubusercontent.com/enwong93-sketch/background-computer-use/main/install.ps1 | iex
   ```
2. 首次开启系统子会话权限（只需以**管理员**跑这一次，以后永久不需要管理员）：
   ```powershell
   bgdesk enable
   ```
3. 用**普通（非管理员）PowerShell** 启动一次子会话，在系统原生密码框输一次 Windows 密码（存入本机凭据管理器后永久静默）：
   ```powershell
   bgdesk up
   ```
   > 微软账号用户若首次握手报 `0x80004005`，去「Windows 设置 → 账户 → 登录选项」关掉「仅允许对此设备上的 Microsoft 账户使用 Windows Hello 登录」，锁屏用密码解锁一次即可

### 3. 接入 MCP

**Antigravity（推荐直接走第 4 步 `npm run install:plugin`，一步配好 MCP + 侧边栏控制台 + 路由 Skill，无需再手动改全局 `mcp_config.json`，避免重复启动双进程）**

**DeepSeek Harness / 手动配置 Antigravity (`mcp_config.json`)**
```json
{
  "mcpServers": {
    "workbuddy-dispatcher": {
      "command": "node",
      "args": ["/absolute/path/to/workbuddy-dispatcher/src/index.mjs"]
    }
  }
}
```

**Cursor (`~/.cursor/mcp.json` 或项目级 `.cursor/mcp.json`)**
```json
{
  "mcpServers": {
    "workbuddy-dispatcher": {
      "command": "node",
      "args": ["/absolute/path/to/workbuddy-dispatcher/src/index.mjs"]
    }
  }
}
```

**Claude Code**
```bash
claude mcp add workbuddy-dispatcher -- node "/absolute/path/to/workbuddy-dispatcher/src/index.mjs"
```

**Codex CLI (`config.toml`)**
```toml
[mcp_servers.workbuddy-dispatcher]
command = "node"
args = ["/absolute/path/to/workbuddy-dispatcher/src/index.mjs"]
```

### 4. 装上配套分流 Skill（强烈推荐，让主 AI 学会自己省额度！）
只接 MCP 时主模型能看见工具，但不知道什么时候该派单、什么时候小活别派、以及 Chrome 后台调研的 4 条静默红线，把仓库自带的通用 `skills/delegate-workbuddy/SKILL.md` 装上才算真正开箱即用：

- **Antigravity 一键整包插件**（MCP + 侧边栏控制台 + 路由 Skill 一步到位）：
  ```bash
  npm run install:plugin
  ```
- **通用多宿主自动装 Skill**（仅安装路由 Skill，不写 MCP 配置，自动识别本机已装的 Antigravity / Claude Code / Codex / Cursor）：
  ```bash
  npm run install:skill
  ```
- **按客户端单独装 Skill**：
  - Claude Code：`node scripts/install-plugin.mjs --target claude`（写到 `~/.claude/skills/delegate-workbuddy/`）
  - Codex CLI：`node scripts/install-plugin.mjs --target codex`（写到 `~/.codex/skills/delegate-workbuddy/`）
  - Cursor：`node scripts/install-plugin.mjs --target cursor`（写到 `~/.cursor/skills/delegate-workbuddy/`）
  - 其他宿主（DeepSeek Harness 等）：直接把 `skills/delegate-workbuddy/SKILL.md` 放进自己的 skills 目录即可

### 5. 打开控制台
- Antigravity：点侧边栏的 **「WorkBuddy 控制台」**，下方直接就是实时 **「离屏监工」** 视窗！
- 其他客户端：调用 `open_workbuddy_console` 获取带一次性密钥 `#k=...` 的本地独立控制台链接（监听 `127.0.0.1:18765`，端口被占自动顺延），也可运行 `.\scripts\open-console-window.ps1 -Url "http://127.0.0.1:18765/#k=..."` 开独立窗口

---

## 环境变量（可选）

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WORKBUDDY_BACKEND` | `child`（优先读控制台设置） | `child` / `fast` / `cdp` / `cli` |
| `WORKBUDDY_EDITION` | `cn` | `cn`（国内版）/ `ai`（海外版） |
| `WORKBUDDY_EXE_PATH` | 自动探测 | 手动指定 WorkBuddy 路径 |
| `WORKBUDDY_BGDESK_PATH` | 自动探测 | 手动指定 `bgdesk.exe` 路径 |
| `WORKBUDDY_CDP_PORT` | `9222` | CDP 端口 |
| `WORKBUDDY_MAX_CONCURRENT` | `4` | 最大并发（`1~6`） |
| `WORKBUDDY_MODEL_FREE` | `hy4.1-flash` | 免费底线模型 |
| `WORKBUDDY_MODEL_FLAGSHIP` | `kimi-k3-1` | 旗舰模型 |
| `WORKBUDDY_TIMEOUT_MS` | `180000` | 同步超时（ms） |
| `WORKBUDDY_MAX_REWORK` | `2` | 最大返工次数 |
| `WB_DASHBOARD_PORT` | `18765`（`0` 关闭） | 本地看板端口（仅 `127.0.0.1`） |

---

## 安全与稳定性边界

- **宿主能力级工具隔离**：MCP 握手阶段自动探测客户端 UI 能力，对 Claude Code / Codex / Cursor / WorkBuddy 自驱等非 MCP App 宿主自动禁用全部 9 个控制台内部工具，防止自驱模型绕过防套娃护栏或直接操控子会话键鼠
- **本地看板强鉴权**：仅绑 `127.0.0.1`，严格校验本端口 `Host` / `Origin` / `Sec-Fetch-Site` 防 DNS rebinding 与本地跨端口 CSRF；每进程生成 128-bit 随机 `X-WB-Key`，仅通过 URL 片段 `#k=...` 传递给控制台前端，任何状态接口不回显密钥与 BgDesk Token
- **合规红线**：不修改 WorkBuddy 安装目录内的任何文件，不读取或解密登录凭证，不做反代
- **零污染隔离**：路径穿越与符号链接逃逸全部拦截，只允许写入 `cwd` 内的目标报告文件；配置、日志与签到状态统一持久化在 `~/.workbuddy-dispatcher/`

---

## 致谢 / Credits

- 郑重感谢开源项目 [**enwong93-sketch/background-computer-use (BgDesk)**](https://github.com/enwong93-sketch/background-computer-use)（MIT License）——正是它基于微软官方 Windows Child Sessions (`WTSEnableChildSessions`) 的离屏桌面架构，让本项目从 `v1.6.0` 一举跨代直升 `v2.0.0`，实现物理级零感知与终身抗更新！
- 感谢 [@modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps) 提供标准化的 SEP-1865 MCP App 交互底座

## License

[MIT](./LICENSE) · 完整演进史见 [CHANGELOG.md](./CHANGELOG.md)
