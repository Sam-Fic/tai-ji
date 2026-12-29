# @zhushanwen/pi-session

会话读取与命名 + 托管会话的合并扩展包（W5：`session-reader` + `session-manager` + `rename-session` → 单包 `@zhushanwen/pi-session`）。同包内三个子上下文各自独立（包 = 部署与开关容器 ≠ 限界上下文）：

| 子上下文 | 目录 | 内容 | 子开关 |
|---|---|---|---|
| 会话读取（本地纯读 + 跨 harness 端口） | `src/reader/` · `src/harness/` | `session_read` 11 action（pi JSONL 与 zcode sqlite 只读经 `@zhushanwen/session-core/port` 端口；zcode 不支持 `find` / `workflow`，显式报 `unsupported_capability`）+ TUI `/session-pick` 与 `#` 补全 | 恒开（不可关） |
| 宿主编排代理（marker 客户端） | `src/manager/` | 9 个 managed-session 工具（create / set_model / send / read_history / list / status / abort / archive / delete）经 `SESSION_MANAGER_MARKER` 对接 runtime `SessionManagerHandler`；非 taiji GUI 宿主下工具明确报不可用（不挂起） | `manage` |
| 会话改名 / 自动标题 | `src/rename/` | `rename_session` 工具 + `/auto-rename` 命令（手动面）；turn_end / message_end 自动生成标题（自动面） | `rename` / `autoTitle` |

子开关（`mandatory-extensions.json` `features`，默认全开）：关闭对应子能力不注册其工具 / 命令 / handler；`session_read` 本地纯读恒开。独立 pi 无 `extension-features.json` 时子功能全开。

跨 harness 端口契约：`@zhushanwen/session-core/port`（`HarnessKind` / `SessionRef` / `SessionCapabilities` / `SessionHarnessPort` / 结构化 `SessionPortError`）。适配器在 `src/harness/`：`pi`（JSONL 读 + `pi.setSessionName`，支持全 11 action）与 `zcode`（sqlite 只读，内容 7 + family，不实现 rename）。

---

## 一、会话读取（`session_read`）

按语义结构读取 pi session 文件（对话历史）的工具：`session_read` 提供 11 个 action，覆盖 session 定位、fork/subagent/workflow 家族追踪、渐进式阅读（概览 → 单 turn → 全文）、全文/跨 session 搜索、素材提取、workflow run 概览、subagent 结果获取与环境自检——不需要直接读原始 `.jsonl`。

## 提供的工具

### `session_read`

所有 action 共用一套参数，按 action 取用：

| action | 关键参数 | 用途 |
|--------|---------|------|
| `find` | `query`（uuid 片段 / 文件名 / name 关键词 / `"recent"`） | 定位 session；可选 `cwd` / `source`（`main` / `subagent`）/ `limit`（默认 20）；零匹配返回提示不报错 |
| `family` | `session` | fork 父子 / subagent / workflow 关系；`recursive: true` 返回任意深度嵌套的执行树 |
| `outline` | `session` | turn 级概览（约 1500 token）；`granularity: "entry"` 平铺到 entry、`allBranches` 含废弃侧分支 |
| `expand` | `session` + `turn`（如 `"T013"`） | 单 turn 的 entry 列表 |
| `detail` | `session` + `turns`（如 `"T013-T015"` 或 `"T013"`） | turn 全文；`includeToolResult` / `includeThinking` 控制是否包含噪音（默认省略） |
| `search` | `session` + `pattern` | 全文 grep（子串或正则）；`session` 可传逗号分隔 ≤10 个完整 id 做跨 session 搜索；`scope` 过滤 `all`（默认）/ `user` / `assistant` / `toolResult` |
| `export` | `session` | 落盘到文件；`format`: `outline`（默认）/ `full` / `family`；`includeToolResult` / `allBranches` 亦作用于本 action |
| `extract` | `session` + `what` | 按类型抽取素材：`user-messages` / `commands` / `files` / `commits` / `tool-results`；`tool` 按工具名过滤 commands/tool-results；可选 `turns` 限定范围（按全量分段序号，含 compaction 周期/旁支，与 outline 的 leaf turn 序号不一致） |
| `workflow` | `session` | workflow run 概览（status / budget / steps）；`runId` 聚焦单个 run；step 的 call sessionId 可跳转 outline/detail |
| `result` | `session` | 取 subagent 最终结果正文（与其完成通知同内容）；单个 id 或逗号分隔 ≤10 个批量；`limit` 限每条字符数（默认 8000，超长截断并附全文文件指引） |
| `doctor` | — | 环境自检：host 环境判定（纯 pi / taiji）+ 候选 session 根目录诊断；`includeSubagents: true` 附带扫描 subagent 根文件数 |

`session` 参数支持四种形态：完整 uuid、uuid 片段（如 `e6c96`）、subagent record id（`sa-xxx` 精确反查）、`.jsonl` 绝对路径（支持 `~` 前缀）；`#` 前缀自动剥离。

**渐进式阅读**：`outline`（概览）→ `expand`（单 turn）→ `detail`(全文)，默认省略 toolResult / thinking 噪音。不用于当前 session（宿主已提供当前会话访问），也不用于编辑 session（pi 有 `/resume` `/fork`）。

## TUI 附加能力（仅 TUI 模式）

- `/session-pick` 命令：交互式选择当前 cwd 目录下的 session
- `#` 前缀自动补全：编辑器输入 `#` 弹出当前目录的 session 引用补全

RPC 模式（如 taiji 子进程）自动跳过 TUI 注册，`session_read` 工具本身不受影响。

## 核心机制

- **分层**：`tool-handler.ts` 纯逻辑 handler（agentDir / 环境信号注入，零 pi 依赖，可单测）+ `index.ts` pi 注册层（registerTool + TUI 挂载）
- **多根发现与降级**：session 根按 [live]（当前 session 目录）→ [default] → [legacy] 及 subagent 根多根合并扫描；`doctor` 可诊断实际生效的根
- **session 解析三形态**：绝对路径直读首行 header → `sa-` 前缀经 record manifest 精确反查 → 片段模糊匹配（多匹配返回消歧候选列表而非报错）
- **错误契约**：handler 抛出含 👉 恢复指引的 Error，pi 置 `isError: true`，模型可按指引一步修正重试
- **成本控制**：标题元数据走 pi `SessionManager.listAll`（仅当前 cwd 目录，惰性调用）；search 长扫描可被 AbortSignal 中断

## 安装

```bash
# npm 方式（正式）
pi install npm:@zhushanwen/pi-session
```

本地开发可用 `--extension` 直接加载：

```bash
pi --extension <repo>/extensions/universal/session/index.ts "<prompt>"
```

## 工具激活（deferred）

`session_read` 工具为 `exposure: "deferred"`——不占常驻工具声明，由 pi 内置 `tool_search` 工具检索命中后按需激活。taiji 宿主内开箱即用（宿主启动时已激活 `tool_search`）；独立 pi 使用需在 `<agentDir>/settings.json`（默认 `~/.pi/agent/settings.json`）开启：

```json
{ "defaultTools": ["+tool_search"] }
```

`+` 前缀是增量修饰（保留 read/bash/edit/write 默认集）。未开启 `tool_search` 时该工具对模型不可见。

## 使用示例

```jsonc
// 定位 session（片段匹配，多命中返回候选列表）
{ "action": "find", "query": "e6c96" }

// 概览 → 深读某段 turn
{ "action": "outline", "session": "e6c96" }
{ "action": "detail", "session": "e6c96", "turns": "T013-T015" }

// 追踪 fork / subagent 家族（嵌套执行树）
{ "action": "family", "session": "e6c96", "recursive": true }

// 取 subagent 最终结果（批量 ≤10）
{ "action": "result", "session": "sa-abc123, sa-def456" }

// 跨 session 搜索用户消息
{ "action": "search", "session": "<id1>,<id2>", "pattern": "登录逻辑", "scope": "user" }

// 抽取全部 bash 命令
{ "action": "extract", "session": "e6c96", "what": "commands", "tool": "bash" }

// 环境自检
{ "action": "doctor" }
```

## 文件结构

```
session-reader/
├── index.ts              # 入口 — re-export src/index.ts
└── src/
    ├── index.ts          # pi 注册层（registerTool + promptGuidelines + TUI 命令/补全挂载）
    ├── tool-handler.ts   # 纯逻辑 handler（action 分发 + session 解析 + 各 action 编排）
    ├── search-across.ts  # search 管线（单 session / 跨 session）
    ├── extract.ts        # extract 预设（user-messages/commands/files/commits/tool-results）
    ├── result-action.ts  # result action（subagent 最终结果，批量 ≤10）
    ├── doctor.ts         # doctor action（host 环境判定 + 根目录诊断）
    ├── no-match.ts       # find 零匹配自检行
    ├── handler-utils.ts  # 低层小工具（pad/err/stripHash/turn 解析等）
    ├── core/             # 解析与渲染（parser / tree / turns / family / execution-tree / workflow / render / toolcall）
    ├── discovery/        # session 发现（roots / find / subagents / workflows / env / session-header）
    └── tui/              # TUI 挂载（session-pick 命令 + # 补全 provider）
```

---

## 二、托管会话（`manage` 子开关）

agent-managed session pi extension：把 session 的创建/发送/读取/列表/状态/中止/归档/删除/改模型交给 agent 自主管理——agent 通过 9 个工具并行工作，任意会话之间自由互操作（互发消息、互读历史、互查状态，不受创建关系影响；目标可以是任意 `list_sessions` 条目：自己创建的子会话、兄弟会话、父会话、用户正在用的会话）。

## 通道契约

- 工具调用经 `ctx.ui.select(SESSION_MANAGER_MARKER, [JSON])` 发出，全 action 不传 timeout（ADR-0122：无包内挂死兜底，handler 不回包时工具调用长挂）；marker 为 `\x00TAIJI_SESSION_MANAGER`（NUL 前缀防与普通 select title 冲突，SSOT 在 `@zhushanwen/extension-protocol`）
- 请求体为嵌套形状 `{ action, params }`（形状 SSOT 在 `@zhushanwen/extension-protocol`）；**不要扁平化展开**——runtime event-adapter 按 `data.params` 提取，扁平化会导致 params 丢失
- 应答方是 taiji runtime 的 `SessionManagerHandler`（select value 通道回写 JSON 字符串；取消返回 null——本扩展不传 timeout、无超时态，pi select 层对取消/超时本就不可区分，见 protocol `callMarkerRpc`）

## 目标寻址（存在性门）

按 id 寻址的工具（send/history/status/abort/delete/archive）以「目标会话存在」为唯一运行时门槛：目标在内存活跃或磁盘扫描面在册即可寻址，与创建关系无关；发起方身份取自路由上下文，参数不可伪造。不存在 / 已删除 / 已归档的目标统一报 `target session not found`（send 附 re-list hint）；仅磁盘在册的冷会话 send 会拉起目标、history 可离线读、status 回扫描态；对未运行的冷会话 abort 报 `target session is not running — nothing to abort`。

## 工具（9 个工具，每工具 1 个 action）

| 工具 | action | 说明 |
|------|--------|------|
| `create_managed_session` | create | 在指定 cwd 创建子 session（可选 label；可选 `prompt` 作初始 prompt，create+send 原子完成；可选 `model` / `thinkingLevel` 指定生效模型与档位，缺省继承发起会话的模型与档位）；服务端注入 `spawnSource: 'agent'` 与父 session id，`.agent.json` sidecar 落盘供重启恢复 |
| `send_to_session` | send | 向任意会话发送 prompt（异步处理；目标可以是用户正在用的会话，文本出现在目标对话流并驱动其回合） |
| `read_session_history` | history | 读任意会话对话历史（可选 tailTurns 截尾部 N 个 turn） |
| `list_sessions` | list | 列出全部会话（最近活跃倒序；默认过滤归档，`includeArchived` 打开；`search` 按 label/sessionId/cwd 大小写不敏感子串；`limit`/`offset` 分页，回包带 `total`/`hasMore`）——全部工具的 sessionId 唯一来源 |
| `get_session_status` | status | 查询任意会话状态与模型信息 |
| `abort_session` | abort | 中止运行中的会话（未运行的冷会话报 not running） |
| `archive_session` | archive | 归档任意会话（可恢复）：会话退场进归档区（文件压缩搬移），用户可随时查看摘要并恢复；agent 可主动调用做任务收尾整理，生成中的会话拒绝归档（先 `abort_session` 或等完成） |
| `delete_session` | delete | 彻底删除任意会话（不可恢复）：进程 + 历史 + 衍生数据整树进废纸篓。USER-INITIATED ONLY：仅当用户消息明确表达不可恢复的删除意图时调用，agent 永不主动发起；模糊表达（「清理掉/收掉」等）一律归 `archive_session` |
| `set_session_model` | setModel | 改任意会话的模型与档位（缺省 = 发起会话自己）：`model` 必填且须与可用目录全等；`thinkingLevel` 缺省 = 新模型最高可用档，不可用档位同样钳到最高。复用 runtime `switchModel`（激活前置 / 快照自愈 / get_state 读回 / 状态广播）；**冷会话会被拉活**（spawn 一个 pi 进程并常驻）。回包是读回生效值 |

## create 的 model / thinkingLevel 参数（四象限规则）

三个入口（`create_managed_session`、subagent 派发、`set_session_model`）共用同一张表（2026-12 用户裁决）：

| 输入 | 模型 | 思考等级 |
|------|------|----------|
| model + thinkingLevel | 按指定 | 按指定；该模型不可用 → **该模型最高可用档** |
| 仅 thinkingLevel | — | **报错**（推断不出档位属于哪个模型） |
| 仅 model | 按指定 | **该模型最高可用档** |
| 都不给 | **发起会话当前模型** | **发起会话当前思考等级** |

「最高可用档」与 pi `getSupportedThinkingLevels` 同义：非 reasoning → `off`；reasoning 无 `thinkingLevelMap` → `off..high`；有 map → 显式 null 排除、`xhigh`/`max` 需显式条目。

**前置校验**（extension 侧同步、零 runtime 往返）：`model` 值须与 `ctx.modelRegistry.getAvailable()` **全等精确匹配**（provider 与 id 均区分大小写），否则 throw 且错误文本列出可用模型（≤20 条）——agent 可一次重发自纠，**不创建会话**。为什么必须校验：子会话由 runtime 以 `--model` spawn，pi CLI 的模型解析是模糊引擎，provider 命中但 id 未命中时会伪造自定义模型条目让进程正常起来（`buildFallbackModel`），无校验即把「以为用了 X 实际用 Y」的静默错模送进侧栏。

**数据源同子进程**：`ctx.modelRegistry` 与子进程同 agentDir 派生（同一份 models.json / auth.json），聚合路由条目（`aggregation/<routeId>`）同在清单内；清单不可得（缺席 / 抛错 / 空目录）时 fail-open 不阻断创建，档位判定退化为透传。

**runtime 透传**：`model` 经 `SessionCreateOptions.modelOverride` 落 pi spawn `--model`，`thinkingLevel` 经 `thinkingOverride` 落 `--thinking`。回包 `modelId` / `thinkingLevel` 恒为 get_state 读回的生效真值——需要确认时读它们，不要拿请求值当生效值。

**additive 兼容**：旧 runtime 不读 `thinkingLevel` = 按模型默认档启动。

## 运行要求

应答端（runtime handler）在 taiji 桌面应用内；独立 pi CLI 环境无应答方，全部工具在入口宿主门 fail-fast 报错（`<tool> requires the taiji GUI host (runtime marker channel unavailable; standalone pi has no marker responder)`，不发起通道调用、不挂起）。通道取消/断开折叠为 isError 错误结果（文案开头 `cancelled or channel error — check the taiji runtime connection first…`，含重试安全性与 duplicate-notifyId 例外，全文见 `src/index.ts` 的 executeTool）。

## 安装

```bash
pi install npm:@zhushanwen/pi-session-manager
```

## 工具激活

direct 常驻（2026-12 暴露重划）= `create_managed_session` / `send_to_session` / `read_session_history` / `set_session_model`（注册不声明 `exposure` 字段，pi SDK 缺省 `direct`）——创建与改模型是入口，send/read 是「创建 → 取结果 → 续聊」链上的必经节点（完成通知只带 status/stderr/transcript 指针，不带正文）。其余 5 个工具为 `exposure: "deferred"`——不占常驻工具声明，由 pi 内置 `tool_search` 检索命中后按需激活。taiji 宿主内开箱即用（宿主启动时已激活 `tool_search`）；独立 pi 使用需在 `<agentDir>/settings.json`（默认 `~/.pi/agent/settings.json`）加 `"defaultTools": ["+tool_search"]`（`+` 前缀是增量修饰，保留 read/bash/edit/write 默认集）。注意独立 pi 下即便激活，工具功能仍依赖 taiji runtime handler（见上节「运行要求」）。

## 测试

```bash
cd extensions/universal/session && npx vitest run
```

---

## 三、会话改名与自动标题（`rename` / `autoTitle` 子开关）

Pi rename-session 扩展 — 三种触发模式下自动/自主为会话生成 slug 式标题并写入（`setSessionName`），让 session 列表摆脱默认的日期/序号占位，一眼可辨。

## 功能

- **三种触发模式**（`mode` 配置，默认 `first-stop`）：
  - `first-stop`（默认）：新 session 的**首个成功 round 末**自动生成 slug 式标题
  - `first-prompt`：**首条 user 消息发出即命名**（不等回复）——标题只基于 prompt 本身；pi 事件链 await handler，rename LLM 请求构造性早于首条 assistant 回复开始
  - `agent-tool`：**不自动生成**——注册 `rename_session` 工具，由 agent 在对话中自主改名（零额外 rename LLM 调用）；工具改名允许覆盖任何既有名（agent 显式调用语义等同手动 rename）
- **触发时机（first-stop 路径）**：只在 round 的最终 turn（`stopReason === "stop"`）评估——工具中间轮 / error / aborted / length 轮不评估，error 轮延迟到下一个成功轮命名
- **两段输入（自动路径）**：`[user(首条 prompt), assistant(最终回复)]` 两段信号（各截断 4000 码点），不含 toolCall/toolResult 过程数据，token 成本不随工具数增长；first-prompt 模式无 assistant 段（降级两条）
- **独立选模**：标题生成用独立的 `ModelSelector` 配置（仅支持 `ref` 精确指定 provider/model）；**未配置（空 ref）时跟随会话主模型**（`ctx.model`），开箱即用
- **可靠性行为**：LLM 调用不设包内超时（ADR-0122——挂死由 provider SDK/HTTP 层默认超时直报，无 30s 类包内兜底）；写入前重查手动名（防覆盖 LLM 调用窗口内的竞态，agent-tool 工具路径除外——显式改名允许覆盖）；任何失败静默跳过保留原 label，绝不阻断 agent 循环
- 标题直接 `setSessionName` 写入，不进 session history（不污染对话记录）
- **子 session 自动排除**：subagent 子进程 session 不触发 rename（避免给临时产物起名）

## 安装

```bash
pi install npm:@zhushanwen/pi-session
```

## 工具激活（deferred）

`rename_session` 工具（`agent-tool` 模式注册）为 `exposure: "deferred"`——不占常驻工具声明，由 pi 内置 `tool_search` 工具检索命中后按需激活。taiji 宿主内开箱即用（宿主启动时已激活 `tool_search`）；独立 pi 使用需在 `<agentDir>/settings.json`（默认 `~/.pi/agent/settings.json`）开启：

```json
{ "defaultTools": ["+tool_search"] }
```

`+` 前缀是增量修饰（保留 read/bash/edit/write 默认集）。未开启 `tool_search` 时该工具对模型不可见。

## 配置

配置文件：`<agentDir>/config/rename-session-ext-config.json`（`<agentDir>` 默认 `~/.pi/agent`，`PI_CODING_AGENT_DIR` 可覆盖；taiji 隔离环境为 `~/.taiji/agent`）。

```json
{
  "enabled": true,
  "model": { "type": "ref", "ref": "deepseek/deepseek-chat" },
  "mode": "first-stop",
  "maxTitleLength": 50,
  "thinkingLevel": "off",
  "style": "slug",
  "customInstruction": ""
}
```

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `false` | 自动重命名开关（受 flag 文件覆盖，见下） |
| `model` | `ModelSelector` | `{ "type": "ref", "ref": "" }` | 标题生成模型，仅支持精确指定 `{type:"ref", ref:"provider/modelId"}`；**空 ref 跟随会话主模型**（开箱即用），非空但解析失败（配错）才静默跳过 |
| `mode` | `"first-prompt" \| "first-stop" \| "agent-tool"` | `"first-stop"` | 触发模式（三值互斥）：首条请求即命名 / 首个成功 round 末命名（现状）/ agent 自主经 `rename_session` 工具命名。事件路径每次事件 live 读（GUI 切换对活跃 session 的自动命名即时生效）；工具注册点在 extension 工厂执行时求值（每 session 创建一次——taiji 每 session 一个 pi 进程；原生 pi CLI 同进程 /fork、/session 新建 session 亦重新求值），session 存活期内不回溯（pi 无 unregisterTool），切换后已存活 session 的残留工具由 execute 内 live mode 检查拒绝并给恢复指引 |
| `maxTitleLength` | `number` | `50` | 标题最大长度（Unicode 码点数，须正整数） |
| `thinkingLevel` | `ModelThinkingLevel` | `"off"` | 标题 LLM 的 thinking 级别（`off` = 不传 reasoning，provider 默认） |
| `style` | `"slug" \| "sentence" \| "emoji" \| "custom"` | `"slug"` | 标题提示词风格：非 custom 枚举 = 内置词表（随版本升级自动跟随）；`custom` = 消费 `customInstruction`（taiji 设置页「会话重命名」可视化配置） |
| `customInstruction` | `string` | `""` | 自定义标题提示词自由文本（仅 `style: "custom"` 时生效；**空串回落内置 slug 默认**；超 2000 码点防御截断；custom 非空时 systemPrompt 降级为「只输出标题文本」通用骨架，风格权威 = 用户指令） |

文件缺失/坏 JSON 返回默认值，不抛错。改完保存即生效（mtime 读时刷新，每个 `turn_end` / `message_end` 重新 load）。

## 开关优先级（重要）

`enabled` 有三层来源，优先级从高到低（`src/pure.ts` `loadRenameConfig`）：

1. **`<agentDir>/auto-rename-enabled` flag 文件**（存在 = 开）：taiji runtime 的开关契约——桌面端 SystemPage 开关、首启默认开启都写这个文件。**taiji 用户请通过桌面端开关或 `/auto-rename` 命令管理，不要手改 JSON 的 `enabled`**（flag 存在时视为开，手改会被覆盖）。
2. **config 的 `enabled` 字段**（默认 false）：flag 不存在时生效，是原生 pi CLI 用户的开关。
3. **默认值**（false）：以上两层均未设置时。

## 命令

```
/auto-rename          # 查看当前状态
/auto-rename on       # 开启（创建 flag 文件；enable 别名等效）
/auto-rename off      # 关闭（写 config.enabled=false + 删 flag，双写同步；disable 别名等效）
```

## 工作原理

三个入口共用同一条写入管道（`callRenameLLM` → 防覆盖重查 → `setSessionName`），按 `mode` 分派：

1. **入口分派（事件路径 live 读 mode）**：`message_end` 入口（first-prompt）过滤 `role === "user"`；`turn_end` 入口（first-stop）按下方流程；`agent-tool` 模式不激活自动命名逻辑（两 handler 常驻注册、命中即静默返回），改为 extension 工厂执行时（每 session 创建一次）注册 `rename_session` 工具。
2. **开关 + subagent 过滤**（自动路径共用）：开关关闭（flag 不存在且 `enabled=false`）直接返回；session 路径含 `subagents` 段视为子进程 session，跳过。
3. **O(1) 快速路径（first-stop）**：只有 `stopReason === "stop"` 的 turn 才继续——**rename 一定在 round 末触发**（最终 turn 的 message 即最终 assistant 回复，final text 零遍历可得），不会在首个 iteration 中途命名。first-prompt 入口的对应检查：首条 user 判定 = handler 执行时 `getEntries()` 中 user message 计数 === 0（pi 的 extension handler 先于该条 message 的 entries append 执行，本条即 session 首条 user；steering/follow-up 消息到达时首条已入 entries，天然不重复触发）。
4. **首 round 判定（first-stop）**：session entries 中成功（stop）assistant 回复数 === 1 才触发（后续 round 不重复 rename；error 轮的 assistant 回复不计数，延迟到下一个成功轮）。
5. **两段输入构造**：`[user(首条 prompt), assistant(最终回复文本), user(instruction)]`——任务意图 + 轮次结论恰好与标题语义对齐，不含 toolCall/toolResult 过程数据；两段文本各截断 4000 Unicode 码点（中文场景约 4k token/段，成本可控且不随工具数增长）。assistant 段为空（first-prompt 模式 / 纯工具结束的 round）时降级为两条——标题主信号本就是 prompt。
6. **LLM 生成 slug 标题**：独立精简 system prompt（<200 字符的 slug 词组约束，非整个 agent prompt）+ instruction（正反例 few-shot，作为追加 user message 发送）+ `tools: []` + `maxTokens: 64`，按 `config.model` 独立选模（空 ref 跟随会话主模型）发起一次 LLM 调用；不设包内超时（ADR-0122——挂死由 provider SDK 默认超时直报，OpenAI/Anthropic SDK 默认 10 分钟；失败归一走静默跳过）。
7. **写入**：cleanTitle 清洗（去首尾引号 / markdown 强调标记 / 句尾标点、空白归一、按码点截断）后 `setSessionName` 写入。**写入前重查** `pi.getSessionName()`——LLM 调用窗口（2-30s）内用户手动命名的竞态由此兜住，已有名则 skip 不覆盖。**不**写入 session history，对话记录不受影响。
8. **`rename_session` 工具（agent-tool）**：execute 内检查链依次为——先拒绝 subagent session（子会话是临时产物，subagent 排除检查覆盖 message_end / turn_end / 工具三入口，C-ext-21）；再 live 读 config 检查——mode 已切走时拒绝（错误文案含恢复指引：切回 agent-tool / 手动改名）；title 经 cleanTitle 清洗，空值拒绝；非空直接 `setSessionName` **不走防覆盖检查**（agent 显式调用 = 代表用户的意图，允许覆盖任何既有名，含自动名/语义名）。

### 可靠性行为

rename 是 best-effort 副作用，任何失败静默跳过、绝不阻断 agent 循环：

| 情形 | 行为 |
|---|---|
| 中间 iteration（工具轮）的 turn_end | skip（stopReason=toolUse），round 末才评估 |
| error / aborted / length 轮 | skip（stopReason=<X>），error 上下文不用于命名，延迟到下一个成功轮 |
| 非 round-1（成功回复数 ≠ 1） | skip（count=N），一次性语义 |
| 非 first-prompt 模式收到 user message_end | skip（mode=<mode>），事件路径 live 分派 |
| 非 session 首条 user message（first-prompt） | skip（userCount=N），一次性语义 |
| LLM 调用失败（含 provider SDK 默认超时，10 分钟级） | 记录失败日志，保留原 label（不做重试；用户可手动命名） |
| 标题清洗后为空 | skip（title empty） |
| 写入前发现已有手动名（自动路径） | skip（name exists），不覆盖 |
| `rename_session` 工具被调用但 mode 已切走 | execute 检查拒绝（isError 文案含恢复指引） |
| 标题模型不可用 | 记日志静默跳过 |

### 日志通道（appendEntry 常开 + debug 文件日志）

所有日志经 `@zhushanwen/pi-ext-kit/logger` 输出，两个通道：

- **appendEntry（session entry，常开）**：`logger.warn` / `logger.error` 写入 session JSONL 的 custom entry（`type: "custom"`、`customType: "rename-session:log"`），不进 LLM 上下文、不显 TUI。`data.message` 由 logger 自动补 `[rename-session]` 前缀，格式为 `msg + 结构化 data`（error 等详情在 entry `data.data` 字段，不冒号拼接进 message）。extension-logger 对同 key 重复文案有 60s 窗口 ×10 条限流（超限抑制，窗口过期后补一条聚合摘要；文案含变量值如 `count=<n>` 时 key 不同，不触及）。
- **文件日志（`TAIJI_AGENT_DEBUG=1` 时）**：`<agentDir>/logs/rename-session-<date>.log`。

下列 debug 日志（仅 `TAIJI_AGENT_DEBUG=1` 时经 `logger.warn` 发出）的**文案字面值是 E2E 断言硬契约**（断言对象 = appendEntry entry 的 message 内容；变更须同步 `e2e/` 场景脚本与单测）：

| # | 日志 | 发出侧 | 含义 |
|---|---|---|---|
| 1 | `skip: stopReason=<r>` | turn_end handler（带 `turnIndex=<n>`） | 快速路径拦截（toolUse/error/aborted/length） |
| 2 | `skip: count=<n>` | turn_end handler（带 turnIndex） | 非首成功 round |
| 3 | `skip: name exists` | handler `.then()`（turn_end 原样 / message_end 带 `firstPrompt` 前缀） | 写入前防覆盖命中 |
| 4 | `renamed to "<title>"` | turn_end handler（带 turnIndex）/ message_end handler（`firstPrompt renamed to "..."`） | 标题生成并写入成功（`setSessionName` 之后打出；竞态命中时只打 #3，无此条） |
| 5 | `skip: no user prompt` | llm | session 无 user message（理论不发生） |
| 6 | `skip: title empty` | llm | cleanTitle 清洗后为空 |
| 7 | `LLM request messages: <JSON>` | llm | 传给 callLLM 的 messages 内省（role + text 的 head 200 码点 + … + tail 100 码点预览，截断单位与 truncateForTitle 统一为 Unicode 码点），在请求发起前打出 |
| 8 | `rename with model <provider>/<id>` | llm | 成功路径模型记录（原常开日志；为避免污染 Pi 输入框改为 debug 输出，带 t=ISO 时间戳） |
| 9 | `skip: mode=<mode>` | turn_end handler（`turnIndex=<n>`）/ message_end handler（`firstPrompt skip: mode=...`） | mode 分派拦截：本入口对当前 mode 不负责（事件路径 live 读，切走即停） |
| 10 | `skip: userCount=<n>` | message_end handler（`firstPrompt skip: userCount=...`） | 非 session 首条 user message（first-prompt 一次性语义） |
| 11 | `skip: empty prompt` | message_end handler（`firstPrompt skip: empty prompt`） | user message 载荷无文本（理论不发生） |
| 12 | `tool renamed to "<title>"` | rename_session 工具 execute | agent-tool 路径写入成功（`setSessionName` 之后打出，无防覆盖前缀） |

另有三条**非 debug 常开**日志（无条件经 `logger.warn` 落 appendEntry entry，任意环境可 `grep "rename-session:log" <session.jsonl>` 排障）：`rename LLM call failed`（`logger.warn(msg, { error })` 形态，error 详情在结构化 data 字段；挂死类失败（SDK/HTTP 层默认超时）错误文本为空时，llm-shared callLLM 内部的 extractText 将其归一为 `unknown error`——extension 侧 `result.error ?? "unknown error"` 只兜 null/undefined，空串兜底发生在 llm-shared 层）、`model not available, skipping`（选模失败）、`title empty after clean, skipping rename`（调用成功但标题清洗后为空，结构化 data 含 `model` / `stopReason` / `raw`(≤100 码点标题候选预览)——`stopReason=length` 表示输出预算被 thinking 吃尽，是上调 `maxTokens` 常量的数据信号）。handler 侧日志 message 带 `t=<ISO时间>` 与 `turnIndex`；llm 侧带 `t=<ISO时间>`、无 turnIndex。文件日志通道（`<agentDir>/logs/`）需 `TAIJI_AGENT_DEBUG=1`，独立 pi 用户排障优先 grep session 文件（无需复跑）。

## E2E 验收

E2E 是本地人工触发的验收资产（真实 pi 进程 + 真实模型，不进常规 CI），覆盖七个场景：A1 触发时机证据链（流序/内容匹配/负向/行序/结构五重——结构断言 = 仅一条 LLM request + [user,assistant,user] 三元组）、A2 slug 风格 ×3、A3 防覆盖（静态/竞态/一次性）、A4 error 轮两阶段（`--session` 续跑）、A5 挂死直报（hang provider——无包内超时（ADR-0122），挂死调用由 provider SDK 默认超时（10 分钟级）报失败，pi 存活）、A6 first-prompt 模式（触发时点 = 首条 assistant `message_start` 前 rename LLM 请求已发出 + 标题仅基于 prompt + 后续 round 不再改名；完成序不做 gate）、A7 agent-tool 模式（工具改名即时写入覆盖既有名 + first-stop 对照进程零 `rename_session` toolCall entry）。

```bash
cd extensions/universal/session
node e2e/run-a1.mjs    # 单场景独立可跑（run-a1 ~ run-a7）
node e2e/run-all.mjs   # 顺序全跑：单场景失败不阻断后续，汇总表 + exit code（任一失败（含 KEBAB_NON_COMPLIANT）→ 1）
```

- 环境要求与探针结论（auth 迁移 / RPC 协议格式 / `--session` 续跑 / 坏 provider 与 stub socket 配置写法）：`e2e/README.md`
- harness API 与断言纯函数（单测 `e2e/harness.test.mjs` 随 vitest 跑）：`e2e/harness.mjs`
- A2 的标题记录与人工抽查表（词组形态/语义相关/语言跟随三列）：`e2e/RESULTS.md`（run-a2 自动追加，人工填写）
- 保留现场调试：`E2E_KEEP_TMP=1 node e2e/run-all.mjs`
- 测试模型缺省 `xiaomi-token-plan-cn/mimo-v2.6-flash`（`E2E_MODEL` 环境变量可覆盖，禁 kimi）

## 子 session 自动排除

subagent 子进程的 session 目录形如 `.../subagents/...`，是临时产物。本扩展通过检测路径中的 `subagents` 段判定子 session，自动跳过 rename，避免给这些临时 session 生成噪音标题。

## 文件结构

```
rename-session/
├── index.ts              # 工厂入口（re-export src/index.ts）
├── package.json
├── vitest.config.ts
├── README.md
├── e2e/                  # E2E 验收资产（本地人工触发，不进常规 CI）
│   ├── README.md         # 探针结论 + 运行指南
│   ├── harness.mjs       # pi 进程/RPC/交错时间轴/断言纯函数
│   ├── harness.test.mjs  # 断言纯函数单测（随 vitest 跑）
│   ├── run-a1.mjs ~ run-a7.mjs   # A1-A7 场景脚本
│   ├── run-all.mjs       # 总结 runner（汇总 + exit code）
│   ├── scenarios.test.mjs        # A1-A7 的 vitest 包装（仅 e2e config 收录，不进常规 CI）
│   ├── vitest.e2e.config.ts  # E2E 专用 vitest 入口（--config 显式指定，include 含 scenarios.test.mjs）
│   └── RESULTS.md        # A2 标题记录 + 人工抽查表
├── skills/rename-session-ext-config/SKILL.md   # 配置指南（pi 内 agent 可发现）
└── src/
    ├── index.ts          # 工厂入口（message_end/turn_end handler 按模式分派 + rename_session 工具注册 + /auto-rename 命令）
    ├── landing.ts        # landTitle：两入口共用写入管道（起 LLM → 防覆盖重查 → setSessionName → renamed to 日志 + usage 记录）
    ├── commands.ts       # /auto-rename on|off|status 命令（enable/disable 别名）
    ├── llm.ts            # callRenameLLM / 两段输入构造 / debug 内省 / 档位判定
    ├── pure.ts           # 纯函数（配置 / 首轮计数 / cleanTitle）
    └── __tests__/        # 单测（pure / commands / llm mock / index 集成）
```
