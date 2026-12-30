# workbuddy-dispatcher (v1.6.0)

把重体力活外包给本地 WorkBuddy / CodeBuddy 干，省下主 AI 额度的本地 MCP 调度插件 + 控制台

支持 Antigravity / DeepSeek Harness (DSH) / Claude Code / Codex CLI / Cursor / WorkBuddy 自驱，纯本地跑，不搞反代，不碰账号凭证

---

## 写在最前面：一份差点写进墓志铭的 `WorkBuddy 5.14.2` 血泪史

本来这项目是打算以 v1.5.0 直接发布的

### 曾经的完全体 v1.5.0 有多爽？
- **纯本地 CDP 后台操控**：连上 `127.0.0.1:9222`，直接 `Input.insertText` 写输入框 + DOM 点击发送，WorkBuddy 最小化在后台也能干活，不抢焦点、不动鼠标，还能直接读出实时生成进度和精确消耗积分
- **错峰点火真并发**：靠一个本地原子锁 `ignition.lock`，把“新建任务 → 粘贴 → 确认开跑”串行化在几秒内，后面全丢后台真并发，实测同一个本地 Chrome 浏览器里开多个后台标签页一起抓资料都不串台
- **免费底线 + 限流自动续跑**：默认白嫖免费 `Hy4.1 flash`，撞 429 频控横幅时自动点掉「消耗积分使用该模型」接着跑，硬骨头按需切旗舰模型
- **每日 100 积分自动领**：Windows 任务计划程序每天准点静默拉起，穿透 Shadow DOM 翻左下角轮播点，自动跳过广告卡、精准领走 `Buddy加油站` 100 积分，关掉插件照样跑
- **双端玻璃态控制台**：原生塞进 Antigravity 侧边栏，也能本地网页独立打开，6 大「大脑」随便切，选 `WorkBuddy 自驱` 自动锁死防套娃

### 然后就在准备发 GitHub 的下一秒……
**腾讯推了 `WorkBuddy 5.14.2` 更新！**

官方直接在 `app.asar` 里塞了个 `stripBlockedDebugLaunchArgs()`，把 `--remote-debugging-port`、`--remote-debugging-pipe`、`--inspect` 全给剥了，顺手把 Electron Fuse 锁死，一刀把 CDP 端了！
顺便网页端还把 `CODEBUDDY_API_KEY` 锁在付费标准版以上，桌面端和 CLI 同账号还互踢——前脚刚把火箭擦亮准备点火，后脚腾讯把发射台拆了！

### 实话实说：v1.6.0 是被迫退守的妥协版，确实不如 v1.5.0 完美
不吹牛，承认差距：没了 CDP 之后，国内版 `5.14.2+` 确实拿不到实时 DOM 文本、读不到精确积分消耗、也做不到 1.5.0 那种彻底的 0 窗口切换

既然我们不碰破解、不改官方安装包，v1.6.0 能做的就是在合规底线内把体验抢救到极限，提供三引擎按需切换：

| 引擎 | 对应苦力 | 怎么跑 | 现状 |
|---|---|---|---|
| **`desktop-fast`（默认）** | WorkBuddy 国内版 5.14.2+ | Win32 隐形快传：`GetLastInputInfo` 避让打字 + 剪贴板无损还原 + `WS_EX_LAYERED (alpha=0)` 0.3s 透明粘贴回车 + 立刻还焦点 + 后台 `PrintWindow` 离线 OCR 查限流横幅 | 妥协但抗更新，官方怎么封端口都不怕 |
| **`desktop-cdp`** | WorkBuddy AI 海外版 / 未封 CDP 旧版 | 完整保留原来的 v1.5.0 完全体零闪烁 CDP 引擎 | 仅限未封 9222 的客户端 |
| **`cli`** | CodeBuddy CLI | 纯无头命令行并发，挂上 `chrome-devtools-mcp --autoConnect` 一样能控已登录 Chrome | 0 闪烁抗更新，但与国内桌面端互踢登录态 |

---

## 主要功能

- **6 个大脑通用**：Antigravity、DeepSeek Harness (DSH)、Claude Code、Codex CLI、Cursor、WorkBuddy 自驱（选它自动锁防套娃 + 并发 ≤ 4）
- **只读验收 + 2 次返工自动熔断**：子任务只许读代码、把报告写进目标目录的 `report.md`，格式不对自动返工，超过 2 次直接熔断交回主 AI
- **每日 100 积分系统托管**：控制台里直接开关、改时间或点「立即领取」，底层写 Windows 任务计划程序，关掉 IDE 照常执行（支持 CDP 自动回退到 Windows 原生离线 OCR）
- **零隐私硬编码**：自动探测安装路径，配置、日志、历史记录全存在 `~/.workbuddy-dispatcher/`，不污染仓库

---

## 架构简图

```mermaid
flowchart LR
    B["🧠 任意 MCP 大脑\nAntigravity / DSH / Claude Code / Codex / Cursor / WorkBuddy"]
    M["workbuddy-dispatcher\n本地 stdio MCP + 玻璃态控制台 + 错峰锁 + 熔断状态机"]
    W1["🦾 WorkBuddy 国内版 (隐形快传 + 离线OCR)"]
    W2["🦾 WorkBuddy AI (CDP 零闪烁)"]
    W3["🦾 CodeBuddy CLI (纯无头)"]

    B -->|stdio MCP| M
    M --> W1
    M --> W2
    M --> W3
    W1 & W2 & W3 -->|落盘 report.md| M
```

---

## 安装与使用

### 1. 构建控制台前端
```bash
git clone <your-repo-url> workbuddy-dispatcher
cd workbuddy-dispatcher
npm install
npm run build:ui
```

### 2. 接入 MCP

**Antigravity / Cursor / DeepSeek Harness (`mcp_config.json`)**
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

### 3. 打开控制台
- Antigravity：直接点侧边栏的 **「WorkBuddy 控制台」**
- 其他客户端：MCP 跑起来后自动监听 `http://127.0.0.1:18765`（端口被占自动顺延），也可以跑 `scripts/open-console-window.ps1` 开独立窗口

---

## 环境变量（可选）

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WORKBUDDY_BACKEND` | `fast`（优先读控制台设置） | `fast` / `cdp` / `cli` |
| `WORKBUDDY_EDITION` | `cn` | `cn`（国内版）/ `ai`（海外版） |
| `WORKBUDDY_EXE_PATH` | 自动探测 | 手动指定 WorkBuddy 路径 |
| `WORKBUDDY_CDP_PORT` | `9222` | CDP 端口 |
| `WORKBUDDY_MAX_CONCURRENT` | `4` | 最大并发（`1~6`） |
| `WORKBUDDY_MODEL_FREE` | `hy4.1-flash` | 免费底线模型 |
| `WORKBUDDY_MODEL_FLAGSHIP` | `kimi-k3-1` | 旗舰模型 |
| `WORKBUDDY_TIMEOUT_MS` | `180000` | 同步超时（ms） |
| `WORKBUDDY_MAX_REWORK` | `2` | 最大返工次数 |
| `WB_DASHBOARD_PORT` | `18765`（`0` 关闭） | 本地看板端口（仅 `127.0.0.1`） |

## 安全边界

- 所有本地端口严格只绑 `127.0.0.1`，不做公网暴露，不做反代
- 不修改 WorkBuddy 安装目录内的任何文件，不读取或解密登录凭证
- 路径穿越和符号链接逃逸全部拦截，只允许写入 `cwd` 内的目标报告文件

## License

[MIT](./LICENSE) · 完整演进记录见 [CHANGELOG.md](./CHANGELOG.md)
