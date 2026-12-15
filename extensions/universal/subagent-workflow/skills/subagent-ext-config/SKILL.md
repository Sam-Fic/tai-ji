---
name: subagent-ext-config
description: "使用或排查 @zhushanwen/pi-subagent-workflow 的引擎路由与并发池配置时加载。说明 config.json 三环境路径与动态推导方法、字段表（defaultEngine / maxConcurrent 两键）、三层路由优先级、生效时机（defaultEngine 新 session 生效；maxConcurrent 下次派发即生效）、probe 缓存语义、并行聚合（group 参数多次派发）、验证步骤与常见错误。触发词：subagent 引擎配置、切换 subagent 引擎、defaultEngine、maxConcurrent、并发池、zcode 派发、subagent 配置在哪、engine_not_found、engine_probe_failed、engine_config_unreadable、subagent-ext-config。"
---

# subagent-workflow 引擎路由配置指南

> @zhushanwen/pi-subagent-workflow：subagent 派发扩展。支持多引擎路由（pi / zcode），路由偏好来自 config.json + 调用点覆盖。本指南讲清配置位置、字段语义、生效时机与排查路径。

## 生效时机（两线不同，先看这条）

| 字段 | 生效时机 |
|------|---------|
| `defaultEngine`（含引擎路由与 probe 结果） | 新 session 生效：配置在 pi 子进程启动与每次 `session_start` 各读一次，session 内不重读 |
| `maxConcurrent` | **下次派发即生效**：派发时点直读 config.json（零缓存），改完文件无需新建 session，并发池下次 acquire 现取新值 |

用户问「改了没生效」时先按字段分流：引擎相关的改动要新建 session；并发数改动只要再派发一次。不要怀疑文件路径。

## 配置文件在哪（三环境）

config.json 位于 pi agent 目录下的 `subagents/config.json`，随环境不同：

| 环境 | 路径 |
|------|------|
| 独立 pi CLI | `~/.pi/agent/subagents/config.json` |
| taiji dev | `~/.taiji-dev/agent/subagents/config.json` |
| taiji prod | `~/.taiji/agent/subagents/config.json` |

**动态推导（推荐）**：agentDir 由 pi 核心 `getAgentDir()` 决定（读 `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`）；taiji 通过 `TAIJI_AGENT_DATA_DIR` 隔离数据目录。排查时先查这两个 env 变量组合出实际路径（`<agentDir>/subagents/config.json`），不要假设单一环境——写错环境的配置文件改了也不生效。

文件不存在（ENOENT，合法缺省）/ 字段缺失 → 回默认配置；**文件存在但读不出来（坏 JSON / 权限）** → 派发前显式拒绝 `engine_config_unreadable`（缺省引擎是未知量，不按内置缺省 pi 执行），修复或删除该文件后重试。旧版 `categories` / `fallback` / `collectSync` / `yoloByDefault` 等字段读取时忽略。

## 字段表（sanitize 语义）

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `defaultEngine` | string | 缺省由路由层落 `'pi'` | 全局默认引擎。合法值 `'pi'` / `'zcode'`。坏值（非字符串/空串）**静默忽略**回缺省 pi，不报错——排查「改了 defaultEngine 却还在用 pi」时先检查 JSON 值合法性。指向未安装引擎时不回落：派发期报 `engine_not_found` |
| `maxConcurrent` | number | `6` | subagent 并发池大小。正整数，非正整数/非整数回默认。派发时点直读：改配置下次派发即生效（无需新建 session） |

示例（最小可用）：

```json
{
  "version": 1,
  "defaultEngine": "zcode",
  "maxConcurrent": 6
}
```

## 并行聚合（group 参数）

并行多任务的聚合通道 = `subagent_start` / agent() 用**同一个 `group` 值多次派发**（上限 20 成员）。组是派生投影：全成员落定后自动合并交付——结果写进一个文件 + 单条组通知（`collect_results` 等 `group:<groupId>` 即可），追加成员或对成员续聊（新回合）产生下一次交付。成员级完成通知与成员级 pending 对组员关闭，组交付是唯一出口。

## 三层路由优先级

一次 subagent 派发用哪个引擎，按以下顺序决定（高优先级覆盖低优先级）：

| 优先级 | 来源 |
|------|------|
| 1 | `subagent_start` 调用的 `engine` 字段（单次指定） |
| 2 | agent `.md` frontmatter 的 `engine` 字段 |
| 3 | config.json 的 `defaultEngine` |

三层（调用字段 / agent frontmatter / 全局缺省）任一指定了引擎，运行期就按该引擎执行——**不可用即结构化失败，不换目标**：probe 失败一律报 `engine_probe_failed`（含逐项 check 摘要与恢复指引），id 未注册报 `engine_not_found`；要换引擎只能由调用方显式指定——`subagent_start` 改传 `engine` 字段。三层全缺时落内置缺省 `pi`（免探）。

## probe 缓存

引擎探针（zcode CLI 存在性/版本检查）成功或失败均缓存直返，**进程存活期内不重探**——CLI 刚装好 / 刚损坏都要新建 session 重置缓存才会重新探测。

## 验证步骤

改完配置后：

1. **按字段分流**：引擎相关改动 → 新建 session；`maxConcurrent` 改动 → 直接进入下一步。
2. 让主 agent 派一个 subagent（用 `subagent_start` 派单任务并直接传 `engine` 字段；并行多任务用同 `group` 值多次派发，成员级引擎同改）。
3. taiji composer **任务托盘**（task tray）的 Subagents 面板看该项最左的引擎 icon（pi / zcode）——这是统一验证面。
4. journal 落点 `~/.taiji-dev/engines/<engineId>/` **仅适用非 pi 引擎**（zcode 分支建 journal）；pi 分支不建 journal，pi 任务以 icon 为验证面。

## 常见错误排查

| 症状 | 原因与处置 |
|------|------|
| `engine_not_found` | engine id 未注册（含 `defaultEngine` 指向已卸载引擎）。检查拼写，合法值仅 `pi` / `zcode`；不回落其它引擎 |
| `engine_probe_failed` | 引擎探针失败（CLI 缺失/版本不符）。引擎路由不换目标——修好引擎后重试；换引擎由调用方显式指定（`subagent_start` 改传 `engine` 字段） |
| `engine_config_unreadable` | 全局 config.json 存在但读不出来（坏 JSON / 权限）——修复或删除该文件后重试（不按内置缺省 pi 执行） |
| zcode 任务传了引擎不支持的能力参数被预检拒绝（`engine_capability_unsupported`） | 预检以引擎 manifest 能力位为准：start 场景当前 zcode 仅拒 `maxTurns`（capabilities.maxTurns=false）；`fork` / `worktree` 对 zcode 放行（fork 借 conversation='cold' 通道族判定、worktree 借 sandbox='emulated' 判定）。`conversation` 显式参数已随 modeless 重构从 start schema 删除，传入被静默忽略、不存在拒绝。被拒时去掉对应参数重派，或改用 `engine: pi`（`subagent_start` 字段）——预检在 record 创建前同步拒绝，可立即换引擎 |
| 改了 `defaultEngine` 没生效 | 两种可能：① 当前 session 不重读配置——新建 session；② 值非法被静默忽略回 pi——核对 JSON 值 |
| 改了 `maxConcurrent` 没生效 | 值非法（0/负/小数/非数字）被回默认 6——核对 JSON 值；合法值下次派发即生效，无需新建 session |
| probe 结果与 CLI 实际状态不符 | 探针进程存活期内缓存——CLI 刚装好/刚损坏，需新建 session 重置缓存 |
