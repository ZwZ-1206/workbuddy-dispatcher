# workbuddy-dispatcher

让 Antigravity / DeepSeek Harness / Claude Code / Cursor / Codex 把扫仓库、啃长日志、上网查资料这类重活丢给本地 WorkBuddy 跑，跑完落盘 `report.md` 交回主模型

Windows only · 需要 WorkBuddy 桌面端 · Node 20+ · MIT

[![workbuddy-dispatcher MCP server](https://glama.ai/mcp/servers/ZwZ-1206/workbuddy-dispatcher/badges/score.svg)](https://glama.ai/mcp/servers/ZwZ-1206/workbuddy-dispatcher)

> 🎆 **2027 新年快乐！** 祝各位新的一年少烧 Token、不出 Bug、多拿结果！

<p align="center">
  <img src="./assets/demo-v2.1.gif" alt="workbuddy-dispatcher v2.1.0 实机演示：0 焦点派单、记事本打字零干扰、0 积分落盘与 DSH 原生玻璃态侧边栏" width="100%" />
  <br />
  <a href="https://www.bilibili.com/video/BV1EK2ezFE5R/">▶ 43 秒高清实机演示（B 站）</a>
</p>

v2 起 WorkBuddy 跑在 Windows Child Session（一个看不见的独立桌面会话）里，派单时主桌面的焦点、鼠标和剪贴板都不受影响；纯本地运行，不搞反代，不碰官方安装包和账号凭证

---

## v2 改了什么

- **绕开 5.14.2 封锁，不依赖调试端口**：WorkBuddy `5.14.2` 在 `app.asar` 里剥掉了 `--remote-debugging-port` / `--inspect` 并锁死 Electron Fuse，原 CDP 方案失效；v2 改用微软官方 Windows Child Sessions（`WTSEnableChildSessions`）+ [BgDesk](https://github.com/enwong93-sketch/background-computer-use)（MIT），在离屏子会话里发真实键鼠输入，不受官方启动参数收紧的影响
- **主桌面零干扰**：0 焦点丢失、0 鼠标抢夺、0 剪贴板污染、不占任务栏
- **跨会话直连主桌面 Chrome**：子会话里的 WorkBuddy 通过全局 Windows Named Pipe（`wb-browser-*`）直连主桌面 Chrome，即使碰到要登录的网页也可以直接在主桌面进行
- **侧边栏实时离屏监工（`~1,350ms → ~330ms`）**：后端用 Node 原生 `WebSocket` 订阅 BgDesk `/ws` 脏帧推送，画面不动时 0 帧传输、闲置 20 秒自动休眠；`sinceRev` 单调版本号跳过静止帧 + 点击回执直接捎带最新一帧 + `<canvas>` / `createImageBitmap` 绘制，右上角可随时弹出独立小窗接管
- **全链路纯异步（`7,829ms → 6ms`）**：热路径去掉同步 PowerShell 阻塞，状态刷新稳在 **6ms**，主桌面冲突检测改用 `tasklist.exe`（约 **40ms**）；超长提示词（>24KB）自动分片粘贴，四套引擎共用带 5 秒心跳与原子抢占的 `ignition.lock` 防重复发单

<details>
<summary>幕后故事：从 5.14.2 封锁到 Child Sessions 的踩坑历程</summary>

- **v1.5.0（CDP 阶段）**：原本靠 `--remote-debugging-port` 直连 WorkBuddy 的 Electron 调试端口，后台发消息、读结果都很顺手，眼看打磨完就要发版了
- **5.14.2 突发封锁**：就在准备推 GitHub 前，WorkBuddy 推了 `5.14.2`，在 `app.asar` 里加上 `stripBlockedDebugLaunchArgs()` 并锁死 Electron Fuse，把 `--remote-debugging-port` 和 `--inspect` 全部剥掉；不改官方文件、不碰登录凭证是底线，这条路彻底断了
- **v1.6.0（妥协过渡）**：先后排除了 UIA 无障碍树（不激活窗口写不进富文本输入框）和 `PostMessageW`（Chromium 合成器在后台吞掉键盘消息），只能退回去做透明切窗快传——能跑通，但发信那 0.3 秒还是会抢一次前台焦点
- **v2.0.0（翻盘）**：翻到微软官方的 `WTSEnableChildSessions` 和开源项目 BgDesk，干脆把 WorkBuddy 放进一个看不见的独立子会话里发真实键鼠输入，不靠调试端口也彻底不碰主桌面焦点，还顺手白捡了 `wb-browser-*` 跨会话直连主桌面 Chrome 的能力

</details>

<details>
<summary>附加工具：离屏积分统计与每日签到（折叠查看）</summary>

- **积分统计**：任务完成后在离屏子会话内离线 OCR 读取 `共消耗 ◇X 积分`，回写到控制台日志卡片
- **每日定时签到**：在离屏桌面内自动定位左下角轮播入口并领取每日积分，全屏游戏态自动避让不唤醒 BgDesk，失败每 30 分钟补跑持续 3 小时；这部分依赖界面像素与 OCR，如官方大改 UI 需同步适配，是否开启请在控制台自行决定

</details>

---

## 兼容矩阵（诚实分级，实测即实测）

| 层级                          | 宿主客户端                                            | 接入形态                                                                                                             | 真机实测状态                        |
| ----------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **Tier 1 · 原生侧边栏控制台** | **Antigravity**                                       | SEP-1865 MCP App 侧边栏 + 路由 Skill（`npm run install:plugin`）                                                     | ✅ 全链路派单 + 离屏监工实测通过     |
| **Tier 1 · 原生侧边栏控制台** | **DeepSeek Harness (DSH)**                            | 原生 Cordis 插件（右侧栏 Tab + 顶栏 `WorkBuddy` 按钮 + 设置页 + 3 个原生工具 + 深浅色自适应，`npm run install:dsh`） | ✅ 全链路派单 + 离屏监工实测通过     |
| **Tier 1 · 内置右栏控制台**   | **Cursor (Grok Build)**                               | 标准 MCP + 自动路由 Skill + 右栏内置浏览器直开 `#k=` 控制台                                                          | ✅ 工具 + Skill + 右栏控制台实测通过 |
| **Tier 2 · 命令行 & 自驱**    | **Codex CLI**                                         | 标准 MCP + 路由 Skill（`codex mcp add` + `install:skill`）                                                           | ✅ `codex exec` 真机调用实测通过     |
| **Tier 2 · 命令行 & 自驱**    | **WorkBuddy 自驱**                                    | 主会话自派免费分身新开标签页，自动防套娃 + 隐藏 `#k=` 密钥 + 禁用 9 个控屏工具                                       | ✅ 10.5 秒闭环零递归实测通过         |
| **Tier 3 · 通用 stdio MCP**   | **Claude Code / Qoder / ZCode / Trae / Windsurf 等**  | 标准 stdio MCP（同一份 3 行 JSON 通吃），配 `npm run console` 独立桌面窗                                             | 协议层原生兼容（欢迎 PR 补充实测）  |

---

## 四引擎架构（Win11 专业版 / 家庭版说明）

| 引擎                                    | 适用环境                               | 真实体验（不吹牛）                                                                                                           |
| --------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **`desktop-childsession`（v2.0 默认）** | Windows 10/11 专业版 / 企业版 + BgDesk | **会话级 0 焦点 / 0 鼠标 / 0 剪贴板**，跨会话直连主桌面 Chrome，侧边栏内置 ~330ms 离屏监工                                   |
| **`desktop-fast`（家庭版兜底降级）**    | Windows 11 家庭版 / 未装 BgDesk        | 透明切窗快传 + 剪贴板无损还原 + `PrintWindow` 离线 OCR；能跑通但发信瞬间仍会切约 0.3s 焦点，体验确实不如专业版子会话彻底无感 |
| **`desktop-cdp`**                       | WorkBuddy AI 海外版 / 未封 CDP 旧版    | 完整保留 v1.5.0 原生 CDP 引擎                                                                                                |
| **`cli`**                               | CodeBuddy CLI                          | 纯无头命令行并发，注意与国内桌面端同账号互踢                                                                                 |

```mermaid
flowchart LR
    B["🧠 任意 MCP 大脑\nAntigravity / DSH / Claude Code / Codex / Cursor / WorkBuddy"]
    M["workbuddy-dispatcher v2.1.0\n全异步 stdio MCP + 原生 DSH 插件 + 玻璃态控制台 + WS 脏帧监工"]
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
npm run doctor   # 一键体检 Node / Win11 专业版或家庭版 / BgDesk / WorkBuddy 与宿主接入状态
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
3. 用**普通（非管理员！！！）PowerShell** 启动一次子会话，在系统原生密码框输一次 Windows 密码（存入本机凭据管理器后永久静默）：

   ```powershell
   bgdesk up
   ```

   > 微软账号用户若首次握手报 `0x80004005`，去「Windows 设置 → 账户 → 登录选项」关掉「仅允许对此设备上的 Microsoft 账户使用 Windows Hello 登录」，锁屏用密码解锁一次即可

### 3. 接入宿主

**Antigravity（推荐直接走第 4 步 `npm run install:plugin`，一步配好 MCP + 侧边栏控制台 + 路由 Skill，无需再手动改全局 `mcp_config.json`，避免重复启动双进程）**

**DeepSeek Harness (DSH) 原生插件（强烈推荐，一步搞定右侧栏 + 顶栏按钮 + 3 个原生工具，无需手写 MCP）**

```bash
npm run install:dsh
```

> 装完重启 DSH，右上角会出现 **`WorkBuddy`** 快捷按钮，右侧栏多出 **`WorkBuddy 控制台`** 原生标签页（自动跟随 DSH 深/浅色模式），同时直接注册 `dispatch_workbuddy`、`workbuddy_bridge_status`、`open_workbuddy_console` 三个原生工具；卸载执行 `node scripts/install-dsh-plugin.mjs --uninstall`

**Cursor / 手动配置通用 stdio MCP（`~/.cursor/mcp.json` / `mcp_config.json`）**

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

**Codex CLI**

```bash
codex mcp add workbuddy-dispatcher -- node "/absolute/path/to/workbuddy-dispatcher/src/index.mjs"
```

**WorkBuddy 自驱（`~/.workbuddy/mcp.json`）**

```json
{
  "mcpServers": {
    "workbuddy-dispatcher": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/workbuddy-dispatcher/src/index.mjs"]
    }
  }
}
```

> 写完后在 WorkBuddy 左侧栏 **`专家·技能·连接器`** 里点一次信任/启用即可；自驱模式下自动锁死防套娃护栏、禁用 9 个控屏工具并隐藏 `#k=` 密钥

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

- **Antigravity**：点侧边栏的 **「WorkBuddy 控制台」**，下方直接就是实时 **「离屏监工」** 视窗！
- **DeepSeek Harness (DSH)**：点右上角 **`WorkBuddy`** 按钮，或直接切右侧栏 **「WorkBuddy 控制台」** 标签页（自动跟随深/浅色模式）
- **Cursor (Grok Build)**：对话里调一次 `open_workbuddy_console`，把返回的带 `#k=` 链接贴进右侧内置浏览器标签页即可
- **纯 WorkBuddy 自驱 / Codex CLI / Claude Code 用户（一键独立桌面窗）**：

  ```bash
  npm run console
  ```

  直接以本机 Edge 无边框 App 窗口弹出完整控制台 + 离屏监工（0 MB 额外安装包，且不把 `#k=` 密钥暴露给大模型）

---

## 环境变量（可选）

| 变量                       | 默认值                      | 用途                             |
| -------------------------- | --------------------------- | -------------------------------- |
| `WORKBUDDY_BACKEND`        | `child`（优先读控制台设置） | `child` / `fast` / `cdp` / `cli` |
| `WORKBUDDY_EDITION`        | `cn`                        | `cn`（国内版）/ `ai`（海外版）   |
| `WORKBUDDY_EXE_PATH`       | 自动探测                    | 手动指定 WorkBuddy 路径          |
| `WORKBUDDY_BGDESK_PATH`    | 自动探测                    | 手动指定 `bgdesk.exe` 路径       |
| `WORKBUDDY_CDP_PORT`       | `9222`                      | CDP 端口                         |
| `WORKBUDDY_MAX_CONCURRENT` | `4`                         | 最大并发（`1~6`）                |
| `WORKBUDDY_MODEL_FREE`     | `hy4.1-flash`               | 免费底线模型                     |
| `WORKBUDDY_MODEL_FLAGSHIP` | `kimi-k3-1`                 | 旗舰模型                         |
| `WORKBUDDY_TIMEOUT_MS`     | `180000`                    | 同步超时（ms）                   |
| `WORKBUDDY_MAX_REWORK`     | `2`                         | 最大返工次数                     |
| `WB_DASHBOARD_PORT`        | `18765`（`0` 关闭）         | 本地看板端口（仅 `127.0.0.1`）   |

---

## 安全与稳定性边界

- **宿主能力级工具隔离**：MCP 握手阶段自动探测客户端 UI 能力，对 Claude Code / Codex / Cursor / WorkBuddy 自驱等非 MCP App 宿主自动禁用全部 9 个控制台内部工具，防止自驱模型绕过防套娃护栏或直接操控子会话键鼠
- **本地看板强鉴权**：仅绑 `127.0.0.1`，严格校验本端口 `Host` / `Origin` / `Sec-Fetch-Site` 防 DNS rebinding 与本地跨端口 CSRF；每进程生成 128-bit 随机 `X-WB-Key`，仅通过 URL 片段 `#k=...` 传递给控制台前端，任何状态接口不回显密钥与 BgDesk Token
- **合规红线**：不修改 WorkBuddy 安装目录内的任何文件，不读取或解密登录凭证，不做反代
- **零污染隔离**：路径穿越与符号链接逃逸全部拦截，只允许写入 `cwd` 内的目标报告文件；配置、日志与签到状态统一持久化在 `~/.workbuddy-dispatcher/`

---

## 致谢 / Credits

- 感谢开源项目 [**enwong93-sketch/background-computer-use (BgDesk)**](https://github.com/enwong93-sketch/background-computer-use)（MIT License），其基于 Windows Child Sessions（`WTSEnableChildSessions`）的离屏桌面方案让本项目摆脱调试端口限制，实现主桌面零干扰派单
- 感谢 [@modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps) 提供标准化的 SEP-1865 MCP App 交互底座

## License

[MIT](./LICENSE) · 完整演进史见 [CHANGELOG.md](./CHANGELOG.md)
