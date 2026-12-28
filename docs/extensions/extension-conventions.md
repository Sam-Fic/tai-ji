# Pi Extension 开发约定

> 本文档收录 pi extension 开发的**强约束和关键约定**。
> 完整开发指南（规范红线 + 进阶模式范例）见 [development-guide.md](./development-guide.md)。
> 日志现行口径（三层通道）见 [logging-conventions.md](./logging-conventions.md)——development-guide §10 的旧 console 口径已由其收敛。
> TUI 渲染细节见 [tui-rendering-pitfalls.md](./tui-rendering-pitfalls.md)。

本文档只收录「违反必出 bug」或「[MANDATORY]」级别的约束。通用工程规范（TS 禁 any 等）不在此重复，见项目根 [AGENTS.md](../../AGENTS.md)。本文档所载约束登记于 [docs/constraints.json](../constraints.json)（架构约束登记 SSOT）。

---

## 目录分组与 role 字段 [MANDATORY]

`extensions/` 下的包按**职责**分两组，目录位置、package.json 元数据、builtin 清单三者必须一致（`scripts/check-extension-dependencies.mjs` 校验，preflight/CI 拦截）：

| 分组 | 目录 | role 字段值 | 语义 | 与 mandatory 清单关系 |
|------|------|------------|------|---------------------|
| taiji 集成 | `extensions/taiji/` | `"taiji"` | 契约两端在 taiji 体系内，离开 taiji 无功能（如 msg-id 映射、system prompt 注入） | **必须在** `mandatory-extensions.json`（随应用打包） |
| 独立通用 | `extensions/universal/` | `"universal"` | 功能自足，独立 pi 用户可单独安装（如 goal、todo、structured-output） | 可在（builtin 打包的通用工具）可不在（npm 独立发布） |

约束：

1. 每个包的 `package.json` 必须声明 `"taiji": { "role": "taiji" | "universal" }`，且与所在分组目录一致；
2. `extensions/` 一层禁止放 extension 包（`shared/` 共享库与 `tsconfig.json` 除外）；
3. 判断标准是「离开 taiji 是否仍有功能」，不是「是否随应用打包」——goal/todo 等通用工具虽在 mandatory 清单随应用打包，但归 `universal/`；
4. 新建/移动包时同步更新：分组目录 + role 字段 + `extension-dependencies.json`（含 directory 路径）+ 根 AGENTS.md 分组列举；
5. **新增分组**（新开 `extensions/<group>/` 目录）时需同步登记分组名的代码点：`pnpm-workspace.yaml` glob、`scripts/check-extension-dependencies.mjs` 的 `GROUPS`、`scripts/bundle-extensions.mjs` 的 `srcDirFor`、`.agents/skills/dev-link/dev-link-lib.sh`（skill 自包含，无法共享常量）。其余消费点已 group 无关（runtime `extension-resolver.ts` 扫一层目录、pre-commit 2c/2d 模式不列组名），漏改时结构检查会拦截 role 不一致。

## 运行环境

- 扩展在 Pi 进程内执行，**不是独立进程**
- 同一进程可能有多个 session。模块级 `let` 变量会被所有 session 共享，必须用闭包或 `session_start` 重建
- 扩展不能依赖 fs 之外的 Node.js 原生模块（网络、child_process 等由 Pi 核心控制）。已知例外：
  - `@zhushanwen/pi-subagent-workflow` 走单执行链——SubprocessAgentRunner 委托 SubagentService.executeAndAwait（`executeAndAwait` → `runSpawn` → `spawn("pi", ["--mode","json"])` 子进程，进程隔离），`session-runner.runSpawn` 是**唯一**的 Pi 子进程 spawn 点（ADR-030 决策 2）
  - `@zhushanwen/pi-base-tools`（enhance 子域）的 bash 后台任务 spawn：`detached: true` 子进程 + per-session registry 目录 + 模块级轮询器单例判活（任务生命周期绑定 pi 进程而非 session——D7/D17 裁决见包内源码注释，原设计文档 base-tool-enhance.md 已删除，git 可追溯）
  - `@zhushanwen/pi-provider`（quota-watch 子域）的守望 CLI spawn：`detached: true` 子进程执行扩展自带的 quota-watch CLI 产物，`stdio: ['pipe', logFd, logFd]`（stdout/stderr 落 watch.log、stdin 开管道作宿主死亡判据），child 与 stdin 句柄均 `unref`（宿主退得干净、管道保持打开）。等待循环全在子进程内，扩展进程零定时器（ADR-0190）；宿主死亡后由 stdin 流结束触发子进程无宿主收尾，结果经会话启动对账补送。watch.log 为追加型日志，扩展在每次起守望追加打开前按尺寸上限轮转：超过 2 MiB（`WATCH_LOG_MAX_BYTES`，extensions/universal/provider-aggregation `src/quota-watch/quota-watch-constants.ts`）即 rename 为 `watch.log.old`（覆盖上一份，单文件保留最近历史）——跨多次守望的累计日志有界（watch.log + .old ≤ 2×上限 + 单次守望追加量）
  - `execFileSync("git", ...)` 等只读子进程调用可使用 child_process
  - 引擎抽象（subagent-engine-abstraction.md，2026-08-25；已删除，git 可追溯）曾新增使用点：zcode launcher 的引擎 CLI `spawn`、引擎/执行器探针的 `execFile`、zcode reader 的 `node:sqlite` 动态 import。注意 ADR-030「唯一 spawn 点」字面只约束 **Pi 子进程**（subagent 执行链）的 spawn，非 pi 引擎的进程调用与原生模块使用不在该决策约束范围内。（终态更新：zcode 引擎已迁独立包 `packages/zcode-subagent-cli`，只走 app-server RPC 常驻子进程、不走 CLI spawn；zcode reader 的 `node:sqlite` 直读已随读链外移迁入引擎进程）
- 旧包 `pi-workflow`/`pi-subagents` 的双 spawn 路径已废弃（见 [pi-ext-030](./adr/pi-ext-030-subagents-workflow-merge.md)）；旧包 `pi-subagents` 曾用的进程内 `createAgentSession()` 路径已回退为 spawn（进程隔离优先，见 pi-ext-030 决策记录）

## 资源自包含

扩展的文件分为两类，路径策略不同：

**资源文件**（扩展自带、随 npm 分发的脚本/配置）：
- 必须放在扩展自己的目录内（如 `scripts/`、`data/`），禁止引用扩展目录外的绝对路径
- 代码中通过 `import.meta.dirname`（ESM）或 `__dirname`（CJS）定位扩展内资源
- `package.json` 的 `files` 字段必须包含所有资源文件（`.py`、`.sh`、`.json` 等），确保 `npm pack` 后完整可用

**运行时数据文件**（扩展运行时产出的报告/缓存等）：
- 使用 Pi 平台约定路径 `homedir() + '.pi/agent/<用途>/'`
- 不纳入 npm 包，不随扩展分发

目标：用户 `pi install <extension>` 后直接可用，无需额外下载或配置外部资源。

## 决策记录与设计文档归属 [MANDATORY]

扩展包内**不做**决策记录或长期设计文档的第二份源头：

- 体系级决策（跨包生效、影响进程拓扑或协议语义）→ 项目级 [docs/adr/decisions.md](../adr/decisions.md)，编号沿用该文件规则。
- 包内实现细节的设计 → [docs/architecture/](../architecture/)（现行文档族）或包内 README/源码注释。
- 包内 `docs/adr/`、包内 `docs/design/` 一类的历史档案族不再新建、不再回填；已失效的按根 AGENTS.md 的「历史档案不回填不新建」纪律删除（git 可追溯）。

依据：2026-09-29 §2.8 裁决（包内 3 个 ADR + 13 个设计文档与项目级 SSOT 并存，决策与设计位置无单一规则）；本规则即该条的防复发约束。

## Session 隔离（进程内层面）

- 状态必须存储在 `session_start` 重建的闭包变量或 `ctx.sessionManager` entries 中
- `todo` 扩展历史上的模块级 `let todos` 反例已重构为工厂闭包状态（`createTodoSessionState()` + session_start 回放最后一条 todo toolResult 重建），不再是已知违反

> 注意：这是 **extension 进程内**的 session 隔离，与 taiji 前端的 per-session Map 分区（AGENTS.md §7）是不同层面。前者防 extension 模块级变量被多 session 共享，后者防 Vue 组件状态串台。

## 状态持久化

- 用 `pi.appendEntry(type, data)` 写入，`ctx.sessionManager.getEntries()` 读取
- 自行实现 GC（splice 旧 entries），防止长 session 中 entries 无限积累
- `deserializeState` 必须向后兼容旧格式（字段缺失时给默认值）

## Tool 设计

### `parameters` 顶层必须是 `Type.Object`（OpenAI 兼容性）[MANDATORY]

`pi.registerTool({ parameters, ... })` 的 `parameters` 序列化后顶层必须含 `type:"object"`。OpenAI function calling 规范要求 parameters 顶层是 object，**禁止**顶层 `Type.Union`/`Type.Intersect`/`Type.Composite`（序列化为 `anyOf`/`allOf`，无 type）、`Type.Array`（序列化为 `type:"array"`）。违反会导致严格 OpenAI 兼容网关 400 拒绝整个会话启动。

参数用 typebox `Type.Object()` + `StringEnum()` 定义 schema。

**多 action tool 标准范式**（参考 `extensions/universal/goal/src/scheduler/tool.ts` 的 `ScheduleControlParams`）：

1. **运行时 schema**：扁平 `Type.Object`，`action` 字段用 `Type.Union([Type.Literal(...)])`（字段级，等价 enum，序列化为嵌套 anyOf 合规），各分支字段全部 `Type.Optional`；
2. **类型层**：用 `Static<typeof Schema>` 派生扁平类型（单一来源，禁止手工另写 discriminated union——会导致类型与 schema 两处同步漂移，且双形陷阱检测需跨分支访问字段，严格 union 下编译报错）；
3. **运行时校验**：handler 按 `action` 分枝校验必填字段存在 + 非空串（错误消息内嵌正确调用示例）；
4. `additionalProperties: false` 保留。

分支语义隔离从 schema 层降级为运行时 handler 校验——这是兼容 OpenAI 规范的必要代价。pre-commit 脚本 `.githooks/check_tool_schema.py` 强制拦截顶层非 Object schema（`SKIP_TOOL_SCHEMA_CHECK=1` 可跳过，仅限紧急）。设计背景见 [tool-schema-openai-compat.md](./tool-schema-openai-compat.md)。

- `execute` 返回 `{ content: [...], details: {...} }` 结构
- `details` 是 renderResult 的数据来源，不要依赖 content 文本解析
- 错误处理采用 **throw 范式**（统一 throw 约定保持；与 pi@1.0.0 实装一致：`AgentToolResult` 已声明 `isError?: boolean`〔pi-agent-core `dist/types.d.ts:386`〕，`dist/agent-loop.js` `executePreparedToolCall` 正常返回按 `isError: result.isError === true` 尊重返回值标记〔`:579`〕、`execute` 抛出时由 pi 外层 catch 统一转 `isError: true` 的 error tool result〔`:581-588`〕，两版语义等价，不构成错误标成功通道）——**内部实现函数与 `execute` 直接 `throw`，不要 catch 后在返回值里带 `isError: true`**（统一 throw 纪律：单一错误路径，错误消息格式统一受控；catch 后返回与 throw 语义等价，禁止双轨混用）；先例：session-reader `handler-utils.ts` err() + `index.ts` execute 不 catch 原样传播。唯一纪律：错误消息用 `err.message`（不含堆栈），禁止把 `err.stack` 拼进 content（堆栈外泄到 LLM 上下文/持久化记录）；同时禁止 `{ content: [{ text: "错误: ..." }] }` 不带失败标记的**错误成功模式**（调用方无法区分成功与失败——throw 范式下由 pi 置 isError 保证）

## Tool result details.summary 约定

`execute` 返回的 `details` 可携带可选的 `summary: string` 字段——一行英文收起态摘要，描述动作 + 数量/目标（如 `Added 4 todos (#1-#4)`、`Plan completed`）。消费方两处，文本必须同源：

1. **TUI**：`renderResult` 折叠分支（`options.expanded === false`）输出该 summary 一行（`new Text`，`theme.fg("dim")` / `theme.fg("muted")` 染色）；展开分支维持详细渲染不动。
2. **GUI（taiji）**：ToolRow 收起态 header 优先显示 `details.summary`（`packages/ui/src/features/chat/ToolRow.vue` 的 `detailsSummary` computed）；无 summary 时回落 input 参数派生摘要（command/path/pattern/query/code），两者皆无只显工具名。例外：edit/write 文件 chip（`argPath` 派生的 basename chip）优先于 `details.summary`——chip 是 edit/write 的既定升级形态（basename + diff 增删统计 + 点击打开文件详情），信息量高于通用摘要，不被自报摘要顶掉；当前 edit/write 为 pi builtin 不产 summary，base-tool-enhance 同名 override 只覆盖 bash，故该例外暂无生产者触达。

规则：

- summary 是纯文本单行（不含换行、不含 ANSI）；全量列表、路径详情等超长信息留展开态，不进 summary；
- 推导单点：用纯函数 `buildXxxSummary(params, details)` 统一推导，`execute` 构造 details 时写入，`renderResult` 折叠分支只读同一字段——禁止渲染侧另写一份文案；
- 历史 session 的旧 details 无 summary：读侧必须做 `typeof` 检查收窄，缺失时落回原全量渲染，不做数据迁移；
- 边缘/失败出口（错误恢复、取消）可不携带 summary，header 只显工具名，恢复动作全文留展开区。

## TUI 渲染

- `renderCall` 和 `renderResult` 返回 `new Text(string, 0, 0)`
- 颜色通过 `theme.fg("token", text)` 使用语义 token，不硬编码 ANSI
- 展开/折叠：`options.expanded` 控制显示详细程度
- **导航键规范**：自定义 TUI 组件的列表导航用方向键，经 pi-tui 的 `matchesKey(data,"up"|"down")` 识别——它覆盖全部方向键编码（legacy `\x1b[A`/`\x1b[B`、application-mode `\x1bOA`/`\x1bOB`、Kitty CSI u、modifyOtherKeys）。不要硬编码单一字节序列（会漏掉 application-mode/Kitty 终端，方向键直接失效）。禁止用 vim j/k 导航（与同组件内的 filter 文本输入冲突）。确认/取消多键位（Enter/Esc）走 `kb.matches` 以尊重用户键位，不受此限。

## 运行时环境区分（TUI 主进程 vs GUI 主进程 / taiji）

扩展需要在 TUI / GUI 两种主进程下走不同分支时（如 widget 内容源、sidecar 通道选择），用 `ctx.mode === "rpc"` 判断，**不要**用 `ctx.hasUI`。

| 字段 | TUI 主进程 | GUI 主进程（taiji）| subagent 子进程 |
|---|---|---|---|
| `ctx.mode` | `"tui"` | `"rpc"` | `"rpc"`（spawn 时 `--mode rpc`）|
| `ctx.hasUI` | `true` | `true` | `true` |

- `ctx` 来自 `session_start` 回调参数，永远是**当前进程**的 ctx。streamSink / widget 注入点的 ctx 是**主进程**的，跟子进程无关。
- spawn 子进程时传的 `--mode rpc` 决定子进程 stdout 格式，与主进程的 ctx.mode 独立。
- `hasUI` 在 TUI 和 RPC 都 true，不能区分。

**应用示例**（subagent-workflow W1 修复）：TUI 下禁用 streamSink 避免 raw LLM text 灌 widget；GUI 下启用（ctx.ui.setWidget → sidecar → chatStore）。

```typescript
streamSink: ctx.mode === "rpc"
  ? { setWidget: (key, lines) => ctx.ui.setWidget(key, lines) }
  : undefined,
```

`ExtensionMode` 字面量（4 个值：`"tui" | "rpc" | "json" | "print"`）。完整章节 + 进程边界见 [tui-rendering-pitfalls.md](./tui-rendering-pitfalls.md) 第四部分第 8 节。

> taiji 跨层排查（[docs/TROUBLESHOOTING.md](../TROUBLESHOOTING.md) 历史排查规则）常涉及 pi extension 行为——extension 的 `ctx.mode`、pi 私有协议（triggerTurn/deliverAs 等）是排查「主 agent 是否续跑」等跨层问题的前提知识。

## SDK 接口契约

凡调用 `pi.on(...)`、`pi.registerTool(...)`、`pi.registerCommand(...)`、读 `ctx.*` 的代码：

- **ExtensionHandler 签名是 `(event, ctx) => ...`（两个参数）**。`modelRegistry`/`cwd`/`ui`/`sessionManager` 在第二个参数 `ExtensionContext` 上，不在 event 上。核对时打开真实 SDK 的 `types.d.ts`
- 新增/修改 SDK 调用必须有契约测试覆盖（模板：`extensions/universal/subagent-workflow/src/execution/__tests__/sdk-contract.test.ts`）
- `registerTool` 的 schema 必填字段在所有执行模式下都必须真的必填；条件必填用 Optional + 运行时校验，避免 schema 与描述矛盾

> 本项目已将 `@earendil-works/pi-coding-agent` 作为根 devDependency 安装（真实 SDK 类型——版本不在文档写死，以根 `package.json` 为准并由 C-build-07 检查 `scripts/check-pi-sync.mjs` 跟随），不再使用类型桩。extensions 的 tsconfig 直接从 node_modules 解析 SDK 类型。

## Event handler 消息注入

event handler（如 `tool_execution_end`）中向 LLM 注入提示词/通知消息，**首选 `pi.sendMessage()` custom message 形态**（custom message 经 pi `convertToLlm` 无条件转 LLM user 消息——对 LLM 与 user message 无差别；`display` 可控、不伪装用户消息归属。语义登记 [pi-semantics.json](../pi-semantics.json) PS-43，锚 pi `dist/core/messages.js:89-96` case "custom"）。`pi.sendUserMessage()` 保留给承载真实用户视角语义的消息；提示词类内容伪装成用户消息的形态已在 2026-09-21 四包改造（smart-context/goal/structured-output/plan）中清除（决策登记 [ADR-0068](../adr/decisions.md)；改造设计原文已删除，git 可追溯）。两者都必须用 pi 通道，不能用 `ctx.sendUserMessage()`：

| API | ctx (ExtensionContext) | pi (ExtensionAPI) |
|-----|----------------------|-------------------|
| sendUserMessage / sendMessage | 仅 ExtensionCommandContext（command handler 内可用） | 任何位置 |
| sessionManager / signal / cwd | ✅ | ❌ |

`tool_execution_end` 事件字段是 `{ toolCallId, toolName, result, isError }`——**没有 `args`**（输入参数只在 `tool_execution_start` / `tool_execution_update` 事件上，字段名是 `args` 不是 `input`），结果是 `result`（不是 `content`/`details`）。

投递时机 `deliverAs` 两模式（`sendMessage` 与 `sendUserMessage` 同语义；`sendMessage` 另有 `triggerTurn` 控制非 streaming 时是否开轮——不设则只 append 不开轮，消息成死文，见下方静默注入段）：

| 模式 | 行为 |
|------|------|
| `"steer"` | 当前 turn 完成后、下一个 LLM 调用前投递（需要 AI 立即处理用这个） |
| `"followUp"` | 等 agent 完全空闲后投递 |

`"nextTurn"`（队列到下一个用户 prompt）只属于 `pi.sendMessage()` 的 `deliverAs`，`sendUserMessage` 不支持。

**`nextTurn` 只允许承载「已发生、不会因后续状态变化而失真」的一次性事实**[MANDATORY]——队列要等用户下一条 prompt 才 drain，中间可能隔着压缩、模型切换、上下文回退，触发时成立的判断到投递时可能已经是假话（2026-11-29 实测：23:10 触发的「已越阈值」在 04:25 才送达，而期间的手动压缩早已把用量从 613.5K 降到 235.9K）。常驻状态类内容（「到阈值了」「当前模型不可用」「已越过窗口触线」这类）的正确形态是**触发时只记 pending、在 `before_agent_start` 投递点用实时事实复核，不成立即丢弃**（`pi.on('before_agent_start', () => ({ message: {...} }))` 返回的 message 挂本轮 prompt，display:false 不进对话流；同款先例 = @zhushanwen/pi-goal（todo 子扩展）的 todo-context）。给**用户**看的状态播报则必须触发即达（`{triggerTurn:false}` 无 deliverAs），不得进任何队列。判据与登记处见 [system-notices 登记表](../../packages/extension-protocol/src/system-notices/registry.ts) 文件头（`scripts/check-system-notice-contract.mjs` 在 pre-commit 拦违规）。

**静默注入（注入但不唤醒）**：`pi.sendMessage({ customType, content, display: false }, { triggerTurn: false })` —— agent 空闲时只 append 到会话态（进下一轮 LLM 上下文）而**不触发新 turn**；`display:false` 使其不进对话流（`custom_message` entry 由前端 display 过滤隐藏）。适用「信息应进上下文但不该打断、也不该自己产生一轮 LLM 请求」的场景。注意 `sendUserMessage` **恒触发一轮**（pi 语义：Always triggers a turn）——挂在 `agent_settled`（agent 已空闲）上的提醒类注入若用它，等于用户收工后还被强行唤醒烧一整轮全量上下文（先例事故：@zhushanwen/pi-smart-context 越档提醒，2026-09-19 修复改用本形态）。

**消息注入不触发 skill 命令**：`pi.sendUserMessage("/skill-name")` 只是普通用户消息文本，不会触发 skill 机制（skill 由命令系统解析）。正确做法：把期望行为直接写进消息内容（如 `Run fix_whitespace.py --fix <file>, then retry the edit`），不依赖 skill 命令。

**防循环**：注入的 steer 消息可能触发新的同类事件，hook 逻辑必须幂等或去重，否则 hook → 消息 → 新事件 → hook 无限循环。

**可靠性分级（结果语义 vs 交互注入）[MANDATORY]**：event handler 里发消息必须先分清两类语义——

- **结果语义通知**（subagent 完成、scheduler 触发、未来 webhook 等终态/结果类）：**必须走确认式送达**——经 `extensions/universal/notify/src/delivery-port` 的 `port.deliver`（受理前投递日志落 session entry + 幂等键 + details-id 送达凭据 + session_start 差集重放，at-least-once；文本投递路径经 session-delivery 内核）；**禁止**依赖 steer/nextTurn/followUp 内存队列的 at-most-once 投递（消费窗极窄，基线事故十余次完成仅送达 1 次）。约束登记 [docs/constraints.json](../constraints.json) C-ext-19，机器检查 `check_subagent_channels.py`（pre-commit + CI）。
- **交互式注入**（非结果语义：实时 steer 用户意图、followUp 续推）：上表 deliverAs 两模式照常适用，不在禁令内——禁令对象是「结果语义的一次性通知」，不是交互式 steer。

## 模型引用解析 [MANDATORY]

扩展域内任何「字符串 → 模型身份」的转换（用户输入、配置、workflow 参数里的模型名），只允许经 `assertCanonicalModelRef` 全等裁决（模块路径 `packages/subagent-core/src/shared/model-ref.ts`，已随执行域从 subagent-workflow 抽包迁移；其余扩展复用该模块或同等全等裁决实现）——**禁止裸串拼 `--model`、禁止本地 find/includes 式模糊匹配**。

- **原因**：pi CLI 的 `--model` 是 pattern 非精确 ID（toLowerCase 相等 → canonical 双命中判歧义作废 → contains 模糊 → localeCompare 取最大，PS-01；机器登记 [docs/pi-semantics.json](../pi-semantics.json)）——「扩展层校验通过」不代表「子进程按此名执行」，models-store 刷新引入大小写家族条目后被静默换模 429（2026-08-27 事故 A）
- **检查**：`check_subagent_channels.py` 拦截白名单外的 `"--model"` 字面量（pre-commit + CI，行级豁免须给职责定性注释）；全等裁决不通过时 start 同步期拒单并给纠错候选
- **约束登记**：[docs/constraints.json](../constraints.json) C-ext-19；能力档位同理由 C-pi-12 禁本地推断（只消费注册表下发的 supportedLevels）

## 注册表注入白名单 [MANDATORY]

扩展需要模型一律查 pi 注册表（pi 进程内的模型视图唯一事实源）；**查不到 = 配置缺口，指引用户写 `models.json`**（pi 自己会把 `models.json` 叠在内置 provider 定义上），**禁止自行注入或静默降级扩大化**。

- **原因**：pi 的 extension 层是**映射替换**语义（`provider-composer.js` 的 `applyExtension` 走 `config.models.map`）——一旦注册带 `models`，该清单就是 provider 的最终可见集合，`models.json` 的同名 provider 自定义模型被整体挤出。2026-12-13 前的「目录投喂」正是这个形态：taiji 目录缓存经 provider-live-sync 注入补投上游新模型，代价是用户给内置 provider 手写的自定义模型在运行中会话里切不过去（刷新重读 models.json 后仍被替换，`Model not found`）。该通道已删除——pi 自身的内置 provider 由 `withRemoteCatalog` 合并 pi.dev 目录（RPC 模式启动后台刷新并落盘 `models-store.json`），补投是重复实现
- **现行白名单**（`registerProvider` / `registerNativeProvider` / `registerVirtualModel` 调用点）：provider-live-sync 的实例桥（注册 taiji 的 provider 实例：凭据 / 实例 id / 模型启停）与 provider-aggregation 的路由虚拟模型（`aggregation` 命名空间执行入口，非可见性投喂）
- **检查**：`check_register_allowlist.py` 拦截白名单外的注入调用点（pre-commit，包粒度白名单常量见脚本、测试目录排除）
- **消费侧静默失败的基本盘**：扩展域解析失败统一 warn 日志，且 taiji 托管环境恒落盘（`TAIJI_AGENT_EXT_LOG=1`）——查不到模型时留痕可查，不靠 UI 提示
- **约束登记**：[docs/constraints.json](../constraints.json) C-ext-32

## 命令/技能获取 [MANDATORY]

扩展域内任何「发现可执行 skill / 校验技能可用」一律走 `exec-skills`（W3 起收编为 `extensions/universal/goal/src/plan/exec-skills/`，原 `@zhushanwen/pi-exec-skills` 共享包）：`detectExecSkills` 自研扫描直读磁盘 = **发现**（表单列出可用技能，技能热装即时可见，无 reload 滞后）；`resolveSkills` = **执行门禁**（pi 注册表 `pi.getCommands()` 过滤 `source === "skill"` 确认 pi 实际认得，注入前把关）——扫描与门禁两段消费语义闭环，**禁止各扩展自扫 skill 目录或直用 pi 注册表快照形成第二实现**。

- **原因**：`pi.getCommands()` 返回 resource loader 的启动加载集（reload 才刷新的滞后快照）——发现范围用它会让新装技能不可见；执行侧它才是权威（快照滞后只造成「刚装技能本 turn 门禁拒绝」，重试即过）
- **检查**：依赖登记方向经 `check-extension-dependencies.mjs` 双向校验——包 package.json dependencies/peerDependencies 声明的 `@zhushanwen/*` / `@taiji/*` 包未登记进 extension-dependencies.json 该条目 dependsOn 即红（漏登记，含 shared 库条目存在性），dependsOn 引用的 workspace 内包无法解析同样即红（悬空引用）；pi bump 的目录/overrides 语义漂移由共享包对拍测试兜住（[docs/pi-semantics.json](../pi-semantics.json) PS-67 探针）
- **约束登记**：[docs/constraints.json](../constraints.json) C-ext-30

## 扩展安装红线 [强制]

**所有扩展必须通过 npm 包（`pi install`）加载，禁止通过本地目录（`~/.pi/agent/extensions/`）加载，dev 环境测试除外。**

> **builtin 打包内置例外**：随 taiji 桌面分发的 `@zhushanwen/pi-*` 包经 esbuild bundle staged 到 `apps/electron/resources/extensions/` 随应用打包，由 runtime 经 `TAIJI_EXTENSION_PATHS` 注入加载，**不走 npm install**——数量与分组以 `packages/shared/src/mandatory-extensions.json` 为 SSOT。

| 方式 | 场景 | 是否允许 |
|------|------|----------|
| `pi install npm:@zhushanwen/pi-xxx` | 生产使用 | ✅ 唯一正确方式 |
| `~/.pi/agent/extensions/` 目录放置 | dev 环境调试 | ✅ 仅开发时 |
| `~/.pi/agent/extensions/` 目录放置 | 日常使用 | ❌ 禁止 |

**原因**：Pi 的包发现机制对 npm 包和本地目录走不同路径。npm 包通过 `collectPackageResources` → `readPiManifest` 发现，**必须**有 `pi` 字段才能加载。本地目录有 `index.ts` fallback 所以不报错，但这掩盖了 `pi` 字段缺失的问题，导致 npm 安装后扩展静默不加载。

**每个扩展 package.json 必须包含以下最小声明**：

```json
{
  "type": "module",
  "pi": {
    "extensions": ["./index.ts"]
  },
  "keywords": ["pi-package"]
}
```

**[强制]** `pi.extensions` 必须为 `["./index.ts"]`，禁止 `["./src/index.ts"]`。顶层 `index.ts` re-export `src/index.ts`，确保 Pi 扩展加载列表统一显示纯包名。

有 skills 目录的扩展还必须声明 `"pi.skills": ["./skills"]`。

### 配置 skill 约定 [强制]

凡 agent 可能需要协助配置/使用/排查的扩展，**必须**附带一个统一命名的 config skill，承载该扩展的配置/使用说明，让 agent 通过 pi 的 progressive disclosure（skill description 进 `<available_skills>`，正文按需 read）自动发现。

**触发条件**（任一命中）：
- 扩展读取磁盘配置文件（`<agentDir>/` 下的 .json 等）
- 扩展有命令交互 / 复杂存储机制（如 event sourcing），agent 可能需要协助使用或排查

**要求**：
- **命名**：`skills/<extension简名>-ext-config/SKILL.md`（如 `permission` → `permission-ext-config`、`scheduler` → `scheduler-ext-config`）
- **声明**：`package.json` 的 `pi.skills: ["./skills"]` + `files` 含 `"skills/"`（否则 npm publish 丢 skill）
- **frontmatter**：`name` = 目录名 + `description` 双引号含触发词（决定 agent 能否正确匹配 read）
- **内容**：
  - 有磁盘配置文件 → 配置路径（getAgentDir 派生）+ schema + 默认值 + 配置示例
  - 无配置文件但有命令交互/复杂存储 → 使用方式 + 存储机制（不硬套配置 schema 模板）

**范例**：`extensions/universal/{rename-session,permission,scheduler}/skills/*-ext-config/`

### 配置路径约定 [强制]

扩展的磁盘配置文件有两个合法配置面：**用户全局**（默认）放 `<agentDir>/config/<extension简名>-ext-config.json`；**项目级**（按需启用）放 `<项目根>/configs/`，见本节末「项目级配置」。

- **命名 = `<extension简名>-ext-config.json`**（从 extension 名直接推导）：`permission-ext-config.json` / `scheduler-ext-config.json` / `rename-session-ext-config.json`
  - 后缀 `-ext-config` 与 config skill 名 `<简名>-ext-config` 对齐：skill（SKILL.md 指导文档）与它指导的配置文件（.json 数据）同名配对，agent 按 skill 名即可定位到配置文件，反之亦然
  - 禁止语义名（`model-policy.json`）、无后缀简写（`permission.json`）与 `<名>-config.json`（`permission-config.json`）——统一经 `@zhushanwen/pi-ext-kit/config` 的 `getConfigPath(pkgName)` 生成路径，调用方不自拼文件名
- `<agentDir>` = pi 的 `getAgentDir()`（`PI_CODING_AGENT_DIR` 覆盖，默认 `~/.pi/agent`；taiji 隔离环境 `~/.taiji/agent`）
- shared 库（如 quota-providers）的领域数据文件（providers.json / secrets.json / quota-cache.json）也放 `config/`，可用领域名（非包名）
- 目录形态的配置（如 plan-templates/）不在此约定内

**项目级配置（第二配置面，按需启用）**：语义随项目分发、由项目作者（非扩展安装者）维护的配置放项目面，路径形态 `<项目根>/configs/<extension简名>-ext-config.json`。项目根 = 从命令 cwd 向上定位的首个含 `pnpm-workspace.yaml` 或 `.git` 的祖先目录（`.git` 为文件（bare worktree 形态）或目录均算）。先例：`configs/base-tool-enhance.json`（base-tool-enhance 项目级 force-background 白名单；该先例文件名取包简名，无 `-ext-config` 后缀，后续扩展按标准形态命名）。约束：

- **追加-only 信任边界 [强制]**：项目级文件只允许承载安全追加的数据条目（如白名单模式数组），禁止任何开关键——加载器不得从项目文件读开关，项目文件不得关闭内置行为或放宽限制；全部开关仍由用户全局配置唯一裁决
- **与用户全局面的分工**：用户全局面持全部开关与个人偏好；项目面只承载「该项目特有、随仓库分发」的数据条目；两文件并存时的合并语义由各扩展定义并写入其 config skill（base-tool-enhance 合并序 = 内置 → 项目级 → 用户全局）
- 项目面文件缺失 = 合法常态（可选配置，静默跳过）；项目文件损坏只降级项目面自身，不得波及用户全局配置的读取

**历史路径迁移（session_start 运行时迁移，过渡性——一个 major 后去除）**：

- **迁移机制**：extension 在 `session_start` hook 里做**幂等一次性迁移**（模块级 once flag 防同进程重复触发）。运行时迁移**不是**双读 fallback——迁移完成后运行时只读新路径，session_start 只是触发迁移的时机
- **为何用 session_start 而非安装时迁移**：session_start hook 在 pi 进程内运行，**跨原生 pi + taiji 统一生效**（taiji 启 pi 子进程时同样触发），不依赖包管理器是否执行 lifecycle 脚本。pi 无 install-time/first-load 钩子（pi 的 `readPiManifest` 只读 extensions/themes/skills/prompts，不认自定义字段），session_start 是最可靠的统一迁移时机
- **过渡性标记 [强制]**：迁移 hook 是为平滑老用户升级而设的**过渡机制，不是永久逻辑**。每个迁移 hook 必须在代码注释里标注：
  - `Added in v<X.Y.Z>`（加入此 hook 的版本）
  - `Remove after v<N>.0.0`（计划去除版本 = 加入版本的下一个个 major release 之后；到达时必须删除迁移 hook——老用户已充分迁移，新用户不存在旧路径）
- **幂等要求**（迁移逻辑复用 `@zhushanwen/pi-ext-kit/config` 的 `migrateLegacyConfig` 工具）：
  - 旧路径不存在 → noop
  - 旧路径存在 + 新路径不存在 → `renameSync`（同盘原子搬移）
  - 旧路径存在 + 新路径已存在 → **删除旧文件**（新的是当前配置，旧的是残留副本；pi 运行时只读新路径，保留旧只制造 warn 噪音）
  - 失败 → warn 不抛错（best-effort，下次启动重试）
- **已废弃机制（禁止再用）**：`scripts/migrate-config.mjs` / `package.json#scripts.postinstall` / `pi.migrate` 字段是早期「安装时迁移」方案，已被 session_start 取代：
  - `postinstall` 在 pnpm workspace install（开发环境）会误触发，动开发者真实 `~/.pi/agent`
  - `pi.migrate` 是 taiji runtime 私有字段，pi 原生不认（对原生 pi 用户无效）
  - session_start 无此副作用，统一覆盖两环境
- **升级场景自洽**：旧版本代码读旧路径、新版本代码读新路径 + session_start hook 迁移，任何版本运行时都不双读

**已收敛清单**（2026-08，session_start hook 迁移，随包发布）：

| 包 | 旧路径 | 新路径 |
|---|---|---|
| `pi-permission` | `<agentDir>/permission-config.json` | `<agentDir>/config/permission-ext-config.json` |
| `pi-rename-session` | 已合规 | `<agentDir>/config/rename-session-ext-config.json`（ext-kit/config 派生，无迁移脚本） |

#### 启动配置声明 [强制]

**新增配置侧必须二选一**：

- **package.json `taiji.startupConfig` 声明**（推荐，装好即就绪）：声明 `{ "path": "<相对 agentDir 的路径>", "content": { ...默认内容... } }`，宿主 runtime 启动序列统一 ensure（机制实现：`packages/runtime/src/services/extension-startup-config.ts`）——应用装好打开、一个 session 都没建时配置文件即存在、可发现、可手编
- **「不建文件 + load 侧缺失回落默认」形态**：extension 加载时文件不存在不报错，回落代码内默认值（如 subagent-workflow 改造前的形态）

**声明 content 必须与代码 DEFAULT 常量深相等**：package.json 手改漂移 / DEFAULT 常量变更未同步声明，都会导致「宿主首建内容 ≠ extension 回落内容」分叉。由各包守护测试 `src/__tests__/startup-config-declaration.test.ts`（subagent-workflow 并簇在 `src/__tests__/wave0-package-structure.test.ts` 的「startupConfig 声明守护」段）锁死——改任一侧必须同步另一侧，否则测试红。

**已存在文件一律跳过，绝不覆盖**（用户配置神圣）：ensure 仅在目标文件不存在时首建（2 空格缩进 + 尾换行 + 0600）；含用户改过/改坏的文件——坏文件的回落是各 extension load 侧 normalize 的职责，不是本机制职责。

**内容由代码派生的声明不适用本机制**：如 engines.json（来自 registry `listEngines()` 运行时枚举）走各自的双层机制（`taiji.subagentEngines` 静态声明兜底 + extension 工厂体到场覆写权威版），不迁入 startupConfig。一次性语义 marker（如 auto-rename-enabled）同理不适用——无脑 ensure 会把用户显式关闭的开关重新建回来。

## Extension 依赖管理 [MANDATORY]

所有 extension 之间的依赖关系必须在项目根的 `extension-dependencies.json` 中声明。新增、修改、删除 extension 时必须同步更新此文件。

**数据文件**：
- `extension-dependencies.json` — 依赖关系数据（source of truth，项目根）
- `extension-dependencies.schema.json` — JSON Schema 校验

**依赖类型**：

| 类型 | 标识 | 含义 | 在 package.json 中体现 |
|------|------|------|----------------------|
| **runtime** | `"runtime"` | 运行时需要对方 extension 已安装，但代码层面不 import | 不体现（通过 pi 自动加载 extension） |
| **package** | `"package"` | npm 包级别依赖，代码中直接 import 对方的模块 | 必须在 `dependencies` 或 `peerDependencies` 中声明 |
| **optional** | `"optional"` | 功能增强，缺失时降级运行 | 在 `peerDependencies` + `peerDependenciesMeta.optional: true` 中声明 |

**校验**：`npx ajv-cli validate -s extension-dependencies.schema.json -d extension-dependencies.json`

### Peer 版本联动：SW 精确依赖 pi-base-tools [强制]

`@zhushanwen/pi-subagent-workflow`（SW）对 `@zhushanwen/pi-base-tools`（structured-output 随 W7 并入的合并包）的 peer 依赖是**精确版本**（开发态 `workspace:*`，`pnpm publish` 时解析为无范围的精确版本号，如 `5.0.2`）——不是 `^` 范围。

**因此 pi-base-tools 单独 bump 必须同步重发 SW**：npm 7+ 默认自动安装 peerDependencies 并严格解析——pi-base-tools 发了新版本而 SW 未重发时，用户环境装新 SO + 旧 SW 会因旧 SW 的 peer 声明仍锁旧精确版本而报 ERESOLVE（装不上/需 --legacy-peer-deps 强装）。两包语义上本就同进退：`PI_WORKFLOW_SCHEMA` env 隐式契约 + 256KiB 上限由跨包契约测试锁字节相等（原裁决记录 structured-output-redesign.md §7 补记 C——已删除，git 可追溯），一端演进而另一端不跟即静默断桥。

**一般化规则**：凡 peerDependencies 引用兄弟 extension 包（而非 `@earendil-works/pi-*` 上游）且发布态为精确版本的，被依赖包任何 bump 都必须同 PR/同批重发依赖包；只 bump 一端时 changeset 必须显式说明另一端为何可以不跟（如确无契约范围变更）。

> 决策追溯：初始裁决记录 pi-ext-019（已压缩，见 [adr/archive-digest.md](./adr/archive-digest.md)；structured-output-redesign §7 补记 C 同为 git 历史可追溯）。

### 跨包隐式契约：permission 旧名展开表 ↔ subagent-workflow 工具注册名 [强制]

`permission` 扩展的旧工具名迁移表 `LEGACY_TOOL_NAME_EXPANSION`（extensions/universal/permission/src/rules/legacy-tool-names.ts）硬编码展开 `subagent` → `subagent_start`/`subagent_manage`/`subagent_message`、`workflow` → `workflow_run`/`workflow_control`、`subagents` → `subagent_batch`（2026-10-23 批量工具改名；`subagent_batch` 本身已随 M3 退役——存量展开目标不再有对应注册名，失配形态同下文漂移警示，新迁移表条目须指向在役工具名）——展开目标名与 subagent-workflow 的工具注册名互为跨包隐式契约，两包间无 import 依赖，漂移不产生任何编译/加载报错。

**因此 subagent-workflow 工具再拆分/改名时必须同步该展开表**：用户权限规则按工具名精确匹配并持久化落盘，展开表与注册名失配时失配后果 = 旧名 deny 规则静默退化成 ask/AI 分类（无报错）。同步 = 被拆/改名的现行注册名进旧名 key、拆分/改名后的新注册名进展开目标。

### 跨包隐式契约：subagent-core 恢复指引字符串 ↔ subagent-workflow 工具注册名 [强制]

`packages/subagent-core` 的 message 域边界拒绝文案（`src/execution/assembly/subagent-actions-core.ts` 的 messageHandler workflow-origin 分支）与嵌套连带关闭 warn 文案（`src/execution/service/subagent-lifecycle.ts` 的 disposeAllRecords）以字面量指名 subagent-workflow 的工具注册名（现行：`subagent_manage action:'list' includeWorkflow:true` 查询 + `workflow_run` 重跑指引；原 `subagent_batch` 批量重派已随该工具退役改写，M3）——模型在收到拒绝后按该指引调用工具，指名的注册名与 subagent-workflow 的实际注册名互为跨包隐式契约，两包间无 import 依赖，漂移不产生任何编译/加载报错，失配后果 = 模型按指引调用不存在的工具（恢复路径断裂）。恢复指引字符串被单元测试（`subagent-actions-core.test.ts` 逐字 toContain）联锁。

**因此 subagent-workflow 批量/管理工具再拆分/改名时必须同批同步四处**：① subagent-actions-core.ts 生产文案；② subagent-lifecycle.ts 运行时文案；③ subagent-actions-core.test.ts 逐字断言；④ e2e REJECT_REDIPATCH_SNIPPET 常量及同文件引用该文案的注释（断言消费生产文案，须逐字对齐）。

## 禁止使用已废弃的 Pi SDK namespace [MANDATORY]

**唯一正确的 namespace**：`@earendil-works/pi-*`（`pi-coding-agent`、`pi-tui`、`pi-ai`、`pi-agent-core` 四个包）。

**禁止使用**：`@mariozechner/pi-*` 已被 Pi 团队重命名并被 npmjs 标记为 deprecated。仓库内任何位置（`.ts`、`.json`、`.d.ts`、vitest.config.ts、tsconfig.json）出现这个旧 namespace：

- 会让 `pnpm install` 报 deprecation warning，污染终端输出
- 让本地 monorepo 可能拉取 npm 上未迁移的旧版本
- 认知成本高——「为什么会有两个 namespace」

taiji 依赖 `@earendil-works/pi-coding-agent`，此约束对消费侧同样有效。

## 命名约定

- 扩展入口：`export default function xxxExtension(pi: ExtensionAPI)`
- 状态接口：`XxxRuntimeState`
- 工具参数：`XxxParams`（typebox schema）
- 工具详情：`XxxDetails`（renderResult 数据）

## 行数上限

- 单文件不超过 1000 行。超过时按职责拆分到 `src/` 下
- 函数不超过 80 行

> 注意：这是 extensions 的约定（TS 源码），与 taiji 前端的约定（Vue template ≤400 / script ≤300）度量对象不同，各自 scope 合理。

## TypeScript 约定

- 禁止 `any`，用 `unknown` 或具体类型
- `(entry as any).customType` 这种模式改为类型检查函数
- `as never` / `as any` / `as unknown as T` 会绕过类型检查，`taste/no-unsafe-cast` 规则（extensions/ 专用）会 warn 标记。不可替代的断言必须有运行时 guard 或 SDK 契约测试兜底
- import 顺序：Node 内置 → npm 包 → 项目内部

## typebox 注意事项

本项目存在两个 typebox 包：`typebox`（v1.x，新版，SDK 使用）和 `@sinclair/typebox`（v0.34.x，经典版）。

- 当 extension 的 schema 直接传给 `registerTool` 的泛型约束时，**必须用 `typebox`**（与 SDK 一致），否则结构不兼容导致类型错误
- 仅在 extension 内部使用 schema（不传给 SDK 泛型）时，两个包均可，但建议统一用 `typebox`
