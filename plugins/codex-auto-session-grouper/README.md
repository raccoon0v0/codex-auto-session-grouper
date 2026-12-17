# Codex Automatic Session Grouping · Codex 自动会话分组

一个面向 **OpenAI Codex** 的插件：在新会话首轮结束后，自动调用**你在 Codex 里已经接好的模型**判断主题，复用已有主题，按需创建新分区，并把结果同步为 **Codex 原生侧栏 Thread Sections**。也可以从 Codex 技能或 CLI 查看、移动或取消分组。

> 原生分组与本地可见回退：Codex 0.177 的 app-server 提供持久化的 `threadSection/*` 与 `thread/section/move` 接口。插件通过这套官方协议创建真实侧栏分区、设置名称/图标/颜色并移动会话。**Codex Desktop 当前只对已登录 ChatGPT 账号的 profile 显示自定义 Thread Sections；本机使用自定义 provider 的 profile 查询 `account/read` 返回 `account: null`，界面会隐藏这些分区。** 因此 `titlePrefixes: "auto"` 时，插件还会用官方 `thread/name/set` 把标题临时显示为 `【组名】 原标题`，让当前“最近”列表也能立即看出分组；原标题保存在状态里，手工取消分组或登录后同步会还原。重启一次 Codex 让缓存刷新。

## 核心特性

- **GPT / Codex 模型直通**：分类器在后台运行 `codex exec --ephemeral`，使用与当前 Codex 同一份 `config.toml`、同一登录态/API Key、同一 provider/base URL，并把 Stop 事件里当前会话使用的 `model` 透传给子调用。用户接到 Codex 的 OpenAI GPT 模型无需再填一次密钥；其他 Codex 支持的 provider 同样工作。
- **真实 Codex 原生侧栏分区**：分类完成后，worker 用 Codex 自带的 app-server JSON-RPC 创建/复用同名 Thread Section，把会话移动到该分区，并将 `nativeSectionId` 写入插件状态。重跑是幂等的；在 Codex 原生界面手工拖动/移出后，下一次同步会识别并尊重该手工选择（`method: native-manual`）。
- **未登录/自定义 provider 也能看见分组**：检测不到 ChatGPT 登录时，默认自动维护可逆的分组标题前缀（`【技术开发与插件】 原标题`）；这仍是可搜索的普通 Codex 会话，只是标题带组名。`titlePrefixes: false` 可关闭，`true` 可强制；登录 ChatGPT 后 `auto` 不再加前缀并恢复原标题，原生分区成为主要展示。
- **自动、克制地归类**：`Stop` hook 只负责快速入队（立即返回，不阻塞对话）；独立后台 worker 读取会话 → 模型分类 → 更新本地分组。已归组的会话不会在后续轮次反复调用模型。
- **先复用，再新建**：模型先看到所有现有分组；适配就复用，确属新主题才创建。提示词要求模型用当前语言命名。
- **首次启用一次性回填**：第一次 worker 激活（首次 Stop 或手动 `init`）时扫描 Codex 已有历史，将至少包含一条真人消息的会话分类入组；之后每新增 **15** 个会话自动巡检一次，计数跨重启保留。
- **模型失败也有结果**：调用失败、超时或回复格式不合法时重试，仍失败就使用确定性的多语关键词规则兜底生成/复用分组，不会丢掉会话。审计记录为 `classifier_fallback` / `method: heuristic`。
- **手工选择优先**：`move`、`ungroup` 后该会话进入保护状态，后续自动流程不会再移动；`ungroup` 的会话不会被自动重新归组。
- **只取对话信号**：只提取 rollout 中真人 `UserMessage` 与 `final_answer` 的 `AgentMessage`。推理、工具调用与输出、developer/environment 注入、commentary、AGENTS 指令都不进入摘要。摘要默认上限 6000 字符。
- **五语**：`zh`、`en`、`fr`、`de`、`ja`；首次运行检测环境区域（见下），其他语言回退英语。语言影响分类提示、兜底组名与状态摘要。
- **零第三方运行时依赖**：仅用 Node.js 内置模块和本机已有的 Codex CLI；无独立 API 客户端、无遥测、状态仅元数据。

## 安装

要求：

- 支持插件、hooks 与原生 Thread Sections 的 Codex（本机验证：Codex Desktop `26.1209.4107.0`、`codex-cli 0.177.3`，Windows）。旧的、没有 `threadSection/*` 的版本仍会保留本地分组，但界面只能通过技能/CLI查看。
- 一个在 Codex 中可用的模型连接（OpenAI GPT / ChatGPT 登录，或用户自己配置的其它 provider）。插件本身不保存任何 API Key。
- Windows 启动器自动寻找 Codex 自带的 Node 运行时；macOS/Linux 需要 `node` 22 或更高版本在 `PATH`，且能运行 `codex` 命令。

本地源码安装（在 PowerShell / 终端执行）：

```powershell
codex plugin marketplace add D:\dsh-home\plugins\codex-auto-session-grouper
codex plugin add codex-auto-session-grouper@raccoon0v0
codex plugin list
```

仓库发布后也可以直接从 GitHub 添加 marketplace：

```bash
codex plugin marketplace add raccoon0v0/codex-auto-session-grouper --ref main
codex plugin add codex-auto-session-grouper@raccoon0v0
```

安装后在 Codex 中查看/信任插件 hooks（首次运行 hooks 可能按 Codex 的 hook trust 规则要求批准）。之后正常完成任意一轮对话，就能触发首次回填；也可以立即手动初始化：

```powershell
& "<plugin-root>\bin\grouper.cmd" init
```

其中 `<plugin-root>` 是安装后的插件目录；Windows 也可使用 `CODEX_CLI_PATH` 或设置 `CODEX_AUTO_GROUPER_NODE` 指定运行时。卸载使用 `codex plugin remove codex-auto-session-grouper@raccoon0v0`（保留数据目录，除非自行删除）。

## 在 Codex 里使用

插件带一个技能 `codex-auto-session-grouper`。直接用自然语言问 Codex：

- “**我的会话都分到哪些组了？**”
- “**把季度工作汇报那个会话移到「工作」组。**”
- “**取消这个会话的自动分组。**”
- “**看看开发相关的会话。**”

Codex 会加载技能并调用本地 CLI。也可以自己运行（路径 `<plugin-root>`）：

```powershell
$g = "<plugin-root>\bin\grouper.cmd"
& $g status                 # 当前语言、计数器、分组
& $g status --json          # 机器可读
& $g groups                 # 分组与会话数
& $g sessions               # id / 分组 / 状态 / 标题
& $g sessions --group "开发与工具"
& $g move 01a2 "工作"       # 会话 id 唯一前缀 + 组名或组 id
& $g ungroup 01a2           # 手工取消并保护
& $g new "阅读清单"
& $g rename "阅读清单" "待读"
& $g language ja            # 立即切换插件语言
& $g backfill               # 立即完整巡检一次
& $g classify 01a2          # 立即分类一个尚未处理的会话
& $g sync-native            # 按本地分组重新同步原生侧栏分区（幂等）
```

非 Windows：`node "<plugin-root>/bin/grouper.mjs" status` 等。

## 工作方式

```
Codex 完成一轮
  └─ Stop hook（hooks/stop.mjs / stop.ps1）→ 写 queue/<session>.json → 立刻退出
       └─ 后台 worker（hooks/worker.mjs）
            1. 跨进程文件锁
            2. 首次：检测语言 + 回填历史
            3. 读取 rollout：仅 UserMessage / final_answer
            4. codex exec --ephemeral --sandbox read-only --color never -C <empty cwd> [-m <当前模型>] -o <tmp> -
                 使用用户自己的 Codex 配置、登录/密钥、provider、GPT 模型
            5. 解析 JSON → 复用/新建分组 → 写 state.json / events.ndjson
            6. app-server（官方 RPC）→ threadSection/create|update → thread/section/move
            7. 每新增 15 个会话触发一次巡检；手工 protected 的会话跳过
```

- 子进程带 `CODEX_AUTO_GROUPER_CHILD=1`，所以它不会再触发本插件 hook，不会递归分类；`--ephemeral` 让分类调用本身不写入 Codex 会话历史。
- 模型只被要求返回 JSON（`existing`/`new`、组名、主题）；解析失败会重试并在 prompt 中要求纠正，最终失败使用确定性规则。
- 工作目录是状态目录下的空目录 `classifier-cwd`，避免项目级指令干扰分类；分类子进程只读且不调用工具。

## 语言与首次检测

- 支持 **中文（zh）、English（en）、Français（fr）、Deutsch（de）、日本語（ja）**。
- 首次激活依次读取 `DSH_LOCALE`、`DSH_LANGUAGE`、`CODEX_LOCALE`、`LC_ALL`、`LC_MESSAGES`、`LANG`、`LANGUAGE` 的首个有效信号，最后读取系统 `Intl` 区域。支持的语言直接选择；其他语言（例如 `ko-KR`）统一回退 **English**。
- 保存到 `state.json` 的 `language` / `languageSource` / `languageRequested` / `languageFallback`，后续重启不因环境变化反复切换。`g language <代码>` 可手动切换。DSH 版检测逻辑和五语文本复用自同作者 DSH 插件。

## 配置

在状态目录放置可选的 `config.json`（创建后 worker/CLI 自动读取；修改后新调用生效）：

```json
{
  "language": "auto",
  "sweepEvery": 15,
  "model": "",
  "reasoningEffort": "",
  "codexExecutable": "",
  "timeoutMs": 120000,
  "maxAttempts": 2,
  "maxConversationChars": 6000,
  "backfillLimit": 0,
  "auditLog": true,
  "nativeSections": true,
  "titlePrefixes": "auto"
}
```

- `model` 留空表示使用 Stop 事件里的当前会话模型；也可显式写某个 Codex 可用模型。
- `reasoningEffort` 可选覆盖；留空沿用 Codex 配置。`codexExecutable` 留空自动寻找 Codex 应用自带 CLI 或 `CODEX_CLI_PATH`。
- `maxConversationChars`（600–30000）、`timeoutMs`（5000–600000）、`maxAttempts`（1–5）、`backfillLimit`（0 为全部）、`nativeSections`（默认 `true`；设为 `false` 只保留本地/技能分组，不写 Codex 原生分区）、`titlePrefixes`（`"auto"` / `true` / `false`；auto 仅在未认证账号 profile 上启用可逆前缀）。
- 状态目录：Windows 且存在 `D:\dsh-home` 时为 `D:\dsh-home\data\codex-auto-session-grouper`；否则 `$CODEX_HOME/auto-session-grouper`（未设 `CODEX_HOME` 时 `~/.codex/auto-session-grouper`）。环境变量 `CODEX_AUTO_GROUPER_DATA_DIR` 可覆盖。

## 数据与隐私

- `state.json`：安装时间、语言检测结果、计数器、分组（id/名称/主题/图标/颜色/`nativeSectionId`）、每会话元数据（原标题 `title`、原生显示名 `nativeTitle`、`baseTitle`、`titlePrefixApplied`、cwd、rollout 路径、状态、方法、尝试次数、错误摘要、`nativeSectionId`）和 `lastNativeSync` 同步摘要。`state.json.bak` 是自动备份。
- `events.ndjson`：只记录 `plugin_started`、`language_selected`、`new_conversation_counted`、`session_grouped`、`classifier_fallback`、`sweep_*` 等元数据事件与截短错误；不写会话正文或 prompt。
- 摘要会发送给**用户自己在 Codex 里配置的模型提供方**，与正常使用 Codex 的信任边界一致；插件没有额外服务器，不发遥测，不保存任何 API Key。
- 原生分组通过官方 app-server RPC 写入 Codex 自己的分区表与会话分区字段，不直接拼 SQL，不改 rollout 对话正文。工作目录、标题与消息内容仍归 Codex 管理；插件只保存分类摘要和元数据。
- 生产数据固定在本机状态目录，不写入 `C:\Users\...\AppData` 缓存；安装后 Codex 自己会把插件复制/缓存到它的插件目录。

## 限制

- 原生 Thread Sections 是 Codex 桌面端较新的能力，而且当前自定义分区 UI 只在 ChatGPT 已认证 profile 中启用（`account/read` 返回非空账号）。匿名/自定义 provider profile 上，后端表和分配可以写入，但 Codex 前端不渲染这些自定义分区；`titlePrefixes: auto` 的可逆标题前缀就是为这种 profile 准备的实际可见分组。旧版本没有对应 RPC 时，`lastNativeSync.ok` 会为 `false` 并记录错误，本地分组仍可用。桌面端会缓存会话列表，首次写入或从外部 app-server 更新后，当前窗口可能要到下一次刷新/重启 Codex 才显示；可以运行 `sync-native` 幂等重同步。Codex 自己的“项目”视图与 Thread Sections 是两套 UI，本插件不修改项目，只管理会话分区。
- 模型分类质量取决于模型和会话首轮信息量；已归组的会话不会因后续话题变化自动搬家（与 DSH 版语义一致）。
- Codex rollout 格式由 Codex 控制，插件只读并针对当前 `event_msg/item_completed` 格式做了稳健回退；未来格式变化可能需要更新。子代理内部会话不作为普通用户会话处理（Stop hook 主会话事件；`SubagentStop` 未注册）。
- 首次回填对每个历史会话做一次模型调用，历史多时耗时/额度会相应增加；可设 `backfillLimit` 限制首次数量，或改手动 `backfill`。

## 测试与许可

在插件目录：

```bash
node --test test
```

测试使用隔离临时目录，不依赖真实 GPT 配额：覆盖 rollout 仅取真人/最终回答、首次语言检测持久化、首次回填、复用分组、GPT 模型名透传、调用失败→确定性多语兜底、手工移动/取消保护、原生分区创建/复用/重命名、原生分配同步、原生界面手工移动的采纳、未认证 profile 的标题前缀/还原、15 个新增阈值巡检、插件清单/hook/marketplace 一致性。真实模型连通性用本机 `codex exec` 单独验证；真实 app-server 分区表/标题更新在本机 Codex 0.177.3 验证。

MIT License © 2026 YG · https://github.com/raccoon0v0/codex-auto-session-grouper
