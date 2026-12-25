---
name: workflow-script-format
description: >-
  Reference for writing workflow JS scripts. Auto-loaded when writing or editing
  workflow scripts for Pi, or when using the workflow_run / workflow_control tools.
  Covers sandbox globals, agent/effect step envelopes, replay determinism, and
  workflow_run / workflow_control usage. Not for general coding, subagent dispatch
  configuration, or invoking an already-written workflow.
---

# Workflow Script Format

## 运行形态与 `@pi-meta` 前置契约

- 脚本是**单文件 JS 脚本体**，在 Worker 线程内以 `AsyncFunction` 执行：**直接写顶层 `await` 与顶层 `return`**，不要包一层未 `await` 的异步 IIFE（fire-and-forget 会让 run 提前结算）。`return` 的值必须可结构化克隆，正常 return 落 `status=completed`。
- `start` 前置校验（任一失败即拒，零落盘、无 `runId`）：`parseResourceMeta` 解析 meta → `checkScriptStatic` 静态检查 → `$ARGS` 纯 JSON 对象与 `parameters` JSON Schema 校验（AJV）→ 初始模型可用性校验。
- 顶部必须声明 `/* @pi-meta ... */` 块注释（YAML，不接受 `const meta`）：YAML 从下一行开始，结束符 `*/` 独占一行且位于列 0。
  - 必填：`name`（非空字符串，决定 run 展示名 `workflowName`）、`description`（字符串）、`phases`（数组，元素为字符串或 `{ title, detail? }`，可为 `[]`）。
  - 可选：`parameters`（JSON Schema 对象，仅按 JSON Schema 校验 `$ARGS`，不填默认值、不转换类型）、`when`、`notFor`、`usage`（字符串）。**不可混入 agent 专属键**（如 `tools`、`model`、`skills`），否则 meta 解析直接失败。
  - 双引号 YAML 字符串里的正则反斜杠要写双份（如 `"^batch\\d+$"`，或改用单引号 `'^batch\d+$'`）。文件名 `<stem>.js` 用于资源发现与去重。

## 沙箱：允许的 facade 与禁令
Worker 只向脚本注入以下 **10 个 facade 形参**（`$ARGS`/`$CTX` 深冻结，对象型只读 facade 已冻结；另有标准 JS 内建对象与转发到 `log` 的 `console.log/info/warn/error`）：

| 标识符 | 契约 |
|---|---|
| `$ARGS` | `workflow_run.args` 深冻结对象（已按 `@pi-meta.parameters` 校验） |
| `$CTX` | 首帧冻结上下文 `{ runId: string, createdAt: number, workspace: string }`（`createdAt` 为 epoch 毫秒） |
| `agent(opts)` | 派发一个子代理步骤，返回 `Promise<StepOutcomeEnvelope>` |
| `effect(name, input)` | 调用一个宿主注册 effect 步骤，返回 `Promise<StepOutcomeEnvelope>` |
| `phase(name)` | 设置后续步骤的 `phase` 标签（只写入后续 `step.started.phase`，自身不产生 run log 事件） |
| `log(...args)` | 诊断日志（空格拼接、不截断、不入权威 run log，仅转宿主日志设施） |
| `signal` | run 的 `AbortSignal`；stop/discard 触发 abort，在途与新步骤调用以 `{ code: "aborted", ... }` 失败信封结算 |
| `fs` | **只读**文件 facade：`readFileSync`/`readdirSync`/`statSync`/`lstatSync`/`existsSync`/`accessSync`/`realpathSync`/`readlinkSync`/`createReadStream`/对应回调式读方法 + `fs.promises` 只读子集 |
| `os` | 只读系统信息方法（`homedir`/`tmpdir`/`platform` 等）与 `EOL` |
| `path` | 路径纯函数模块（含 `posix`/`win32`） |

- **静态检查硬拒**（`invalid_script`，reason=`static_check_failed`）：时钟（`Date.now`、`new Date()`、`Date()`、`performance.now`/`timeOrigin`）、随机（`Math.random`、`crypto.random*`、`crypto.getRandomValues`）、动态 `import()`、`process` 通道、`require`/`createRequire`/`module.require`、写盘/进程执行类 API（`fs.writeFile*`/`appendFile*`/`mkdir*`/`rename*`/`rm*`/`unlink*`、`child_process.*`/`exec*`/`spawn*`、`Bun.write`、`Deno.writeTextFile` 等，报 `effect_required`）。外部写与命令执行必须改用 `effect()`。
- **语法与运行时边界**：脚本体内禁止 `import`/`export` 语句（`AsyncFunction` 体语法错误，worker 直接失败退出）；`globalThis.require` 被替换为抛错函数（`sandbox_require_forbidden`），`process` 被移除。`fs` facade 上没有写方法；`parallel`、`pipeline`、`$WORKSPACE`、`$BUDGET`、`branch` 等标识符均**不存在**。并发用原生 `Promise.all([...])`，条件分支用普通 `if`/循环。
- 脚本内读文件建议显式拼绝对路径（`fs.readFileSync(path.resolve($CTX.workspace, rel), 'utf8')`）；`effect` 的相对路径参数由宿主按 `$CTX.workspace` 解析。

## 步骤契约：`agent` 与 `effect` 恒返回信封

`agent()` 与 `effect()` **都不因步骤失败而 reject**，统一 resolve `StepOutcomeEnvelope`（TS 精确形状）：`{ ok: true; value: unknown; rawText: string }` 或 `{ ok: false; error: { code: string; message: string } }`。`value` 为 `undefined` 时规范为 `null`。

- 信封里**没有** `usage` / `durationMs` / `subagentId`（它们在 run log 的 `step.settled` 事件字段上）。`agent` 的 `rawText` 是子代理最终文本；`effect` 返回字符串时 `rawText` 即该字符串本身，其余为 JSON 文本。
- **必须检查 `res.ok`**：参数错误（`invalid_step_opts`）、未知 effect（`unknown_effect`，在 `step.started` 前拦截、不占步骤号）、模型不可用（`model_unavailable`）、派发/effect 执行失败、abort 都是 `ok:false` 信封；忽略失败并正常 `return` 会把 run 结算成 `completed`。需要 fail-fast 时 `throw new Error(...)`（脚本顶层 throw 使 run 落终态 `failed`，不可 resume）。

### `agent(opts)` 参数（只接受一个对象参数）

- `prompt`：**必填** string；`name`：**必填** string（步骤身份与展示名，用简短 kebab-case 如 `'review-diff'`）。缺 `name` 或非字符串不会在静态检查拦截，而是在运行期返回 `ok:false, error.code='invalid_step_opts'`（`agent("字符串")` 同理）。
- `agent?`：string，指定 subagent 类型名；省略则走宿主默认派发。
- `schema?`：JSON Schema **对象**（非数组）。传入时 `value` 为校验后的结构化结果对象（`parsedOutput`）；省略时 `value` 为文本字符串。要结构化数据就传 `schema`，不要让模型输出 markdown 代码块再用正则解析。
- `model?`：`"provider/modelId"` 字符串或 `{ provider, modelId, thinkingLevel? }` 对象；`thinkingLevel?`：string（`off | minimal | low | medium | high | xhigh | max`），**单独传 `thinkingLevel` 而不传 `model` 会报 `invalid_step_opts`**（对象形式 `model.thinkingLevel` 与顶层 `thinkingLevel` 同时给时顶层优先）。
- **脚本内不展开档位名**：`model: "deep"`（无 `/` 的裸档位 id）会因不符合 `provider/modelId` 直接返回 `invalid_step_opts` 信封。档位展开只发生在工具层参数（`workflow_run.model` / `workflow_control` 的 `setModel.model`）。

### `effect(name, input)` 与内置 effect

`name` 必须已注册（内置 10 个如下，也可由宿主扩展注册更多），`input` 必须是可哈希的纯 JSON 值。effect 的宿主幂等键固定为 `runId:stepIndex`（跨 attempt 不变）。

| effect 名 | `input` | 成功信封 `value` | 说明 |
|---|---|---|---|
| `fs.writeFile` | `{ path: string, content: string }` | `{ path }`（解析后绝对路径） | UTF-8 覆盖写（天然幂等），自动递归建父目录 |
| `fs.writeFileAtomic` | `{ path: string, content: string }` | `{ path }` | 单 effect 内写临时文件再原子 rename 覆盖，优先于「writeFile + rename 两步」配对 |
| `fs.appendFile` | `{ path: string, content: string }` | `{ path }` | UTF-8 追加写，自动递归建父目录 |
| `fs.mkdir` | `{ path: string, recursive?: boolean }` | `{ path }` | `recursive` 缺省 `true` |
| `fs.rename` | `{ from: string, to: string }` | `{ from, to }`（解析后路径） | 幂等兜底：`from` 不存在且 `to` 已存在时视为已完成返回成功；其它 fs 错误进 `ok:false` |
| `git.exec` | `{ args: string[] }` | `{ exitCode, stdout, stderr }` | 在 workspace 下无 shell 异步执行 argv（传 `['status', '--short']`，禁拼 shell 串），无 timeout、输出不截断，run 停止时 SIGTERM 中止；**非零退出码仍是 `ok:true`**，须自判 `value.exitCode === 0`；启动失败为 `ok:false`（`git_unavailable`） |
| `proc.exec` | `{ cmd: string, args?: string[], cwd?: string, timeoutMs?: number, env?: Record<string, string> }` | `{ exitCode, stdout, stderr, timedOut }` | 纯 argv 无 shell 执行任意命令；仅正有限 `timeoutMs` 生效（到点 SIGTERM，返回 `exitCode: 124`、`timedOut: true`）；未传 `timeoutMs` 绝不超时；`cmd` 不在 PATH 返回 `exitCode: 2`，其它启动失败 `exitCode: 1`（均 `ok:true`，消费 `value.exitCode`） |
| `env.get` | `{ name: string }` | `{ value: string \| null }` | 读环境变量，缺失为 `null`（脚本内无 `process.env`） |
| `time.sleep` | `{ ms: number }` | `{ ms }` | 脚本内显式等待指定毫秒（`ms` 有限且 `>=0`）；run 中止时提前以 `ok:false`（`aborted`）结束 |
| `time.now` | `{}` | `{ nowMs, iso }` | 读取当前墙钟时间（epoch 毫秒与 ISO 字符串）；结果随 `step.settled` 落盘，replay 回放原值 |

参数不合法返回 `ok:false`（`invalid_effect_input`）。写盘 / git 等外部副作用一律走 `effect`，不要试图在脚本里绕过。

## 模型优先级与 resume 回放
- 每个新 `step.started` 固化的生效模型优先级：`workflow_control setModel` 写入的最新 run 级 `modelOverride` > 该步 `agent` 声明的 `model`/`thinkingLevel` > `workflow_run.model` 设定的 `initialModel` > 宿主缺省模型。模型覆盖**不进** `inputHash`、不改历史步骤、不影响已派发子代理。
- `inputHash` 口径：`agent` = `{ prompt, name, agent, schema }`；`effect` = `{ name, input }`（`model`、`thinkingLevel`、`phase` 均不参与哈希）。
- `resume` 使用 run 首帧冻结的 `scriptSource + args + workspace` 从头重跑脚本，按调用先后顺序把第 N 次 `agent`/`effect` 调用对到历史 `stepIndex`：
  - 已落定（`done`/`failed`，含失败信封）步骤**不重派、不重执行副作用**，按历史首次 `step.settled` 顺序释放原信封（并发 `Promise.all` 分支可乱序完成，回放仍按历史首次落定序发放结果）；
  - `interrupted` frontier 以同 `stepIndex`、`attempt+1` 重派（effect 收到相同 `idempotencyKey`，属 at-least-once 重执行；原子落盘优先用 `fs.writeFileAtomic` 单步代替「writeFile + rename」，非幂等副作用须先查询外部状态保证可重入）。
- 遇 `kind`/`name`/`inputHash` 与历史不一致（`replay_mismatch`）或回放信封缺失（`replay_unavailable`）→ 终态 `failed`，**不可再 resume**。故流程控制必须确定：只按 `$ARGS`、`$CTX` 与前序步骤信封分支，**禁止用时间、随机或易变外部读取结果决定调用序列**；改脚本或 `args` 须新起 run。
- run 无自动重试与墙钟超时判死。状态词表：`running / interrupted / completed / failed / cancelled`（后三者终态吸收，不可 resume）。

## 工具层调用（主 agent 发起与控制 run）

- `workflow_run({ name, args?, model?, thinkingLevel? })`：`name` 是 `.js` 脚本**绝对路径**（支持 `~/` 展开），不是逻辑脚本名；`args` 作为整体对象传给 `$ARGS`（不要把子字段平铺到工具顶层）；`model` 支持档位名或 `provider/modelId`（可带 `:level` 后缀）——**这里才展开档位**。后台执行，立即返回 `WorkflowRunView` JSON；不要轮询等待，终局通知经 `collect_results` 到达。
- `workflow_control({ action, runId?, model?, thinkingLevel? })`：
  - `status`（需 `runId`）/ `list`（本 session 全部 run）：只读视图（含 `status`、`steps`、`resumable`、`ops`）。`stop` → `interrupted`（可 resume，不发终局通知）；`discard` → `cancelled`（不可续，发 1 条终局通知）。
  - `resume`（只接 `runId`）：从冻结脚本与检查点恢复 interrupted（或 owner 已死的 running）；**改模型不要传给 `resume`**，先 `setModel`（`model` 支持档位名或 `provider/modelId`，`running`/`interrupted` 可用，只影响后续步骤），若已 `stop` 再 `resume`。
  - 终态下四个变更操作全拒（`already_terminal`）；`interrupted` 下 `stop` 拒（`not_interrupted`）。工具失败抛错误 JSON `{ code, message, detail? }`（10 个闭集 code）。

## 最小完整示例

```js
/* @pi-meta
name: review-summary
description: Review workspace diff and persist a JSON summary note
phases: [review, save]
parameters:
  type: object
  properties:
    focus: { type: string, minLength: 1 }
  required: [focus]
*/

phase('review');
const review = await agent({
  prompt: `Inspect git diff in ${$CTX.workspace} with focus "${$ARGS.focus}" and summarize findings.`,
  name: 'review-diff',
  schema: {
    type: 'object',
    properties: { summary: { type: 'string' }, clean: { type: 'boolean' } },
    required: ['summary', 'clean'],
  },
});
if (!review.ok) throw new Error(`review failed: ${review.error.code}: ${review.error.message}`);
phase('save');
const saved = await effect('fs.writeFile', {
  path: `review-notes/${$CTX.runId}.json`,
  content: JSON.stringify(review.value, null, 2),
});
if (!saved.ok) throw new Error(`save failed: ${saved.error.code}: ${saved.error.message}`);

return { runId: $CTX.runId, clean: review.value.clean, file: saved.value.path };
```
