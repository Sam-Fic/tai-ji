# chat-log-filelog · D2 论据核实 · 环境簇

> 运行 `chat-log-filelog`。核实对象 = `sources.md` §四环境盘点四行、运行配置 `.tree-plant/chat-log-filelog.json`、verify-taiji 真机 runner 契约、登记义务清单、`docs/constraints.json` 四条待改写条目、e2e-map chat-log 域登记、dev-0.13.8 的 msg-id-mapper 写入函数。
> 取证环境：分支 `fix-chat-duplicate-msg`，HEAD `61d36addd`，macOS arm64（26.6.2），node v24.11.1，pnpm 10.27.0，vitest 4.1.9（七包解析一致）。取证时间 2026-12-01 20:55～21:05（UTC+8）。
> 原始输出全部落在 `fact-check.parts/probe-environment/`（文件名在本文各处以「探针 →」标出）。本机绝对路径在本文以 `<workspace>`（workspace 根）或工作树相对路径表示。
> 约束遵守情况：未执行 pnpm install、未构建、未启动应用实例、未执行任何 git 写命令；取证结束后 `git status --short` 仅 `?? docs/chat-log-filelog/`，HEAD 未变。

## 结论先行

1. 运行配置「七包装配」实际只有六包在跑：`@taiji/renderer` 不是任何包的名字（`packages/renderer/package.json` 的 name 是 `@taiji/frontend`），pnpm 打印「No projects matched the filters」后以退出码 0 放行。renderer 的测试与类型检查都被静默跳过。
2. 基线不是全绿：按包名修正后 renderer 有 2 个确定性失败用例，mobile-renderer 有 1 个；其余五包全绿。三例形态都是生产代码变更后测试断言未同步。renderer 两例的来源提交已定位到 `e8be5155b`（chat-log T-c，只在本分支、不在 dev-0.13.8 内）；mobile 一例的引入提交未定位，但其对面的现行代码路径（`appendNotice` + `applyRecord`）属于 chat-log 的通知记录化改动。
3. `sources.md` §四第 3 行的 runner 调用形态「`node <scenario>.mjs`」不可用：剧本文件直接执行 = 退出码 0、零输出、零断言，是静默假绿。
4. e2e-map 的 CHATLOG 登记实为 12 条 rule（01～12），不是 10 或 11；10 个指的是真机（L2.5）场景数。U6 的「保留 E2E-CHATLOG-01～11」漏掉第 12 条，而它是唯一 `ci.runnable: true` 的 CHATLOG rule。
5. typecheck 基线全绿（含修正后的 renderer）；四个登记校验脚本全绿且耗时均为毫秒级；pi 1.0.0 三重一致；生效的 pre-commit 钩子与 HEAD 的 `install-hooks.sh` 内嵌主体逐字节一致。

三分类计数（§2 共 33 条）：事实 22 / 推断 2 / 虚构 9。需 root 前修正项 8 条（§4）。

---

## §1 环境盘点四行复核表

### 第 1 行 · 测试入口

| 项 | 内容 |
|---|---|
| 登记内容 | 「子包 vitest：`pnpm --filter @taiji/shared\|@taiji/core\|@taiji/runtime\|@taiji/ui exec vitest run src`（运行配置 testCommand 已装配）；运行配置另有 testTimeoutMs 900000」 |
| 实测结果 | 七个分片逐个真跑，见下表。配置原样整链的终止点 = 第 6 分片（mobile-renderer 红），第 7 分片 host-internals 不会被链式执行到 |
| 耗时 | 配置原样可达部分（第 1～6 分片，链在第 6 分片中止）合计约 30 s；renderer 改用正确包名后整链（七分片）约 55 s，远小于 testTimeoutMs 900000 |
| 结论 | 「已装配」只对命令形态成立。renderer 分片是空操作（包名错）；mobile-renderer 基线红 1 例；renderer 基线红 2 例被空操作掩盖。登记的管道写法 `@taiji/shared\|@taiji/core\|…` 未验证可执行性（见 §3） |

逐分片实测（探针 → `shards-summary.log`、`shard-*.log`）：

| # | 分片 | 过滤名 | exit | 文件 / 用例 | 耗时 |
|---|---|---|---|---|---|
| 01 | shared | `@taiji/shared` | 0 | 68 passed / 1065 passed | 2.12 s |
| 02 | core | `@taiji/core` | 0 | 119 passed / 3116 passed + 4 todo | 5.12 s |
| 03 | runtime（三目录） | `@taiji/runtime` | 0 | 76 passed / 2327 passed + 8 skipped | 7.47 s |
| 04 | ui | `@taiji/ui` | 0 | 46 passed / 664 passed | 6.95 s |
| 05 | renderer（配置原样） | `@taiji/renderer` | **0** | 空匹配，0 个文件：「No projects matched the filters」 | 0.43 s |
| 05b | renderer（包名修正对照） | `@taiji/frontend` | **1** | 149 passed + **2 failed**（151）/ 3487 passed + **2 failed**（3489） | 24.35 s |
| 06 | mobile-renderer | `@taiji/mobile-renderer` | **1** | 39 passed + **1 failed**（40）/ 383 passed + **1 failed**（384） | 8.12 s |
| 07 | host-internals | `@zhushanwen/pi-host-internals` | 0 | 4 passed / 35 passed | 0.95 s |

三例失败（均为确定性：单文件复跑两次结果相同，探针 → `rerun-*.log`）：

| 分片 | 用例 | 断言差异 | 生产侧来源 |
|---|---|---|---|
| renderer | `packages/renderer/src/__tests__/composables/useSidebar.test.ts:173`（TC-1 selectSession 全编排 → 首次 hydrate） | 期望 `getHistory` 以 `('s2')` 调用；实际 `('s2', { reason: 'switch-in' })` | `packages/core/src/domain/session/use-session.ts:438`、`:528`；提交 `e8be5155b feat(chat-log): resync diagnostics reason field on history/subscribe requests (T-c)`，2026-11-29，仅在本分支、不在 dev-0.13.8 内 |
| renderer | `packages/renderer/src/__tests__/shell/useGlobalShortcuts-forward-keys.test.ts:480`（重连边沿对账） | 期望 `('rc-sid')`；实际 `('rc-sid', { reason: 'unspecified' })` | 同上；`packages/core/src/coordination/resync-trigger.ts:26`（初值 `'unspecified'`） |
| mobile-renderer | `packages/mobile-renderer/src/screens/__tests__/chat-screen.test.ts:282`（点重试 → 「重试本轮」通知） | 期望分区末条 `role === 'system'`；实际 `'assistant'` | 测试注释写的是 `appendSystemNotice` 在分区尾部插 system 行；现行代码已是 `chatApi.appendNotice` + `chatStore.applyRecord(noticeRecordFrame(record))`（`packages/mobile-renderer/src/shell/app-runtime.ts:681-689`），通知不再以 system 消息入列 |

runtime 分片的两个可观测性事实：

- `tail -n 6` 窗口里看不到 `Test Files / Tests` 汇总行：vitest 打印汇总之后仍有 stdout 输出（`A1 PASS … A24 PASS` 与 JUNIT 行），把窗口占满。配置原样执行时该分片只有六个 `PASS` 标记可见，红绿无法从输出判读（本次通过读完整日志取得汇总）。
- 覆盖面：runtime 在 `src` 下共 236 个测试文件，三前缀只命中 77 个。vitest 位置参数是子串匹配，`src/services/session` 连带命中 `src/services/session-log/` 与 `src/services/session-history.ts`（利于本任务）。任务根内未被命中的 runtime 测试：`packages/runtime/src/transport/` 11 个（含 `chat-log-handler.test.ts`、`session-message-handler-delivery.test.ts`，正是本设计触碰的面）、`packages/runtime/src/__tests__/` 65 个、logger 相关 5 个；`src/services/ports/` 无测试文件。

### 第 2 行 · 类型检查入口

| 项 | 内容 |
|---|---|
| 登记内容 | 「子包 `typecheck` 脚本（shared/core/runtime 用 tsc，ui/renderer/mobile-renderer 用 vue-tsc）；运行配置 typecheckCommand 装配四包」 |
| 实测结果 | 脚本形态与登记一致（七包 `scripts.typecheck`：shared/core/runtime = `tsc --noEmit`，ui/renderer/mobile-renderer = `vue-tsc --noEmit`，host-internals = `npx tsc --noEmit`）。配置原样两段均 exit 0；第一段只跑了 5 包，renderer 空匹配被跳过。包名修正后的链跑 6 包，全绿 |
| 耗时 | 配置原样：链 27.31 s + host-internals 3.77 s。修正链 29.5 s。逐包分解：shared 1.85 s / core 3.77 s / runtime 15.42 s / ui 5.21 s / renderer 8.43 s / mobile-renderer 4.23 s / host-internals 3.77 s |
| 结论 | 脚本形态 = 事实。「四包」与配置不符（配置有 7 个过滤名），登记陈旧；renderer 被静默跳过；基线全绿 |

证据（探针 → `tc-summary.log`、`tc-*.log`）：

```
tc-A-configured-chain.log:1  No projects matched the filters "@taiji/renderer" in "<worktree>"
tc-A-configured-chain.log    packages/{shared,core,ui,runtime,mobile-renderer} typecheck: Done   （无 renderer）
tc-A2-corrected-chain.log    packages/{shared,core,ui,runtime,mobile-renderer,renderer} typecheck: Done
tc-B-configured-host-internals.log  （空输出，exit 0）
```

说明：任务书把 typecheckCommand 记为「三段」，配置实际是两段（一条六过滤链 + host-internals `exec tsc`）。本文按配置原样记录。

### 第 3 行 · 真机验证入口

| 项 | 内容 |
|---|---|
| 登记内容 | 「`.agents/skills/verify-taiji/`（剧本 runner：`node <scenario>.mjs`，退出码 fail=1 / degraded=0，verdict.json 落 artifactsDir）+ `select-affected-e2e` 选择受影响 case；原运行已交付 10 个 chat-log 真机场景（e2e/chat-log/ ↔ verify-taiji/scenarios/chat-log-*.mjs ↔ e2e-map 登记）」 |
| 实测结果 | 目录、退出码主语义、verdict 落点、10 场景三向对应均为事实。`node <scenario>.mjs` 直跑 = exit 0、输出 0 字节（假绿）。细节见 §2 E-11～E-19 |
| 耗时 | 不适用（本轮未启动应用实例） |
| 结论 | 退出码与落点可用；调用形态必须改写为经 runner 或经仓内薄壳；10 = 真机场景数，登记表另有 2 条 L1 rule |

### 第 4 行 · 新增测试或探针文件须登记的清单

| 项 | 内容 |
|---|---|
| 登记内容 | `docs/testing/e2e-map.json`（`node scripts/validate-e2e-map.mjs`；pre-commit `--staged` 防漏登记）、`docs/constraints.json`（`node scripts/validate-constraints.mjs`）、`docs/architecture/data-source-registry.md`、`scripts/check-session-hidden-surface.mjs`（hidden 字段登记）、`.githooks/check_platform_divergences.py`（平台分支登记）；pre-commit 全量门禁在提交时强制 |
| 实测结果 | 六项全部在场且基线绿（下表）；pre-commit 对四者的接线位置已定位；钩子与 HEAD 一致 |
| 耗时 | 见下表，均为毫秒级 |
| 结论 | 事实。第 5 项的括注「hidden 字段登记」语义需精确化（见 E-24）；另发现三项与本设计改写直接相关、但清单未列的机检（见 E-31） |

| 检查 | exit | 耗时 | 输出摘录 |
|---|---|---|---|
| `node scripts/validate-e2e-map.mjs` | 0 | 0.052 s | `OK：245 条 rule，结构校验通过（asset 引用磁盘存在）` |
| `node scripts/validate-constraints.mjs` | 0 | 0.047 s | `OK：168 条约束，结构校验通过` |
| `node scripts/check-session-hidden-surface.mjs` | 0 | 0.371 s | `hidden 命中 21 处（ALLOWLIST 21 条）/ surface 命中 84 处（读取点 10 条 + 载体文件 18 个）… OK` |
| `python3 .githooks/check_platform_divergences.py` | 0 | 0.056 s | `OK：staged 无未登记平台分支`（无 staged 改动时零成本放行，与脚本头注一致） |
| `node scripts/select-affected-e2e.mjs --staged` | 0 | 0.055 s | `e2e-map staged check PASS` |
| `node scripts/select-affected-e2e.mjs --check` | 0 | 0.175 s | `共 117 / 245 条 rule。e2e-map-check PASS` |

pre-commit 接线位置（生效钩子 = `<workspace>/.bare/worktrees/fix-chat-duplicate-msg/hooks/pre-commit`，`core.hooksPath` 指向它）：

| 检查 | 触发条件 | 钩子行 |
|---|---|---|
| validate-constraints | staged 含 `docs/constraints.json` | 1449-1451 |
| check_platform_divergences | 无条件 | 1785-1796 |
| validate-e2e-map + 其单测 | staged 含 e2e-map.json / select-affected-e2e.mjs / validate-e2e-map.mjs / 其单测 | 2580-2590 |
| `select-affected-e2e.mjs --staged`（登记原文里的「`--staged` 防漏登记」） | 同上 | 2616 |
| check-session-hidden-surface + 其单测 | staged 含 `packages/<任意包>/src/**/*.{ts,tsx,vue}` 或检查脚本自身 | 2949-2965 |

---

## §2 论据核实记录

分类口径：事实 = 命令与输出直接观察；推断 = 由观察推出、未直接验证；虚构 = 登记与实测相反。标「隐含主张」的条目，登记原文没有逐字这样写，是其表述自然带出的读法。

### 测试与类型检查

| 编号 | 论据 | 分类 | 证据 |
|---|---|---|---|
| E-01 | 运行配置 testCommand 含七个分片：shared / core / runtime 三目录 / ui / renderer / mobile-renderer / host-internals | 事实 | `.tree-plant/chat-log-filelog.json` 第 3 行，七段以 `&&` 串联，前缀 `set -o pipefail`，每段 `\| tail -n 6` |
| E-02 | renderer 分片按配置可执行到 `packages/renderer` 的测试 | **虚构** | `packages/renderer/package.json` 第 2 行 `"name": "@taiji/frontend"`；`pnpm --filter @taiji/renderer exec vitest run src` 输出「No projects matched the filters」，**退出码 0**（不带管道单独测得）；`pnpm --filter @taiji/frontend exec node -e …` 的 `process.cwd()` = `packages/renderer` |
| E-03（隐含主张） | 七分片在基线上全绿 | **虚构** | §1 第 1 行表：05b 两例失败、06 一例失败；其余绿 |
| E-04（隐含主张） | 每分片的 `tail -n 6` 输出足以判读红绿 | **虚构** | `shard-03-runtime.log`（共 2614 行）：`Test Files` 在第 2594 行、`Tests` 在 2595、`Duration` 在 2597；其后 17 行是 `A1 PASS…A24 PASS` 与 JUNIT 行，`tail -n 6` 全被占据 |
| E-05（隐含主张） | runtime 三目录分片覆盖任务根内全部 runtime 路径 | **虚构** | `find` 计数：`src/transport/` 11 个测试文件、`src/__tests__/` 65 个、logger 相关 5 个不在三前缀内；`src/transport/__tests__/chat-log-handler.test.ts` 在列 |
| E-06 | 运行配置 testTimeoutMs = 900000 | 事实 | 配置第 11 行；另有 `caseConcurrency: 1`、`caseTimeoutMs: 300000` |
| E-07 | shared/core/runtime 的 typecheck 用 tsc；ui/renderer/mobile-renderer 用 vue-tsc | 事实 | 七包 `package.json` 的 `scripts.typecheck` 逐一读出（§1 第 2 行） |
| E-08 | typecheckCommand「装配四包」（sources §四第 2 行）；「只含 shared / core / runtime（4 目录）/ ui」（design FL-40） | **虚构** | 配置第 4 行有 7 个过滤名（六过滤链 + host-internals）。两条登记都写于 U7 落地前，U7 已落地但登记未更新 |
| E-09 | typecheckCommand 覆盖 renderer 类型检查 | **虚构** | `tc-A-configured-chain.log` 第 1 行「No projects matched the filters "@taiji/renderer"」，其后只有 5 包 `typecheck: Done`；exit 0 |
| E-10 | typecheck 基线全绿 | 事实 | 配置原样两段 exit 0；修正链（`@taiji/frontend`）exit 0，`packages/renderer typecheck: Done`；逐包七个日志无 `error TS` |
| E-32 | 三例红测是陈旧断言（生产代码变更后测试未同步），不是产品缺陷 | 推断 | 依据 = 断言差异形态（多出一个实参 / 末条角色）与提交定位（`e8be5155b`、`app-runtime.ts:681-689`）；未逐行通读生产代码确认正确修法 |

### 真机 runner 契约（verify-taiji）

| 编号 | 论据 | 分类 | 证据 |
|---|---|---|---|
| E-11 | 剧本 runner 的调用形态是「`node <scenario>.mjs`」 | **虚构** | 实测 `node .agents/skills/verify-taiji/scenarios/chat-log-switch-back.mjs` → **exit 0，输出 0 字节**（剧本只 `export const meta` 与 `export async function run(ctx)`，无自执行入口）。可用形态三种：① `node .agents/skills/verify-taiji/scripts/run.mjs <scenario.mjs> --artifacts-dir <dir>`（位置参数）；② 同命令用 `--scenario <path>` 旗标（仓内薄壳的实际写法：`[RUNNER, '--scenario', SCENARIO, ...passthrough]`）；③ env `TAIJI_VERIFY_SCENARIO` + `TAIJI_VERIFY_ARTIFACTS`（dev-flow 零参数形态）。解析逻辑在 `run.mjs:56-80` |
| E-12 | 退出码 fail=1 / degraded=0 | 事实 | `run.mjs:562`：`verdict === 'fail' ? 1 : verdict === 'degraded' && strict ? 2 : 0`。补全：`--strict` 时 degraded=2；scenario 不存在 / 缺 `run` / 缺 `meta.id` / 参数非法 = 2（实测不存在路径 → `{"ok":false,"reason":"scenario 不存在：…"}` exit 2）；SIGINT = 130；薄壳在 `.agents` 缺失时 = 127，runner 启动失败 = 126 |
| E-13 | verdict.json 落 artifactsDir | 事实 | `run.mjs:527-541`：`verdict.json` / `report.md` / `summary.jsonl` / `assertions.jsonl` 四件镜像到 `runBase` 根，另写 `latest-run.json`；明细在 `<runBase>/<runId>/<scenarioId>/`。`runBase` = `--artifacts-dir` 或 env `TAIJI_VERIFY_ARTIFACTS`，缺省 `~/.agents/skill-data/verify-taiji/<worktree>`。登记只提 verdict.json，summary.jsonl 同样镜像 |
| E-14 | `select-affected-e2e` 选择受影响 case | 事实 | 脚本 = `scripts/select-affected-e2e.mjs`（无 `--help`：`node scripts/select-affected-e2e.mjs --help` 被当未知旗标忽略，按默认模式实跑并输出受影响清单）。模式：默认 `origin/main...HEAD`、`--base <ref>`、`--release`、`--layer L1..L3`、`--check`、`--staged`、`--json`。退出码 0 / 1（检出未登记）/ 2（环境错）。注意默认 base `origin/main` 是陈旧 ref（`c57ff0273`，2026-11-28），仓库只配了 `github` remote |
| E-15 | 原运行已交付 10 个 chat-log 真机场景，三向一一对应 | 事实 | `<workspace>/.agents/skills/verify-taiji/scenarios/chat-log-*.mjs` 10 个 ↔ `e2e/chat-log/*.mjs` 10 个 ↔ e2e-map L2.5 rule 10 条（01/02/04/05/06/07/08/09/10/11）。`git ls-files .agents` 为 0（未入 git，与登记一致） |
| E-16 | U6：「保留 e2e-map 登记号 E2E-CHATLOG-01～11」覆盖全部 CHATLOG 登记 | **虚构** | e2e-map 中 id 匹配 `E2E-CHATLOG` 的 rule 共 **12** 条：10 条 L2.5 + 2 条 L1（03 fixture 与探针、12 severity-1 断言化探针）。第 12 条 `ci.runnable: true`，是 CHATLOG 域唯一 CI 可跑的 rule，其三个资产在任务根内（见下「e2e-map chat-log 域 rule 清单」） |
| E-17 | 剧本实体备份 = `refs/skills-snapshot` | 事实 | `refs/skills-snapshot` = `e662d246c`（2026-12-01 20:43）；`git ls-tree` 含全部 10 个 chat-log 剧本，blob 哈希与工作副本逐一相同 |
| E-18 | faux 响应脚本支持 `thinking` / `toolCalls` / `text` / `stopReason` | 事实 | `packages/runtime/src/__tests__/fixtures/faux-llm-ext.ts:67-74` 的 `ScriptedStep`：`thinking?: string`、`text?: string`、`toolCalls?: Array<{ name; args }>`、`stopReason?: 'stop' \| 'toolUse' \| 'error' \| 'aborted'`、**`error?: string`**（SKILL.md 示例未列）。SSOT = `packages/runtime/src/__tests__/equivalence/pi-fixture.ts:224-235`（扩展内是同构副本）。脚本可为数组或 model-keyed 对象。**无 `usage` 字段**：用量由 pi-ai 的 `fauxAssistantMessage` 生成，不在脚本控制内。注入壳 = `e2e/fixtures/faux-provider-ext/`（仅 re-export） |
| E-19 | faux 旋钮 `TAIJI_FAUX_TPS` / `TAIJI_FAUX_TTFT_MS` | 事实 | `faux-llm-ext.ts:148`（TPS，>0 生效）、`:217`（TTFT，毫秒，惰性延迟流的创建）。补全：`TAIJI_FAUX_SCRIPT`（必带，缺则抛错，`:143-146`）、`TAIJI_FAUX_RESEED_ON_RELOAD`（`=1` 恢复每次工厂调用都播种，`:204`） |

### 登记义务

| 编号 | 论据 | 分类 | 证据 |
|---|---|---|---|
| E-20 | `docs/testing/e2e-map.json` 由 `validate-e2e-map.mjs` 校验 | 事实 | exit 0，245 条 rule；校验含 asset 磁盘存在强校验、`authority` 文件存在、`ci` 字段形态 |
| E-21 | pre-commit `--staged` 防漏登记 | 事实 | 归属 `scripts/select-affected-e2e.mjs --staged`（钩子第 2616 行）；`validate-e2e-map.mjs` 自身无 `--staged` 旗标。`--staged` 实测 exit 0 |
| E-22 | `docs/constraints.json` 由 `validate-constraints.mjs` 校验 | 事实 | exit 0，168 条；校验 authority 文件存在、`machine` 项 hook 存在、`review` 项 agent 文件存在。**改写 C-state-24 时注意**：它的 enforcement 是 `machine` + `scripts/check-chat-log-completeness.mjs`，若该脚本随 `session-log/` 一并删除或改名而未同步登记，此校验即红 |
| E-23 | `docs/architecture/data-source-registry.md` 是登记义务 | 事实 | 文件在场；#99～#104 六条在第 218～224 行（顺序：218 #104、219 #99、220 空行、221 #100、222 #101、223 #102、224 #103），与 design FL-35 的行号一致 |
| E-24 | `check-session-hidden-surface.mjs` = 「hidden 字段登记」 | 事实（语义需精确化） | 实际职责 = 会话 `hidden` 字段退场（C-data-29）+ `surface` 读取点白名单（C-data-28）；扫描 `packages/<任意包>/src` 的 `.ts/.tsx/.vue`，四形态 pattern：`hidden:`、`.hidden`、`surface:`、`.surface`，另加 `isKnownBtwLine\|ensureBtwLineMembership\|refreshBtwLineMembership\|noteBtwLinesPulled` 标识符。对本设计的含义：新增代码若出现名为 `hidden` 或 `surface` 的对象键 / 属性访问（包括快照 reply 字段），清单外即红，登记处 = 脚本内 `ALLOWLIST` / `READ_POINTS` / `SAME_NAME_EXCLUDE` |
| E-25 | `check_platform_divergences.py` 无 staged 改动时零成本放行 | 事实 | exit 0，0.056 s，`OK：staged 无未登记平台分支`；头注第 20 行原文一致 |
| E-26 | pre-commit 全量门禁在提交时强制 | 事实 | 生效钩子（2997 行）与 `.githooks/install-hooks.sh` 第 69～3065 行内嵌主体 `diff` 为空、md5 同为 `bde75e68…`。「钩子未随合并重装」的假设经比对后否定 |
| E-29 | `docs/constraints.json` 的 C-state-21 / C-state-23 / C-state-24 / C-data-30 条目在场 | 事实 | 四条全文见下「constraints 四条原文」；另有 C-state-22 / 25 / 26 同族，改写范围归接口簇 |
| E-30 | `select-affected-e2e --check` 基线通过 | 事实 | exit 0，`共 117 / 245 条 rule。e2e-map-check PASS` |
| E-31（清单外发现） | 三项与本设计改写直接相关的机检未列入登记清单 | 事实 | ① `scripts/check-pi-semantics.mjs`：pre-commit 第 1944 行调用，基线 exit 0「101 条 = probe 61 + observe 40；schema/探针存在性/版本门禁」——design 计划新增四条登记并各配探针，须满足该门禁；② `scripts/check-chat-log-completeness.mjs`：C-state-24 的执行钩子，基线 exit 0（`COMPLETENESS_OK / DISPLAY_SURFACE_OK / DIRECT_INSERT_SOURCE_OK`），design 计划改写；③ `scripts/check-cross-process-literals.mjs`：staged 含 `msg-id-mapper.ts` 时触发（钩子第 2883-2891 行），断言 `'taiji.client-msg-id'` 字面量各侧同串，基线 exit 0「×2 侧」——U1 恢复写入必经此门；登记 rule = E2E-XPROCLIT-01。另一条相关 rule = E2E-CHATOPS-02（chat-log 完备性机检） |

### pi 版本与 U1 恢复素材

| 编号 | 论据 | 分类 | 证据 |
|---|---|---|---|
| E-27 | pi 实装版本 1.0.0（三重） | 事实 | ① `node -e "console.log(require('./node_modules/@earendil-works/pi-coding-agent/package.json').version)"` → `1.0.0`；② `<workspace>/.pi-binary-cache/` 含 `pi-1.0.0-darwin-arm64`（另有 0.80.3 / 0.84.1 / 0.84.4）；③ `scripts/prepare-pi-resources.sh:17` `PI_VERSION="${1:-1.0.0}"`。声明侧：根 `package.json:41` 与 `packages/runtime/package.json:37` 均为精确版本 `"1.0.0"`（符合缓存双保险的精确版本要求） |
| E-28 | dev-0.13.8 的 `taiji.client-msg-id` 写入函数在 `msg-id-mapper.ts`「第 98～117 行」，U1 按此恢复 | **虚构** | 实际结构（`git show dev-0.13.8:…`，dev-0.13.8 = `f80559fab`）：`ENTRY_TYPE` 常量第 52 行；状态 `pendingClientUuid` / `awaitingUserPersist` 第 61 / 63 行（闭包级）；user `message_end` 置标志钩子第 85～95 行；`writeMapping` 第 98～110 行（`pi.appendEntry(ENTRY_TYPE, { clientUuid, userEntryId })` 在 104～107）；`flush` 第 114～122 行；三个触发钩子 `message_start` / `turn_end` / `agent_end` 第 126～129 行。「98～117」不含常量、标志、置标志钩子与三个触发钩子，单独取用不能工作 |
| E-33 | vitest 位置参数为子串匹配，`src/infra/pi` 会连带命中 `src/infra/pi-*` 目录 | 推断 | `src/services/session` 连带命中 `session-log/` 与 `session-history.ts` 已实测（`shard-03-runtime.log` 含 `session-log/__tests__/session-log.test.ts`）；`pi-*` 的连带范围未枚举 |

### constraints 四条原文（改写底稿，逐字）

`docs/constraints.json` → `constraints[]`，按 id 取：

```json
{
  "id": "C-state-21",
  "summary": "对话流投影只能由「快照 + 记录折叠」得到，禁止合并启发式（chat-log 方案 A，docs/chat-log/design.md 契约要点 3/4）：mergeBaselineWithLive / user 文本多重集（userMessageText / consumeBaselineUserText）/ 尾部保护段（protectedSeg）/ restoreRespawnNotices 整体退役；hydrate / reconcileHistory 退化为 applySnapshot（快照五规则：epoch 缺省或 0 整体替换不推进 W / epoch 翻转整体替换 / 水位回退拒绝 / 锚点拼接 / 替换后重放本地 seq>W 记录），记录应用唯一入口 applyRecord（顺序门控 + 待缺缓冲；tool 记录 / file_changes / bind 顺序门控豁免按 key 幂等 upsert）；textFinalized 不参与任何身份或合并判定（仅展示派生字段）",
  "scope": ["packages/core/src/domain/chat/**", "packages/core/src/coordination/**", "packages/core/src/domain/session/**", "packages/core/src/transport/**"],
  "authority": ["chat-log/design.md", "adr/decisions.md"],
  "dimensions": ["state-isolation"],
  "enforcement": [{ "type": "review", "agent": "review-arch-boundary" }]
}
```

```json
{
  "id": "C-state-23",
  "summary": "chat 事实记录单一有序日志 + 同源切快照（chat-log 方案 A 契约要点 1～3 / api.md「存储」节）：record 类帧（message_start / block_end / message_end / tool_call_start / tool_call_end / bind / epoch / notice / turn_complete / file_changes / bashStart / bashAborted）必带 seq/epoch/key 且与 bus.publish 同一同步段入 SessionLog（seq 沿用 seqCounter 不另起计数器）；hint（tool_call_update）与 transient（delta_batch / legacy delta / thinking 族）不进日志；快照只从日志切（session.history 已种子化 session：W 捕获与 fold 在同一同步段，未种子化 = epoch 0 文件直读）；session.subscribe 的 bus.subscribe 注册与 records 切取同一同步段；不得写第二套折叠派生（复用 core apply-entry 群）。【T-f F7】notice 不产 entry（fold 只折叠 entry 体）——session.history / session.subscribe reply 的 notices 段携带 seq ≤ W 的 notice 记录（按 seq 升序），core applySnapshot 在整体替换后按序应用并复用 effects/notice-record 单源投影（seq 计入已应用基线，禁第二套 notice 投影派生、禁把 notice 物化进 fold）。【T-f F6】种子唯一挂点 = 恢复内核成功尾部（lifecycle 恢复之后、onRestoreSuccess 之前，先于 notice 发布），全部恢复入口经 facade.restoreSession 收敛传翻转原因。",
  "scope": ["packages/runtime/src/services/session-log/**", "packages/runtime/src/services/message-bus/**", "packages/runtime/src/transport/**", "packages/runtime/src/services/session/**", "packages/shared/src/protocol.ts"],
  "authority": ["chat-log/api.md", "chat-log/design.md"],
  "dimensions": ["state-isolation"],
  "enforcement": [{ "type": "review", "agent": "review-arch-boundary" }]
}
```

```json
{
  "id": "C-state-24",
  "summary": "对话流可显示内容全部经日志记录承载 + 记录种类完备性可机检（chat-log G6/G9 / api.md「存储」节两表）：记录种类登记表有机器副本 packages/runtime/src/services/session-log/record-kinds.json（与 api.md 表格逐行一致），机检 scripts/check-chat-log-completeness.mjs 三档全绿——① kind 值域 / 显式排除项 / 不消费类目与 api.md 对拍；② 对账表每个「记录」归类行的产出物映射到已登记 kind 或状态主题；③ event-adapter 每个 DISPATCHER 注册的 pi 事件落在「映射到记录 / 显式排除 / 不消费」三类之一；pi 升级新增或漂移的事件不入日志、对账表新增显示内容无记录承载即红",
  "scope": ["packages/runtime/src/services/session-log/**", "packages/runtime/src/infra/pi/event-adapter.ts", "docs/chat-log/api.md", "scripts/check-chat-log-completeness.mjs"],
  "authority": ["chat-log/api.md", "chat-log/design.md"],
  "dimensions": ["data-governance"],
  "enforcement": [{ "type": "machine", "hook": "scripts/check-chat-log-completeness.mjs" }]
}
```

```json
{
  "id": "C-data-30",
  "summary": "消息唯一 durable 身份由 pi 消息体字段承载 + bind 记录单向绑定（chat-log identity-bind 枝 / design.md 契约要点 6 / api.md「消息体字段」节）：durable key = host-internals pi message_end 替换钩子写进消息体的 taijiMsgId（user = msg-id-mapper input 钩子提取的 clientUuid 或 m-<uuid>，assistant = a-<uuid>），随 pi 落盘的 entry 持久化；piEntryId = host-internals agent_end 钩子按对象身份在 ctx.sessionManager.getBranch() 查到的 entry id，只随 public agent_end 帧到达、不持久化；runtime 只透传（message_end 帧带 durableKey、agent_end 翻译点产 message.bind 记录帧），不做任何按 timestamp / responseId / 正文的 join；core 消费侧按 durableKey 回填 Message.piEntryId（不改 Message.id），同 durableKey 第二个不同 piEntryId 拒绝后者 + warn、同值重复 no-op、bind 先于 message_end 到达进 per-session 待缺索引（无定时器）；durableKey 缺省（旧文件 / 扩展未装）= 该消息未绑定，warn 一次后按 live key 处理，不猜；零 custom entry——taiji.client-msg-id 的写入路径已退役，旧文件兼容读只留在 runtime entry-tree-builder 的 clientUuidMap 构建处",
  "scope": ["extensions/taiji/host-internals/src/**", "packages/runtime/src/infra/pi/event-adapter.ts", "packages/runtime/src/infra/pi/entry-tree-builder.ts", "packages/runtime/src/services/message-bus/chat-log-frames.ts", "packages/core/src/domain/chat/**", "packages/shared/src/pi-entry.ts", "packages/shared/src/message.ts"],
  "authority": ["chat-log/design.md", "chat-log/api.md"],
  "dimensions": ["data-governance"],
  "enforcement": [{ "type": "review", "agent": "review-arch-boundary" }]
}
```

改写时要注意的耦合点：C-data-30 末句「零 custom entry——taiji.client-msg-id 的写入路径已退役」与 U1（恢复该写入）直接相反，必须同批改写；C-state-23 的 scope 首项与 C-state-24 的 scope 首项都是即将整体删除的 `packages/runtime/src/services/session-log/**`。

### e2e-map chat-log 域 rule 清单（供 U6 就地改造）

`docs/testing/e2e-map.json`，id 前缀 `E2E-CHATLOG`，共 12 条。`trigger` 均为 `on-diff`；`authority` 除 03 外均为 `docs/chat-log/acceptance.md`。

| id | 层 | serial | ci.runnable | 资产（kind → ref） | run |
|---|---|---|---|---|---|
| E2E-CHATLOG-01 | L2.5 | true | false | script → `e2e/chat-log/switch-back.mjs` | `node e2e/chat-log/switch-back.mjs --repo . --artifacts-dir .run/chat-log-artifacts/switch-back` |
| E2E-CHATLOG-02 | L2.5 | true | false | script → `e2e/chat-log/reconnect-restart.mjs` | `node e2e/chat-log/reconnect-restart.mjs --repo . --artifacts-dir .run/chat-log-artifacts/reconnect-restart` |
| E2E-CHATLOG-03 | L1 | false | false | harness → `e2e/fixtures/chat-log/midturn-7plus7.json`；probe → `packages/core/probes/chat-log/offline-snapshot.mts`、`lru-resubscribe.mts`、`epoch-flip.mts`、`shell-entries.mts`；probe → `packages/runtime/probes/chat-log/resync-diagnostics.mts`；script → `packages/core/probes/chat-log/gpu-static-scan.mjs` | `cd packages/core && node --import tsx probes/chat-log/midturn-reconcile.mts`（authority = `docs/TEST-STRATEGY.md#…`） |
| E2E-CHATLOG-04 | L2.5 | true | false | script → `e2e/chat-log/display-surface-resync.mjs` | `node e2e/chat-log/display-surface-resync.mjs --repo . --artifacts-dir .run/chat-log-artifacts/display-surface-resync` |
| E2E-CHATLOG-05 | L2.5 | true | false | script → `e2e/chat-log/revoke-refresh.mjs` | `node e2e/chat-log/revoke-refresh.mjs --repo . --artifacts-dir .run/chat-log-artifacts/revoke-refresh` |
| E2E-CHATLOG-06 | L2.5 | true | false | script → `e2e/chat-log/identity-bind.mjs` | `node e2e/chat-log/identity-bind.mjs --repo . --artifacts-dir .run/chat-log-artifacts/identity-bind` |
| E2E-CHATLOG-07 | L2.5 | true | false | script → `e2e/chat-log/perf-compare.mjs` | `node e2e/chat-log/perf-compare.mjs --repo . --baseline docs/chat-log/baseline/perf-before.json --out .run/chat-log-artifacts/perf-after.json` |
| E2E-CHATLOG-08 | L2.5 | true | false | script → `e2e/chat-log/thinking-on-demand.mjs` | `node e2e/chat-log/thinking-on-demand.mjs --repo . --artifacts-dir .run/chat-log-artifacts/thinking-on-demand` |
| E2E-CHATLOG-09 | L2.5 | true | false | script → `e2e/chat-log/export-equiv.mjs` | `env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/export-equiv.mjs --repo . --artifacts-dir .run/chat-log-artifacts/export-equiv` |
| E2E-CHATLOG-10 | L2.5 | true | false | script → `e2e/chat-log/gpu-compare.mjs` | `env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/gpu-compare.mjs --repo . --baseline docs/chat-log/baseline/gpu-before-dom.json --out .run/chat-log-artifacts/gpu-after-dom.json` |
| E2E-CHATLOG-11 | L2.5 | true | false | script → `e2e/chat-log/offscreen-turns.mjs` | `env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/offscreen-turns.mjs --repo . --artifacts-dir .run/chat-log-artifacts/offscreen-turns` |
| E2E-CHATLOG-12 | L1 | true | **true** | script → `extensions/taiji/host-internals/probes/chat-log/B1-prune-sev1.mts`、`packages/runtime/probes/chat-log/B3-prune-sev1.mts`、`packages/runtime/probes/chat-log/B4-prune-sev1.mts` | `node --import tsx extensions/taiji/host-internals/probes/chat-log/B1-prune-sev1.mts && (cd packages/runtime && node --import tsx probes/chat-log/B3-prune-sev1.mts && node --import tsx probes/chat-log/B4-prune-sev1.mts)` |

scope（触发范围）：

| id | scope |
|---|---|
| 01 / 02 / 04 / 05 / 09 | `packages/core/src/**`、`packages/runtime/src/**`、`packages/shared/src/**`、`apps/electron/**`、`e2e/chat-log/**` |
| 03 | `e2e/fixtures/chat-log/**`、`packages/core/probes/chat-log/**`、`packages/runtime/probes/chat-log/**` |
| 06 | 上述五条 + `extensions/taiji/host-internals/src/**` |
| 07 | `packages/core/src/**`、`packages/runtime/src/**`、`packages/shared/src/**`、`packages/ui/src/**`、`packages/renderer/src/**`、`scripts/render-sampling/**`、`docs/chat-log/baseline/**`、`e2e/chat-log/**` |
| 08 | `packages/core/src/**`、`packages/runtime/src/**`、`packages/shared/src/**`、`packages/ui/src/**`、`packages/renderer/src/**`、`packages/mobile-renderer/src/**`、`e2e/chat-log/**` |
| 10 | `packages/ui/src/features/chat/**`、`scripts/render-sampling/**`、`docs/chat-log/baseline/**`、`e2e/chat-log/**` |
| 11 | `packages/ui/src/features/chat/**`、`e2e/chat-log/**` |
| 12 | 八条精确路径：`extensions/taiji/host-internals/src/msg-id-mapper.ts`、`packages/runtime/src/infra/pi/session-file-regular.ts`、`packages/runtime/src/infra/pi/session-file-utils.ts`、`packages/runtime/src/services/session/history-reader.ts`、`packages/runtime/src/services/session-log/**`、`packages/runtime/src/transport/session-message-handler.ts`、`packages/shared/src/constants.ts`、`packages/shared/src/protocol.ts` |

`owner` 字段：01 / 02 / 04 / 05 / 09 / 12 = `packages/runtime/src/services/session-log`（该目录即将整体删除，owner 需随改写换值）；06 = `extensions/taiji/host-internals/src`；07 = `scripts/render-sampling`；08 / 10 / 11 = `packages/ui/src/features/chat`；03 = `chat-log`。

就地改造时与设计直接冲突的登记内容（只登记，裁决归方案簇）：

- E2E-CHATLOG-06 的摘要与 note 断言「pi 文件零 taiji.client-msg-id custom entry」（标记 `ZERO_CUSTOM_ENTRY`），与 U1「恢复 dev-0.13.8 的 taiji.client-msg-id 写入」相反，该场景的断言必须反转。
- E2E-CHATLOG-02 / 05 的摘要与 note 以「epoch 翻转 / 重种子 / 纪元记录」为断言对象，与设计「纪元退役、以 pathVersion 承载」相反。
- E2E-CHATLOG-09 以 `session.logDump` + `foldLogRecords` 为日志侧派生，`session-log/` 删除后该函数不存在。
- 运行前提（来自 note）：04 / 06 / 07 / 08 / 09 / 10 / 11 需 `env -u TAIJI_AGENT_SUBAGENT`；08 用 `TAIJI_FAUX_TPS=40`；04 用 `TAIJI_FAUX_TTFT_MS=600`；全部真机场景共享 `app-instance` 资源、必须串行。

### dev-0.13.8 msg-id-mapper 第 90～130 行（U1 恢复素材，逐字）

`git show dev-0.13.8:extensions/taiji/host-internals/src/msg-id-mapper.ts`（dev-0.13.8 = `f80559fab`）：

```ts
  90	    } catch (err) {
  91	      // best-effort：置 flag 失败不阻断消息流——仅丢失该条 clientUuid↔entryId 映射，对话不受影响。
  92	      logger.error('message_end hook error', { detail: String(err) })
  93	    }
  94	    return undefined
  95	  })
  96	
  97	  /** 写映射并清空 pending 状态。leafId 未就绪时静默返回，等下一个 hook 重试。 */
  98	  const writeMapping = (ctx: ExtensionContext): void => {
  99	    if (!pendingClientUuid) return
 100	    // 类型已保证 sessionManager.getLeafId 必有（pi ReadonlySessionManager，1.0.0 复核，
 101	    // 返回 string | null）；运行时异常由 flush 的 catch 兜底。
 102	    const userEntryId = ctx.sessionManager.getLeafId()
 103	    if (!userEntryId) return // leafId 还没更新，等下一个 hook
 104	    pi.appendEntry(ENTRY_TYPE, {
 105	      clientUuid: pendingClientUuid,
 106	      userEntryId,
 107	    })
 108	    pendingClientUuid = undefined
 109	    awaitingUserPersist = false
 110	  }
 111	
 112	  // flush：读 getLeafId()（= userEntryId，user message 已持久化）+ appendEntry 写映射。
 113	  // 幂等：写完即清空 pendingClientUuid / awaitingUserPersist，重复触发无副作用。
 114	  const flush = (ctx: ExtensionContext): void => {
 115	    if (!awaitingUserPersist) return
 116	    try {
 117	      writeMapping(ctx)
 118	    } catch (err) {
 119	      // best-effort：映射写入失败不阻断消息流——丢的是本条映射，下次 hook 会因 flag 未清而幂等重试。
 120	      logger.error('flush error', { detail: String(err) })
 121	    }
 122	  }
 123	
 124	  // 三重安全网：user message_end 后第一个触发的 hook 拿到的 leafId 才是 userEntryId。
 125	  // message_start（assistant 开始，此时 user message 已落盘）—— 主路径。
 126	  pi.on('message_start', (_event: MessageStartEvent, ctx: ExtensionContext) => flush(ctx))
 127	  // turn_end / agent_end 兜底（abort 等场景 message_start 可能不来）。
 128	  pi.on('turn_end', (_event: TurnEndEvent, ctx: ExtensionContext) => flush(ctx))
 129	  pi.on('agent_end', (_event: AgentEndEvent, ctx: ExtensionContext) => flush(ctx))
 130	}
```

第 90 行之前、恢复时同样需要的部分（同一文件）：第 52 行 `const ENTRY_TYPE = 'taiji.client-msg-id'`；第 61 / 63 行闭包级状态 `let pendingClientUuid: string | undefined = undefined`、`let awaitingUserPersist = false`；第 67～81 行 `input` 钩子（写 `pendingClientUuid`）；第 85～89 行 user `message_end` 钩子开头 `if (event.message.role === 'user' && pendingClientUuid) { awaitingUserPersist = true }`。

当前分支（HEAD）与 dev-0.13.8 的结构差异——U1 不能逐行回滚：

| 维度 | dev-0.13.8 | 当前 HEAD（`extensions/taiji/host-internals/src/msg-id-mapper.ts`，103 行） |
|---|---|---|
| `pendingClientUuid` 位置 | `registerMsgIdMapper` 闭包内（第 61 行） | 模块级（第 59 行），供 `identity-bind` 跨模块取用 |
| 消费者 | `writeMapping` 读后清空 | `export function takePendingClientUuid()`（第 73 行）：取后即清，由 `identity-bind` 的 user `message_end` 替换钩子调用；另有 `__resetPendingClientUuidForTest()`（第 80 行） |
| 取标记语义 | `.match(TAG_MATCH)?.[1]`，取第一个 | `matchAll` 取最后一个（第 61-65 行；头注第 41 行：「发送侧把权威标记追加到 prompt 尾部，因此取最后一个标记」） |
| 写入路径 | `appendEntry` + `flush` + 三钩子 | 全部删除（头注第 15-16 行） |

含义：恢复写入 = 把 `pendingClientUuid` 的消费权从 `takePendingClientUuid`（随 `identity-bind.ts` 删除）交回 `writeMapping`，并保留「取最后一个标记」的现行语义；直接套用 dev-0.13.8 的 `extractClientUuid` 会把该修复退回去。

---

## §3 未核实风险

1. 真机场景未实跑。按任务禁令未启动应用实例，10 个 chat-log 场景与 runner 的 exit / verdict 只做了源码级核实；faux 装配、`env -u TAIJI_AGENT_SUBAGENT` 守卫、按 worktree 派生的端口段是否空闲、`~/.taiji-dev.template/` 是否含可用 provider，均未验证。
2. 三例红测的修法未定。只定位到断言差异与来源提交，未读全量生产代码判断「改测试」还是「改产品」；mobile-renderer 那例涉及通知记录化后的末条语义，需方案簇裁决。
3. mobile-renderer 那例红测的引入提交未定位（renderer 两例已定位到 `e8be5155b`）。
4. `select-affected-e2e` 默认 base `origin/main` 是陈旧 ref（`c57ff0273`，2026-11-28），仓库 remote 只有 `github`；不带 `--base` 的默认输出（655 个文件的 diff）对基线核对没有参考价值。设计的「范围核对基线 = 合并提交 61d36addd」需显式 `--base`。
5. sources §四第 1 行登记的管道写法 `pnpm --filter @taiji/shared\|@taiji/core\|…` 未验证可执行性；实际 testCommand 是七个独立调用以 `&&` 串联。
6. 探针日志含本机绝对路径与机器信息，目录合计约 3.9 MB（`du`；最大的三个：`shard-03-runtime.log` 1.5 MB、`shard-05b-renderer-CORRECTED-FILTER.log` 0.7 MB、`shard-06-mobile-renderer.log` 0.27 MB）。按「本机绝对路径不入仓库内容」的工程红线，不宜原样提交；是否入库由宿主裁决。
7. `.tree-plant/` 被 `.gitignore:165` 忽略，运行配置是本地文件、不入 git；「运行配置自动在任务根内」只对本地生效。
8. 修正后的 testCommand 整链约 55 s。全局规范要求单测耗时预算显式登记并由门禁检查；本仓库的预算数字与门禁位置未核实。
9. E2E-CHATLOG-03 / 12 的 `run` 命令在 `session-log/` 删除后的可用性未核实（探针本体在接口簇范围）。
10. `check-session-hidden-surface` 对新快照字段的潜在命中（例如字段名含 `surface` 或 `hidden`）只做了语义分析，未用样本实测。

---

## §4 供 root 前修正的清单

| # | 对象 | 现状 | 修正 | 依据 |
|---|---|---|---|---|
| 1 | `.tree-plant/chat-log-filelog.json` testCommand 第 5 分片 | `pnpm --filter @taiji/renderer exec vitest run src`（空操作，exit 0） | `@taiji/renderer` → `@taiji/frontend` | E-02 |
| 2 | 同文件 typecheckCommand 第一段 | 六过滤链含 `@taiji/renderer`（该包被跳过） | `@taiji/renderer` → `@taiji/frontend` | E-09 |
| 3 | testCommand 每段的 `\| tail -n 6` | runtime 分片的汇总行被汇总后输出挤出窗口 | 改为 `\| grep -E "^ *(Test Files\|Tests) \|FAIL \|No projects matched\|ERR_PNPM"`（`pipefail` 下 pnpm 与 grep 任一非零即红，fail-closed） | E-04 |
| 4 | 基线红测三例 | renderer 2 例（`useSidebar.test.ts:173`、`useGlobalShortcuts-forward-keys.test.ts:480`）、mobile-renderer 1 例（`chat-screen.test.ts:282`） | 宿主裁决：root 前独立提交修掉，或在 design 登记为「替换前提交上的已知红」。不修的后果 = 整链在第 6 分片中止，host-internals 分片永不执行 | E-03、E-32 |
| 5 | testCommand 第 3 分片的 runtime 覆盖面 | 三前缀漏掉任务根内 `packages/runtime/src/transport/`（11 个测试文件，含 `chat-log-handler.test.ts`） | 至少追加 `src/transport`；`src/__tests__/`（65 个）是否纳入由宿主定。不建议直接改整包：`packages/runtime/scripts/vitest-run.mjs` 头注登记整包满并行约 4 分钟且会触发既有竞态 | E-05 |
| 6 | design U6 登记号范围 | 「E2E-CHATLOG-01～11」 | 改为「01～12」，并把第 12 条（唯一 CI 可跑、资产在任务根）纳入就地改造 | E-16 |
| 7 | `sources.md` §四第 3 行 runner 调用形态 | 「`node <scenario>.mjs`」 | 改为「`node .agents/skills/verify-taiji/scripts/run.mjs <scenario.mjs> --artifacts-dir <dir>`，或经仓内薄壳 `node e2e/chat-log/<case>.mjs --repo . --artifacts-dir <dir>`」；补一句「剧本文件直接执行 exit 0 且零断言」作反例 | E-11 |
| 8 | `sources.md` §四第 2 行「装配四包」、design FL-40「只含 … ui」 | 与配置不符（7 个过滤名） | 两处同步更新为现状；FL-40 的备注改写为「已补三包，但 renderer 包名错（见 U7 修正）」 | E-08 |

不需修正、但 root 应带上的事实：pi 1.0.0 三重一致（E-27）；pre-commit 钩子与 HEAD 一致（E-26）；四条 constraints 原文与 12 条 CHATLOG rule 清单已在本文留底；U1 的恢复素材边界见「dev-0.13.8 msg-id-mapper」节的差异表。

## 探针输出索引

`fact-check.parts/probe-environment/`：

| 文件 | 内容 |
|---|---|
| `shards-summary.log` | 七分片（含 renderer 配置态 / 修正态对照）的 exit、耗时、tail -n 6 |
| `shard-01-shared.log` … `shard-07-host-internals.log`、`shard-05-renderer-CONFIGURED-FILTER.log`、`shard-05b-renderer-CORRECTED-FILTER.log` | 各分片完整输出 |
| `rerun-renderer-2files.log`、`rerun-renderer-2files-2.log`、`rerun-mobile-chat-screen.log` | 三例失败的确定性复跑 |
| `tc-summary.log`、`tc-A-configured-chain.log`、`tc-B-configured-host-internals.log`、`tc-A2-corrected-chain.log`、`tc-pkg-*.log` | typecheck 两段配置态、修正链、逐包分解 |
| `validators-summary.log`、`validator-validate-e2e-map.log`、`validator-validate-constraints.log`、`validator-hidden-surface.log`、`validator-platform-divergences.log`、`validator-select-staged.log`、`validator-select-check.log` | 四个登记校验脚本与选择器两种门禁模式 |
| `validator-pi-semantics.log`、`validator-chat-log-completeness.log`、`validator-cross-process-literals.log` | 清单外三项相关机检的基线 |
