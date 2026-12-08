# 事实核查文档

## §0 文档地位

本文 = fact-check.md 正典；三份分册（fact-check.parts/interfaces.md、environment.md、premises.md）为其证据正文（原文粘贴与探针输出在分册；probe-*/ 为探针输出，已 gitignore）。证据列的路径 = 仓根相对裸路径（gate 按任务仓根解析；`dist/` 简写已展开）。

## 环境盘点

转录自 `sources.md` §四（2026-12-01 于合并提交 `61d36addd` 后核实；runner 调用形态一行宿主已按环境簇实测改写），每行附 D2 环境簇实测结论（见分册 environment §1）。

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | 子包 vitest：`pnpm --filter @taiji/shared\|@taiji/core\|@taiji/runtime\|@taiji/ui exec vitest run src`（运行配置 testCommand 已装配）；运行配置另有 testTimeoutMs 900000 | 「已装配」只对命令形态成立。配置原样的第 5 分片 `@taiji/renderer` 是空操作（包名实为 `@taiji/frontend`，pnpm 打印「No projects matched the filters」后 exit 0），renderer 测试被静默跳过——宿主已修正为实名（E-02）。七分片实测 passed 数与耗时（探针 `shards-summary.log`）：shared 68 文件 / 1065 用例 / 2.12 s；core 119 / 3116（+4 todo）/ 5.12 s；runtime 三目录 76 / 2327（+8 skipped）/ 7.47 s；ui 46 / 664 / 6.95 s；renderer（包名修正对照）151 文件 / 3489 用例 / 24.35 s；mobile-renderer 40 文件 / 384 用例 / 8.12 s；host-internals 4 / 35 / 0.95 s。修正后整链约 55 s，远小于 testTimeoutMs。环境簇实测时 renderer 2 例、mobile-renderer 1 例失败，均为陈旧断言（见 packages/renderer/src/__tests__/composables/useSidebar.test.ts:173、 packages/renderer/src/__tests__/shell/useGlobalShortcuts-forward-keys.test.ts:480、 packages/mobile-renderer/src/screens/__tests__/chat-screen.test.ts:282），已由宿主修复转绿〔renderer 3489/3489、mobile 384/384〕。runtime 分片原三前缀漏 `src/transport/`（11 个测试文件）——宿主已追加 `src/transport`；`src/__tests__/`（65 个）未纳入。**已知残余**：每段 `\| tail -n 6` 在 runtime 分片看不到 `Test Files / Tests` 汇总行（汇总后仍有 `A1 PASS…A24 PASS` 与 JUNIT 行占满窗口），仅观测性，不阻断（E-04） |
| 类型检查入口 | 子包 `typecheck` 脚本（shared/core/runtime 用 tsc，ui/renderer/mobile-renderer 用 vue-tsc）；运行配置 typecheckCommand 装配四包 | 脚本形态 = 事实（E-07）。「装配四包」与配置不符：配置有 7 个过滤名（六过滤链 + host-internals），renderer 同样因包名错被跳过——宿主已修正为 `@taiji/frontend`（E-08 / E-09）。基线全绿（E-10）。耗时三个数字：配置原样链 27.31 s + host-internals 3.77 s；包名修正链 29.5 s。逐包分解：shared 1.85 s / core 3.77 s / runtime 15.42 s / ui 5.21 s / renderer 8.43 s / mobile-renderer 4.23 s / host-internals 3.77 s。任务书记「三段」，配置实际两段（一条六过滤链 + host-internals `exec tsc`）。`sources.md` 本行「装配四包」未同步（不在本次可写范围） |
| 真机验证入口 | `.agents/skills/verify-taiji/`（剧本经 runner 驱动：`node <verify-taiji>/run.mjs` 或仓内薄壳 `e2e/chat-log/*.mjs`；直接 `node <scenario>.mjs` 是假绿——剧本只导出 meta 与 run(ctx)，直跑退出码 0 零断言〔D2 环境簇实测〕；退出码 fail=1 / degraded=0，verdict.json 落 artifactsDir）+ `select-affected-e2e` 选择受影响 case；原运行已交付 10 个 chat-log 真机场景（e2e/chat-log/ ↔ .agents/skills/verify-taiji/scenarios/ 的 chat-log-* 场景实体 ↔ e2e-map 登记） | 目录、退出码主语义、verdict 落点、10 场景三向对应均为事实（E-12～E-15）。原登记「`node <scenario>.mjs`」= 虚构：直跑 exit 0、输出 0 字节（E-11），宿主已改写本行（runner 假绿修正）。补全：`--strict` 时 degraded=2，参数非法 / scenario 不存在 = 2；`select-affected-e2e` 默认 base `origin/main` 是陈旧 ref（仓库只有 `github` remote），范围核对须显式 `--base`；e2e-map CHATLOG 域实为 12 条 rule（10 条 L2.5 + 2 条 L1，第 12 条唯一 `ci.runnable: true`），10 指真机场景数 |
| 登记清单 | `docs/testing/e2e-map.json`（校验 `node scripts/validate-e2e-map.mjs`；pre-commit `--staged` 防漏登记）、`docs/constraints.json`（`node scripts/validate-constraints.mjs`）、`docs/architecture/data-source-registry.md`、`scripts/check-session-hidden-surface.mjs`（hidden 字段登记）、`.githooks/check_platform_divergences.py`（平台分支登记）；pre-commit 全量门禁在提交时强制 | 六项全部在场且基线绿（E-20～E-26）。四登记脚本实测：`validate-e2e-map.mjs` exit 0 / 0.052 s（245 条 rule）；`validate-constraints.mjs` exit 0 / 0.047 s（168 条）；`check-session-hidden-surface.mjs` exit 0 / 0.371 s；`check_platform_divergences.py` exit 0 / 0.056 s；另 `select-affected-e2e.mjs --staged` 0.055 s、`--check` 0.175 s（117 / 245）。pre-commit 接线位置已定位，生效钩子与 HEAD 的 `install-hooks.sh` 内嵌主体逐字节一致（E-26）。两处语义精确化：`--staged` 防漏登记归属 `select-affected-e2e.mjs`（E-21）；`check-session-hidden-surface.mjs` 的职责是会话 `hidden` 字段退场 + `surface` 读取点白名单，新增代码出现名为 `hidden` / `surface` 的键或属性访问即红（E-24）。清单外三项与设计直接相关的机检：`check-pi-semantics.mjs`（新增四条登记须过门禁）、`check-chat-log-completeness.mjs`（C-state-24 的 hook）、`check-cross-process-literals.mjs`（U1 恢复写入必经）（E-31） |

环境事实（root 应带上）：pi 1.0.0 三重一致（`node_modules` 包版本 = `1.0.0`；`<workspace>/.pi-binary-cache/` 含 `pi-1.0.0-darwin-arm64`； scripts/prepare-pi-resources.sh:17 `PI_VERSION="${1:-1.0.0}"`；根 package.json:41 与 packages/runtime/package.json:37 均精确版本）（E-27）。

## 论据三分类表

统一总表（三簇分册收割；分类按模板三值归一；证据列 = 仓根相对路径:行号，无法定位单锚的行指向分册文件）。原文粘贴与完整数字见分册同编号行。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| V-01 | FL-10：「stdout 帧的 与文件 entry 的 是同一对象引用， 结果相同」（role ∈ {user, assistant, t | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-02 | design.md 第 165 行：「其中的 （user / assistant / toolResult / system / custo | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:743； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:948 | 分册同编号行 |
| V-03 | 核实点 1 的「含 runtime 自加字段差异」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-04 | FL-07：「：先 再 再 slice，返回 」；U2「序列化量与窗口无关」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-05 | FL-06：「 在出口被改写成纯增量」 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:23 | 分册同编号行 |
| V-06 | 核实点 3「runtime 当前消费的是哪个字段」 | 事实 | packages/runtime/src/infra/pi/event-adapter.ts:191 | 分册同编号行 |
| V-07 | design.md 第 186、390 行：「新 runtime 没看到 ，而 stdout 上的 只有增量，无法重建在途内容」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-08 | FL-23：「 的 taiji 调用点：、、、、、」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-09 | design.md 第 247 行：「pi RPC 暴露的导航入口带标签，无标签形态只在 taiji 自带扩展的调用点出现」 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:298 | 分册同编号行 |
| V-10 | 核实点 4「 命令上下文是否暴露给任意扩展」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-11 | FL-08：「stdout 无事件待 D2」 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3307 | 分册同编号行 |
| V-12 | FL-22（dev-0.13.8 形态）：「以 写映射（第 98～117 行）」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-13 | FL-22 / R-7（当前合并版）：「当前分支已删（）」 | 事实 | extensions/taiji/host-internals/src/msg-id-mapper.ts:13 | 分册同编号行 |
| V-14 | FL-21：「 读 custom entry 与 两源；其读者清单」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-15 | design.md 第 180 行「user 的 key 经现有 得 」；api.md 第 106 行「 = 别名 ?? ?? entryI | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-16 | U1 裁决「恢复 dev-0.13.8 的 写入」与 F-S1 静态扫描的关系 | 事实 | packages/core/probes/chat-log/static-scan.mjs:259 | 分册同编号行 |
| V-17 | 核实点 6：原运行 第 102～133 行数据行数（D1 记 32，派发口径 31） | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-18 | FL-14（签名）/ 核实点 7： 是否 async、窗口读经哪个函数、reply 字段 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-19 | FL-14（可达性）：「两个快照请求的 reply 可能乱序」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-20 | api.md「快照装配……三个入口共用」与 现状不变量 | 事实 | packages/runtime/src/transport/session-message-handler.ts:1155 | 分册同编号行 |
| V-21 | FL-16（ 行）：承载五规则 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-22 | FL-16：「 / （、）承载五规则、待缺缓冲、纪元分支」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-23 | 核实点 9：适用性表四处证据引用 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-24 | FL-05：「stdout 写入是异步 promise 链（）」；「文件先于 stdout 可读」时序 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/output-guard.js:71； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:812 | 分册同编号行 |
| V-25 | FL-09：「 三处调用点……均不在流式过程中」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-26 | FL-11：「 事件流顺序 ≡ entry 追加顺序」「 id 恒缺省」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-27 | FL-12（行号）：、、 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-28 | FL-13： 按 limitTurns / maxBytes 选窗（） | 事实 | packages/runtime/src/services/session/history-reader.ts:159 | 分册同编号行 |
| V-29 | FL-15（调用行）/ 核实点 9： 在 WS listen 后并行启动 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-30 | FL-17（行号）： / / 以总线 seq 为基线 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-31 | FL-20：runtime 已 import core 群（） | 事实 | packages/runtime/src/infra/pi/message-converter.ts:33 | 分册同编号行 |
| V-32 | FL-24：live 专任帧各自的派生行是否同时由某 entry 类型承载 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-33 | FL-25： 在 runtime 的现有职责 = 其它域失效信号 + chat 记录 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-34 | FL-26：toolResult 确认与 的幂等由 承接（） | 事实 | packages/core/src/domain/chat/apply-entry.ts:136 | 分册同编号行 |
| V-35 | FL-27： 类型字段全集与 / / 写点 | 事实 | packages/shared/src/message.ts:802 | 分册同编号行 |
| V-36 | FL-28：「现有 / 可承载在途三态与块全量体；随 删除后的迁移落点」 | 事实 | packages/runtime/src/services/session/event-interpreter-inflight-tracker.ts:18（InflightTracker 迁出后挂点；原 session-log 内定义行见分册 V-36）； packages/runtime/src/services/session/event-interpreter-block-tracker.ts:13 | 分册同编号行 |
| V-37 | FL-29：重同步入口全集 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-38 | FL-30： 的参数形态（三参 / 四参） | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-39 | FL-31：（） | 事实 | packages/core/src/domain/chat/derive-status.ts:54 | 分册同编号行 |
| V-40 | FL-32： 状态主题的 turn 相位集合（） | 事实 | packages/runtime/src/services/message-bus/message-bus.ts:269； packages/shared/src/protocol.ts:3094； packages/shared/src/protocol.ts:3094 | 分册同编号行 |
| V-41 | api.md 第 44 行、design.md 第 171 行：非消息类行清单含「bash_execution」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-42 | api.md 第 25 行： reply | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-43 | api.md 第 20 行： 请求 payload「（不变）」；reply 新字段清单 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-44 | design.md 第 28、288、300、367 行：「 全部（删除）」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-45 | design.md 第 120 行：「日志身份（logIdentity）= 文件首行 entry id」；第 179 行「」 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| V-46 | design.md 第 171 行非消息类行清单 | 事实 | docs/chat-log-filelog/fact-check.parts/interfaces.md | 分册同编号行 |
| E-01 | 运行配置 testCommand 含七个分片：shared / core / runtime 三目录 / ui / renderer / m | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-02 | renderer 分片按配置可执行到 的测试 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-03 | 七分片在基线上全绿 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-04 | 每分片的 输出足以判读红绿 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-05 | runtime 三目录分片覆盖任务根内全部 runtime 路径 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-06 | 运行配置 testTimeoutMs = 900000 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-07 | shared/core/runtime 的 typecheck 用 tsc；ui/renderer/mobile-renderer 用 vu | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-08 | typecheckCommand「装配四包」（sources §四第 2 行）；「只含 shared / core / runtime（4  | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-09 | typecheckCommand 覆盖 renderer 类型检查 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-10 | typecheck 基线全绿 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-32 | 三例红测是陈旧断言（生产代码变更后测试未同步），不是产品缺陷 | 推断 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-11 | 剧本 runner 的调用形态是「」 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-12 | 退出码 fail=1 / degraded=0 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-13 | verdict.json 落 artifactsDir | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-14 | 选择受影响 case | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-15 | 原运行已交付 10 个 chat-log 真机场景，三向一一对应 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-16 | U6：「保留 e2e-map 登记号 E2E-CHATLOG-01～11」覆盖全部 CHATLOG 登记 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-17 | 剧本实体备份 = | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-18 | faux 响应脚本支持 / / / | 事实 | packages/runtime/src/__tests__/fixtures/faux-llm-ext.ts:67 | 分册同编号行 |
| E-19 | faux 旋钮 / | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-20 | 由 校验 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-21 | pre-commit 防漏登记 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-22 | 由 校验 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-23 | 是登记义务 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-24 | = 「hidden 字段登记」 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-25 | 无 staged 改动时零成本放行 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-26 | pre-commit 全量门禁在提交时强制 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-29 | 的 C-state-21 / C-state-23 / C-state-24 / C-data-30 条目在场 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-30 | 基线通过 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-31 | 三项与本设计改写直接相关的机检未列入登记清单 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-27 | pi 实装版本 1.0.0（三重） | 事实 | scripts/prepare-pi-resources.sh:17； package.json:41； packages/runtime/package.json:37 | 分册同编号行 |
| E-28 | dev-0.13.8 的 写入函数在 「第 98～117 行」，U1 按此恢复 | 事实 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| E-33 | vitest 位置参数为子串匹配， 会连带命中 目录 | 推断 | docs/chat-log-filelog/fact-check.parts/environment.md | 分册同编号行 |
| FL-01 | ：先扩展事件，再公开事件，之后 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:734 | 分册同编号行 |
| FL-02 | 落盘：首 flush 前缓冲、首次 全量写、之后 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:794 | 分册同编号行 |
| FL-03 | 先 再 ； 内 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:815 | 分册同编号行 |
| FL-04 | 发出点仅 5 处 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-05 | RPC 模式 stdout 写入是异步 promise 链 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/core/output-guard.js:67 | 分册同编号行 |
| FL-06 | 出口改写成纯增量 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:16 | 分册同编号行 |
| FL-07 | 先 再 再 slice | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-08 | 带标签 / 无标签导航形态；stdout 无事件 | 事实 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240 | 分册同编号行 |
| FL-09 | 三处调用点均不在流式中 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-10 | stdout 帧 ≡ 文件行 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-11 | event-adapter 注释「事件流顺序 ≡ entry 追加顺序」「id 恒缺省」 | 事实 | packages/runtime/src/infra/pi/event-adapter.ts:1311 | 分册同编号行 |
| FL-12 | 续扫与残尾处理可复用为尾读器行解析 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-13 | 按 limitTurns / maxBytes 选窗 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-14 | 为 async，reply 可能乱序 | 事实 | packages/runtime/src/transport/session-message-handler.ts:838 | 分册同编号行 |
| FL-15 | 与渲染端订阅并行 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-16 | / 承载五规则 | 事实 | packages/core/src/domain/chat/store.ts:537 | 分册同编号行 |
| FL-17 | / / 以总线 seq 为基线 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-18 | 生产代码零命中 | 事实 | packages/renderer/src/stores/btw-replay.ts:7 | 分册同编号行 |
| FL-19 | 规则 2 已退役 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-20 | runtime 已 import core 群 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-21 | 读两源 | 事实 | packages/runtime/src/infra/pi/entry-tree-builder.ts:89 | 分册同编号行 |
| FL-22 | dev-0.13.8 msg-id-mapper 以 写映射；当前分支已删 | 事实 | extensions/taiji/host-internals/src/msg-id-mapper.ts:14 | 分册同编号行 |
| FL-23 | 的 taiji 调用点 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-24 | live 专任帧是否同时由某 entry 类型承载 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-25 | pi 在 runtime 的现有职责 | 事实 | packages/runtime/src/infra/pi/event-adapter.ts:1699 | 分册同编号行 |
| FL-26 | 承接 toolResult 双喂 | 事实 | packages/core/src/domain/chat/apply-entry.ts:136 | 分册同编号行 |
| FL-27 | 类型字段全集 | 事实 | packages/shared/src/message.ts:802 | 分册同编号行 |
| FL-28 | / 可承载在途三态 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-29 | 重同步入口全集 | 事实 | packages/renderer/src/composables/features/sidebar/useSidebar.ts:568 | 分册同编号行 |
| FL-30 | 两壳 参数形态 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-31 | ADR-0201 与 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-32 | 状态主题的 turn 相位集合 | 事实 | packages/shared/src/session-occupancy.ts:24 | 分册同编号行 |
| FL-33 | 条目格式与检查脚本 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-34 | 约束 C-state-21～26、C-data-30、C-data-12 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-35 | 数据源登记 #99～#104 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-36 | e2e-map E2E-CHATLOG-01～12 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-37 | verify-taiji runner 契约与 faux 旋钮 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-38 | 10 个场景实体与薄壳一一对应 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-39 | 与基线文件 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| FL-40 | 运行配置 testCommand / typecheckCommand 只含 shared / core / runtime / ui | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-1 | role + 内容摘要配对，文件领先进缓冲不告警 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-2 | 快照接受条件三元比较 instance / n / watermark | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-3 | 保留 记录与现行 派生 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-4 | 的 直接读文件 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-5 | 同拍配对成功时 替换为文件 entry | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-6 | leafId 取数放在同步段之前 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-7 | user 消息重载 key 来源 → U1 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-8 | 「streaming 保持到回合末尾」规则已删 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-9 | 新增 推送帧 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-10 | 行号漂移 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-11 | 保留 leafId 核对 + 尾读断链检测 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |
| R-12 | 对账表「31 行」vs 32 个数据行 | 事实 | docs/chat-log-filelog/fact-check.parts/premises.md | 分册同编号行 |

## 外部接口核实表

转录接口簇 §1 全表（46 条，全部为事实；原文粘贴见分册 interfaces §1 同编号行）。

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| I-01 pi 公开事件 `message_end`（stdout 帧） | `_handleAgentEvent` 先发扩展事件，再同步调用全部监听者 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:736； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:638 | F-C5, F-C1, F-I1 |
| I-02 stdout 帧序列化 | RPC 模式监听者调用 `output(toJsonEvent(event))`；`message_end` 原样透传 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:266； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:29； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/jsonl.js:10； node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:17 | F-C5 |
| I-03 stdout 写入时序 | 字符串同步生成；写入管道经 promise 链延后 | node_modules/@earendil-works/pi-coding-agent/dist/core/output-guard.js:71 | F-C5, F-C3 |
| I-04 pi 文件追加（普通消息） | `appendMessage(event.message)` 同步落盘 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:750； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:812； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:803； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:827 | F-C5, F-R1 |
| I-05 pi 文件追加（custom 消息） | 四个字段被复制进另一形状的 entry；文件行无 `message` | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:743； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:947 | F-C5, F-R1 |
| I-06 pi 静默追加的 `message` 行（bashExecution） | 直接 `appendMessage`，不发 `message_end`；流式期间缓存到级联结束 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3102； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3130； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3086 | F-R1, F-R3, F-C5 |
| I-07 pi 会话文件 entry 类型全集 | 12 种；不存在 `bash_execution` 类型 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:128 | F-R1 |
| I-08 pi entry id 形态 | 8 位十六进制随机串；`uuidv7` 只用于会话 id | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:23； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:13 | F-I1 |
| I-09 pi RPC `get_entries` | 先全量过滤复制，再 `findIndex`，再 `slice`；返回含 `leafId`；`since` 找不到即报错 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:505； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1108； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1098 | F-C5, F-N1 |
| I-10 runtime 调 `get_entries` 的入口 | 现成方法，`since` 可选；撤回流程已无 `since` 全量调用 | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-R1 |
| I-11 pi RPC `message_update` 形态 | 出口只留 `usage` 与 `assistantMessageEvent`，`partial` 被剥离 | node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:23； node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:13 | F-C10 |
| I-12 runtime 消费 `message_update` 的字段 | 只读 `event.assistantMessageEvent` 的 `type` / `delta` / `contentIndex`；顶层 `usage` 未读 | packages/runtime/src/infra/pi/event-adapter.ts:191 | F-T1 |
| I-13 在途内容是否经 RPC 可得 | 不可得：循环上下文是状态数组的拷贝；`get_state` 不含 `streamingMessage`；`get_messages` 只含已完成消息 | node_modules/@earendil-works/pi-agent-core/dist/agent.js:299； node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:403； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:357； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:535； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1176 | F-C10 |
| I-14 pi 树导航入口 | RPC 命令清单无导航；仅扩展命令上下文 `ctx.navigateTree`，`label` 可选 | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:298； node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:306 | F-C5, F-S3 |
| I-15 pi 无标签导航的文件与事件表现 | 只改内存 `leafId`；`session_tree` 只发扩展运行器，不进公开事件 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1165； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3297； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3308 | F-C5 |
| I-16 pi 带标签导航 | `appendLabelChange` 追加 `label` 行，`parentId` = 导航后的叶子 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1038； node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3301 | F-S3, F-C5 |
| I-17 pi 整文件改写 `_rewriteFile` | 三处调用点：空文件初始化、版本迁移、派生新会话文件 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:678； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:723； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1283 | F-C5 |
| I-18 pi 扩展装载范围 | taiji 启动 pi 恒带 `--no-extensions` + 白名单 `--extension` | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-S1, F-C5 |
| I-19 host-internals `__taiji_nav__` | 全仓唯一 `ctx.navigateTree` 调用，带标签 | extensions/taiji/host-internals/src/host-commands.ts:67 | F-S3 |
| I-20 runtime transport `session.history` | async；两条路径：日志快照同步回复 / 文件直读 `await getHistory` | packages/runtime/src/transport/session-message-handler.ts:838； packages/shared/src/protocol.ts:1159 | F-T1, F-C3, F-N1 |
| I-21 WS 请求分发方式 | 逐帧并发，不等待上一条处理完 | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-C3, F-T1 |
| I-22 runtime transport `session.subscribe` | 请求 `{ sessionId, fromSeq?, reason? }`；reply 含 `snapshot / stateSnapshot / lastSeq / gap / records / epoch / watermark / inflight / notices / noticeDiagnostics / fileChanges`；方法体现状无 await | packages/runtime/src/transport/session-message-handler.ts:1122 | F-T2, F-C2, F-C7 |
| I-23 runtime transport `notice.append` | 仅允许 `mobile-action`；要求日志已建立（epoch > 0）；reply `{ sessionId, seq, epoch, key }` | packages/runtime/src/transport/session-message-handler.ts:1223 | F-R3 |
| I-24 runtime transport `client.ack` | 水位 = 总线 seq；转给 bus 出站合并层 | packages/runtime/src/transport/session-message-handler.ts:1275； packages/core/src/coordination/subscription-state.ts:47 | F-K1 |
| I-25 runtime transport `body.subscribe` | 读 `chatLog.blockText`（待删除模块的 `InflightTracker`） | packages/runtime/src/transport/session-message-handler.ts:1288 | F-P4 |
| I-26 runtime transport `session.logDump` | 请求只有 `sessionId`；reply = `chatLog.dump()` | packages/runtime/src/transport/session-message-handler.ts:1206 | F-R1 |
| I-27 runtime 翻译层 `handleMessageEnd` | 允许 role 集合不含 custom（custom 走 `customType` 判定）；不改消息体，只加外层 `entry` 包装与 payload 字段 | packages/runtime/src/infra/pi/event-adapter.ts:1304； packages/runtime/src/services/session/event-interpreter.ts:897 | F-C5, F-C6, F-I1 |
| I-28 runtime 翻译层 `handleEntryAppended` | 两种产物：`chat-log-entry`（入日志，不广播）+ `record-entry-appended`（仅 `type:"custom"`，触发派生缓存失效） | packages/runtime/src/infra/pi/event-adapter.ts:1705 | F-R1 |
| I-29 runtime `handleMessageStart` | user / system / toolResult / custom 的分流点 | packages/runtime/src/infra/pi/event-adapter.ts:1211 | F-T1 |
| I-30 交互层对 `session-log/` 的依赖 | `delta-batch-bus.ts` 值引用 `session-log/config.js`；`InflightTracker` 定义在 `session-log.ts`；`BlockTextTracker` 在 `session-log/` 之外 | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-S1, F-P1, F-C10 |
| I-31 core store `applySnapshotTo` | 快照五规则；行区间 537-615 | packages/core/src/domain/chat/store.ts:537 | F-C3, F-C1, F-M1 |
| I-32 core store `applyRecord` / `applyRecordAt` | 门控在 `applyRecord`（716-778）；`applyRecordAt`（781-785）只做派发 + 登记 + 推进 | packages/core/src/domain/chat/store.ts:781 | F-C4, F-C3 |
| I-33 core 折叠状态类型 | 六字段；无待缺缓冲字段 | packages/core/src/domain/chat/store-types.ts:58 | F-C4 |
| I-34 core `reconcileHistory` | 四参（第四参可选） | packages/core/src/domain/chat/store.ts:856 | F-C11 |
| I-35 core 入站缺口判定三函数 | 以总线 seq 为基线 | packages/core/src/coordination/route-inbound.ts:207； packages/core/src/coordination/subscription-state.ts:227 | F-C2, F-S2 |
| I-36 core `Message` 类型关键字段 | `id` / `timestamp` / `piEntryId` / `durableKey` | packages/shared/src/message.ts:802 | F-I1 |
| I-37 重载路径 `Message.id` 来源 | `baseId` = entryId 或下标派生；`taijiMsgId` 只进 `durableKey` | packages/core/src/domain/chat/apply-entry-convert.ts:396 | F-I1 |
| I-38 `taiji.client-msg-id` 读者 | 旧形态兼容读：`buildClientUuidMap`；新形态：`buildClientUuidMapFromMessages`；合并后只喂 `backfillSegments`（改 `content`） | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-I1, F-R3 |
| I-39 host-internals msg-id-mapper（当前合并版） | custom entry 写入已退役；只留 `input` 钩子与待处理槽 | extensions/taiji/host-internals/src/msg-id-mapper.ts:15 | F-I1, F-S1 |
| I-40 host-internals msg-id-mapper（dev-0.13.8 版） | 写入延后到 user `message_end` 之后的下一个钩子；`userEntryId` 取那时的 `getLeafId()` | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-I1 |
| I-41 身份写入侧静态扫描 | 两项检查断言零写入；恢复 `taiji.client-msg-id` 写入会转红 | packages/core/probes/chat-log/static-scan.mjs:259 | F-S1 |
| I-42 renderer 重同步入口 | 桌面侧栏四处注册、`startEntryHistoryPull`、`refreshHistory`；mobile `connected` watch；btw 回放 | docs/chat-log-filelog/fact-check.parts/interfaces.md | F-T1, F-T2, F-C11 |
| I-43 回合在途相位集合 / occupancy | 相位类型在 shared 协议；message-bus 该区间只是键映射登记 | packages/core/src/domain/chat/derive-status.ts:54； packages/shared/src/protocol.ts:3094； packages/runtime/src/services/message-bus/message-bus.ts:285 | F-C8, F-R3 |
| I-44 runtime 启动 reattach | WS listen 后并行启动，不等待 | packages/runtime/src/index.ts:1896 | F-T2 |
| I-45 runtime 既有文件活跃路径读取 | 假设文件尾即叶子；`computeActivePathEntries` 需要全量 entry | packages/runtime/src/infra/pi/session-file-utils.ts:632 | F-C5 |
| I-46 `notice.append` RPC 注册行 | 适用性表 ③ 引用 | packages/runtime/src/transport/session-message-handler.ts:281 | F-R3 |
| I-47 host-internals msg-id-mapper 订阅 `message_start` 钩子 | flush 触发点之一：消费待写映射队列，`userEntryId` 按对象身份反查优先、`ctx.sessionManager.getLeafId()` 代理兜底（「下一个钩子时的 getLeafId() 即 user entry id」时序假设的核实行，见 INF-06 b）；映射经 `pi.appendEntry("taiji.client-msg-id", { clientUuid, userEntryId })` 写入（写入口核实行） | extensions/taiji/host-internals/src/msg-id-mapper.ts:132 | F-I1 |
| I-48 host-internals msg-id-mapper 订阅 `turn_end` 钩子 | 同 I-47 的 flush 触发点：回合结束时补写队列中已配对的映射 | extensions/taiji/host-internals/src/msg-id-mapper.ts:133 | F-I1 |
| I-49 host-internals msg-id-mapper 订阅 `agent_end` 钩子 | 同 I-47 的 flush 触发点：agent 结束时补写队列余量，映射不滞留到下一回合 | extensions/taiji/host-internals/src/msg-id-mapper.ts:134 | F-I1 |

## §4 虚构处置表

全部虚构 / 推翻条目 18 条（接口 7 + 环境 9 + 前提推翻 2）。「处置」列指向 `design.md`「修订记录」的序号（D-xx）。环境簇的虚构多为原运行登记而非本设计正文，处置按「登记不适用 / 已由宿主修正」。

| 编号 | 虚构内容 | 依赖它的设计位置 | 处置 |
|---|---|---|---|
| V-02（接口） | stdout 帧与文件行的 `message` 对 `custom_message` 也是同一对象，可按 role + 摘要配对 | design.md 尾读器步骤 1、步骤 3「消息类行」 | 已改：配对取值规则按类分两条，`custom_message` 按 `{customType, content}` 两侧分别取值（D-01） |
| V-08（接口） | FL-23 列出的九处都是 `navigateTree` 调用点，是否带标签待 D2 | design.md 层归属取舍「活跃路径核对」行、R-2、R-11、FL-23 | 已改：实际调用仅 extensions/taiji/host-internals/src/host-commands.ts:67 一处且带标签 `taiji:revoked`，其余 11 处是注释；核对维持必做，理由改为防未来扩展（D-02、D-14） |
| V-09（接口） | 「pi RPC 暴露的导航入口带标签」 | design.md 状态转移表「无标签树导航、其后无追加」行 | 已改：RPC 无导航命令，导航只经扩展命令上下文 `ctx.navigateTree`（`label` 可选）（D-02） |
| V-15（接口） | 「user 的 key 经现有 `buildClientUuidMap` 得 `u-<clientUuid>`」是现有行为 | design.md 同步段 ④；api.md 命令/对账表 user 行、`ConfirmedEntry` | 已改：`Message.id = alias ?? clientUuidMap.get(entryId) ?? entryId`，映射值自带 `u-` 前缀，写明为新增写点并配单测锁前缀（D-03） |
| V-22（接口） | `applyRecordAt` 承载记录门控与纪元分支；core 有待缺缓冲 | design.md 适用性表 ①、主干内容、派生规则节末句、FL-16；api.md 挂点表 core 投影折叠器行 | 已改：门控与纪元分支标 `applyRecord`（716-778），`applyRecordAt` 不改；删除清单去掉「待缺缓冲」（D-07） |
| V-41（接口） | 非消息类行清单含 `bash_execution` entry 类型 | design.md 尾读器步骤 3、§7 表 bash 行；api.md 帧表、对账表 bash 行 | 已改：形态为 `type:"message"` + `message.role:"bashExecution"`，不进配对，直接确认（D-05、D-18） |
| V-42（接口） | `notice.append` reply `{ key, afterOrdinal }`；无「日志未建立」前置 | design.md 协议表「沿用」行；api.md 命令表 `notice.append` 行 | 已改：reply 补 `sessionId`；前置改写为「会话尾读状态已建立」，不满足即拒绝 + 错误 reply（D-06、D-16） |
| E-02（环境） | renderer 分片按配置可执行到 `packages/renderer` 的测试 | 运行配置 testCommand 第 5 分片；design.md FL-40、U7 | 已由宿主修正（配置改 `@taiji/frontend`）；设计侧 FL-40 改判「已落地 2026-12-01」、U7 补记（D-14） |
| E-03（环境） | 七分片在基线上全绿 | 环境盘点第 1 行 | 登记不适用（基线状态，非设计正文）：三例陈旧断言已由宿主修复转绿（renderer 3489/3489、mobile 384/384）；本文 §1 登记 |
| E-04（环境） | 每分片的 `tail -n 6` 输出足以判读红绿 | 运行配置 testCommand 每段 | 登记不适用（配置观测性）：已知残余，runtime 分片汇总行不可见，不阻断；本文 §1 登记 |
| E-05（环境） | runtime 三目录分片覆盖任务根内全部 runtime 路径 | 运行配置 testCommand 第 3 分片 | 已由宿主修正（追加 `src/transport`）；`src/__tests__/` 是否纳入宿主定；本文 §1 登记 |
| E-08（环境） | typecheckCommand「装配四包」；design FL-40「只含 … ui」 | `sources.md` §四第 2 行；design.md FL-40 | 已由宿主修正配置；设计侧 FL-40 改判已落地（D-14）；`sources.md` 第 2 行文字未同步（不在本次可写范围，报告给宿主） |
| E-09（环境） | 配置原样的 typecheck 覆盖 renderer | 运行配置 typecheckCommand | 已由宿主修正（`@taiji/frontend`）；本文 §1 登记 |
| E-11（环境） | 剧本 runner 的调用形态是「`node <scenario>.mjs`」 | `sources.md` §四第 3 行 | 已由宿主修正（改写为经 runner 或仓内薄壳，并记直跑假绿为反例）；本文 §1 转录 |
| E-16（环境） | U6「保留 E2E-CHATLOG-01～11」覆盖全部 CHATLOG 登记 | design.md U6 | 已由宿主补记（01～12，第 12 条一并就地改造）；design.md U6 行在场；本文 §1 登记 |
| E-28（环境） | dev-0.13.8 的写入函数在「第 98～117 行」，U1 按此恢复 | design.md U1 建议读法；「U1 写入恢复的配套」 | 已改：恢复素材边界按分册逐行区间重写，并写明当前分支结构分化、不按行区间回滚（D-03、D-14） |
| FL-23（前提推翻） | taiji 自带扩展有多处 `navigateTree` 调用点 | 同 V-08 | 同 V-08（D-02、D-14） |
| FL-40（前提推翻） | 运行配置只含 shared / core / runtime / ui | design.md FL-40、U7 | 已改：「已落地 2026-12-01」，包名修正为 `@taiji/frontend`（D-14） |

## 未核实风险

INF-01～INF-10（接口簇）与 PR-01～PR-10（前提簇）全量。「处置」列：已采纳 = 设计已改（指向 D-xx）；登记不立即做 = 不改设计正文，写明去向。

| 编号 | 风险 | 已采纳的处置 |
|---|---|---|
| INF-01 | 「文件先于 stdout 被 runtime 读到」只有代码序断言，无运行期探针 | 登记不立即做：D5 条件补核（faux 跑一轮，runtime 在 `message_end` 到达拍立即 `stat`，预期「该行已完整」100%）；前提簇 §2.1 已加强为结构性顺序 |
| INF-02 | `get_entries` 成本是进程内下界，不含 RPC 往返与行分帧 | 已覆盖：F-N1 ③ 的 `session.history` 往返采样含该 RPC；探针数字作对照下界登记（design.md U2 行） |
| INF-03 | `JSON.parse` 后再 `JSON.stringify` 文本不变只在合成消息上验证 | 已采纳：F-C5 素材要求「至少一条真实会话文件的 assistant 消息与对应 stdout 帧」（D-19） |
| INF-04 | 「消息类」判定式未定义：bashExecution 行会滞留未配对缓冲并误报配对失败；只有 header 的文件 `since` 报错 | 已采纳：配对谓词限定「四 role + custom_message」，bashExecution 行直接确认；尾行为 header 不传 `since`；F-C5 补「bash 执行行 + 紧随 assistant 消息」与「仅 header 的会话」（D-05、D-08、D-19） |
| INF-05 | `session.subscribe`「注册到 reply 无事件循环轮次」不变量被共用装配函数的 await 打破 | 已采纳：快照装配两段式，同步段无 await 并即时回复，leafId 核对在异步段（D-08） |
| INF-06 | U1 恢复写入三项未落：(a) 两项静态检查转红；(b) 写入时点与 user `message_end` 之间 pi 是否追加未核实；(c) custom 行成为叶子后的断链判定 | (a) 已采纳：两项断言改为「仅允许 `taiji.client-msg-id` 一种 customType 的 appendEntry」，与写入恢复同枝（D-03）；(b) 登记不立即做：归实现枝补 pi 语义探针（design.md「U1 写入恢复的配套」第 4 点）；(c) 已采纳：断链判定以「上一行 entry id」为链环，`custom` 行无需特判，F-C5 加「custom 映射行后接 assistant 消息」用例（D-03、D-19） |
| INF-07 | `TurnIndexStore` 续扫与残尾处理能否与每拍尾读共用行解析未核实 | 登记不立即做：归 runtime 实现枝，先列 `turn-index-store.ts` 行解析入口签名再决定抽出同步读取函数；设计写明只复用切行纯函数（api.md 既有存储不变项） |
| INF-08 | `resubscribeAll` 先于 reattach 完成的窗口未核实 | 登记不立即做：D5 条件补核，F-T2 真机绿则关闭；该窗口内 `get_entries` 失败的处置已由 PR-06 的降级出口覆盖 |
| INF-09 | live 专任帧逐帧「是否完全由对应 entry 经 `applyEntry` 得出」未判定 | 登记不立即做：归 filelog-retire 枝起点逐帧写对照（帧 → reducer case → 文件行类型），四帧各一条等价测试（design.md §7 已列四帧产点与消费点） |
| INF-10 | `ctx.navigateTree` 对所有已装载扩展开放且 `label` 可选，未来可能引入无标签调用 | 部分采纳：leafId 核对与断链检测保留（D-02）；「`docs/pi-semantics.json` 登记导航只经扩展命令上下文 + grep 探针」登记待宿主裁决是否纳入 F-R4（F-R4 现写「新增四条」，未自行加第五条） |
| PR-01 | 超阈值行无法参与摘要配对，每条含图 toolResult 误报整体快照 | 已采纳：超阈值行免配对，按 role + 字节数量级与待确认队列头弱匹配，不匹配不告警不触发整体快照（D-10） |
| PR-02 | `afterOrdinal` 对尚未确认的锚定消息无值可取 | 已采纳：锚未知时 `afterOrdinal` 取当前 W，提示记录挂到当前持久层尾部，状态转移表补行（D-11） |
| PR-03 | leafId 取数与同步尾读之间的 await 间隙会把良性竞争误判成导航 | 已采纳：尾读在前的两段式；异步段以 `get_entries{since: 文件尾 entry id}` 返回的 `{entries, leafId}` 判定——leafId 与文件尾同链（良性竞争）不动 `pathVersion`，不同链判导航、递增 n、丢前缀页、广播新快照（D-08）。口径说明：分册 PR-03 原文「leafId 是文件尾祖先 = 良性」对应「取数在前、尾读在后」的旧次序；两段式改为尾读在后之后，良性竞争的形态是「返回 `entries` 非空、leafId 在文件尾之后」，而「`entries` 为空且 leafId 是文件尾祖先」只可能是导航到祖先节点，按判导航处理。设计正文按此写「同链 / 不同链」，未沿用「祖先」方向词，宿主如要回到原文口径改一个词即可 |
| PR-04 | `get_entries{since}` 对未知 `since` 返回 `Entry not found`，前段失败无降级 | 已采纳：退回最后一个 pi 已确认 entry id 重试一次（复用 packages/runtime/src/services/session/trace-sync.ts:164-166 先例），再失败 → 无 leafId 核对 + warn，下一次快照再试（D-08） |
| PR-05 | 导航后的活跃路径没有现成选窗函数 | 已采纳：导航后走整体替换路径，窗口在 `parentId` 链上现算，不依赖 `pickWindowRange`；与「加载更早」前缀页按 pathVersion 丢弃的衔接写明（D-12） |
| PR-06 | reattach 窗口内 `get_entries` 失败的处置未写 | 已采纳：与 PR-04 合并为同一降级出口（RPC 失败 → 不做核对 + warn）（D-08） |
| PR-07 | 重叠重启时消费方在两个 runtime 实例间翻转 | 登记不立即做：显式不做表补行，重审触发 = F-C10「回复只来自当前实例」转红或用户报告（D-13） |
| PR-08 | 尾读耗时采样只含文件侧读取与解析 | 登记不立即做：F-N1 真机补 RPC 往返与 WS 出站，本簇数据作基线下界 |
| PR-09 | FL-29「撤回后 `useChat.ts` 刷新」入口路径未核到 | 登记不立即做：接口簇未补核；归实现枝核对 `packages/core/src/domain/chat/useChat.ts` |
| PR-10 | 万条量级是合成外推（真机最大 6,355 行） | 登记不立即做：会话增长到万条后复跑 `get-entries-cost.mjs`（脚本已留） |
- E-32（环境簇推断）：renderer 侧栏四处注册的行号为快照期读数，重构触及时需复核
- E-33（环境簇推断）：剧本 runner 的 degraded=2 分支未实测——触发条件：--strict 模式下剧本降级退出

## §6 宿主亲核记录

宿主 2026-12-01 对分册引用的四处源码行逐字比对（接口簇 2 处、前提簇 2 处），分册粘贴与实际一致。

| 簇 | 位置 | 原文（逐字） | 比对结果 |
|---|---|---|---|
| 接口 | node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:736 | `this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);` | 一致（V-01 静态链起点：公开事件同步发出） |
| 接口 | node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:947-949 | `appendCustomMessageEntry(customType, content, display, details) {` / `const entry = {` / `type: "custom_message",` | 一致（I-05 / V-02：custom 消息复制进另一形状的 entry，`:947-957` 整段无 `message` 字段） |
| 前提 | packages/core/src/domain/chat/derive-status.ts:54 | `export const TURN_IN_FLIGHT_STATUSES: ReadonlySet<DerivedStatus> = new Set([`（`:54-58`：`'streaming'` / `'waiting'` / `'retrying'`） | 一致（FL-31 / R-3 原文） |
| 前提 | packages/runtime/src/services/session/trace-sync.ts:164-166 | ` * 判定 getEntries(since) 的 "Entry not found" 错误（wave:perf-w20 D6-4 fallback 触发条件）。` / ` *` / ` * pi 实测文案（2026-08-16，pi 0.84.0）：`Entry not found: <since-id>`——E 大写 not 小写` | 一致（PR-04 的 fallback 先例：注释块描述的即 `Entry not found` 判定与降级触发条件） |

附带核对：packages/core/probes/chat-log/static-scan.mjs:259 与 `:300` 两行原文与 I-41 一致； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:128 的 `SessionEntry` 联合为 11 个成员（`SessionMessageEntry` / `ThinkingLevelChangeEntry` / `ModelChangeEntry` / `UsageEntry` / `CompactionEntry` / `BranchSummaryEntry` / `CustomEntry` / `CustomMessageEntry` / `ContextEditEntry` / `LabelEntry` / `SessionInfoEntry`），加文件首行 `type:"session"` header 共 12 种 type 字面量——与 I-07「12 种」、V-41「联合 11 种加 header 共 12」口径一致；`api.md`「entry 类型登记」表按此登记。

## §7 与基线 / 原运行的冲突清单

### §7.1 接口簇冲突（分册 interfaces §4，C-01～C-09）

| 编号 | 冲突对象 | 一方写法 | 核实结果 | 处置（本文定稿） |
|---|---|---|---|---|
| C-01 | docs/chat-log-filelog/baseline/filelog-first-principles.md:256 | 「对话流可显示内容对账表 31 行」 | 原运行 `docs/chat-log/api.md` 第 102～133 行为 32 个数据行（V-17） | 全文口径统一 32（design.md R-12、api.md 对账表引言，D-15）；基线该处待修剪环节改 32 |
| C-02 | design.md:247 | 「pi RPC 暴露的导航入口带标签」 | RPC 无导航命令（V-09） | 改为「pi RPC 无导航命令；导航只经扩展命令上下文，`label` 可选」（D-02） |
| C-03 | design.md:74、FL-23 | 九处「`navigateTree` 调用点」 | 实际调用点仅 extensions/taiji/host-internals/src/host-commands.ts:67 一处，带标签；其余为注释（V-08） | 改写调用点清单；无标签导航在当前树不可达（D-02、D-14） |
| C-04 | design.md:165（FL-10） | stdout 帧与文件行「同一 message 对象」对 custom_message 也成立 | custom_message 文件行无 `message` 字段（V-02） | custom 类改按 `{customType, content}` 取摘要（D-01） |
| C-05 | design.md:28、`:288`、`:300`、`:367` | 「删除 `session-log/` 全部」 | packages/runtime/src/services/message-bus/delta-batch-bus.ts:12 值引用 `session-log/config.js`；`InflightTracker` 在 `session-log.ts` 第 172 行（V-36、V-44） | 删除清单改「拆解退役」：两个交互层居民先迁出再删日志核心，落点 `services/session/event-interpreter-inflight-tracker.ts` 与 `services/message-bus/delta-batch-config.ts`（D-04） |
| C-06 | design.md:288、FL-16 | 删除「待缺缓冲」 | 该缓冲已删除（见 packages/core/src/domain/chat/store-types.ts:51）；记录门控在 `applyRecord`（V-22） | 删除清单去掉该项；改写对象改 `applyRecord`（D-07） |
| C-07 | design.md:180、 api.md:106 | 「经现有 `buildClientUuidMap` 得 `u-<clientUuid>`」 | 现有映射只回填 `content`，不改 `Message.id`；映射值已带 `u-` 前缀（V-15） | 写明为新增写点，且不再加前缀（D-03） |
| C-08 | api.md:44、 design.md:171 | 非消息类行含「bash_execution」 | 无此 entry 类型；形态为 `message` + `role:"bashExecution"`（V-41） | 改写清单；该类行走直接确认、不进配对（D-05、D-18） |
| C-09 | api.md:25 | `notice.append` reply `{ key, afterOrdinal }` | 现状 reply 含 `sessionId`、`seq`、`epoch`；现状要求日志已建立（V-42） | reply 补回 `sessionId`；写明前置条件的新形态（D-06、D-16） |

### §7.2 前提簇 R-12

| 编号 | 冲突对象 | 结论 |
|---|---|---|
| R-12 | 基线 §「对账表 31 行」vs design.md「32 个数据行」 | 关闭：接口簇 V-17 核实 32 行；design.md R-12 与 api.md 对账表引言已改「已对账，32」（D-15） |

### §7.3 环境簇登记的原运行冲突（分册 environment §1「就地改造时与设计直接冲突的登记内容」与 §2）

| 编号 | 冲突对象 | 冲突内容 | 去向 |
|---|---|---|---|
| ENV-C1 | e2e-map E2E-CHATLOG-06 | 摘要与 note 断言「pi 文件零 taiji.client-msg-id custom entry」（`ZERO_CUSTOM_ENTRY`），与 U1 恢复写入相反 | 就地改造时断言反转：每条带标记 user 消息至多一条该 custom entry（acceptance.md F-I1 ③） |
| ENV-C2 | e2e-map E2E-CHATLOG-02 / 05 | 摘要与 note 以「epoch 翻转 / 重种子 / 纪元记录」为断言对象，与纪元退役、`pathVersion` 承载相反 | 就地改造时改断 `pathVersion`（acceptance.md F-T2 `not-contains:EPOCH_FRAME_SEEN`、F-S3 `PATH_VERSION_BUMPED`） |
| ENV-C3 | e2e-map E2E-CHATLOG-09 | 以 `session.logDump` + `foldLogRecords` 为日志侧派生，`session-log/` 删除后该函数不存在 | 就地改造：改为 `session.logDump` 确认序列与文件行对照（acceptance.md F-R1） |
| ENV-C4 | e2e-map 12 条 CHATLOG rule 的 `owner` 字段 | 01 / 02 / 04 / 05 / 09 / 12 的 owner = `packages/runtime/src/services/session-log`（即将删除） | 就地改造时换值 |
| ENV-C5 | `docs/constraints.json` C-data-30 末句 | 「零 custom entry——taiji.client-msg-id 的写入路径已退役」与 U1 相反 | 与 U1 同批改写（filelog-retire 枝，design.md 树形拆分） |
| ENV-C6 | `docs/constraints.json` C-state-23 / C-state-24 的 scope 首项 | 都是即将删除的 `packages/runtime/src/services/session-log/**`；C-state-24 的机器副本 `record-kinds.json` 随目录删除 | 改文本时同步换 scope 与 hook（D-21） |
| ENV-C7 | design U6「E2E-CHATLOG-01～11」 | 漏第 12 条（唯一 `ci.runnable: true`，资产在任务根） | 宿主已补记 01～12 |
| ENV-C8 | `sources.md` §四第 2 行「装配四包」、design FL-40 | 与配置不符（7 个过滤名） | 配置与 FL-40 已修正；`sources.md` 第 2 行文字未同步（不在本次可写范围） |

## §8 宿主定稿裁决（2026-12-01，D2 汇总后）

| 项 | 裁决 |
|---|---|
| D-08 口径偏离（PR-03「祖先」→「同链 / 不同链」） | 采纳：尾读在前的两段式下，良性竞争形态 = 返回 `entries` 非空、leafId 在文件尾之后；「`entries` 为空且 leafId 是文件尾祖先」只可能是导航，按判导航处理（§5 PR-03 行口径说明有效） |
| V-43（history 请求 `reason` 与 reply `noticeDiagnostics` 归属） | 均保留沿用：请求可选 `reason`（T-c 重同步诊断）、reply 可选 `noticeDiagnostics`（notices 段裁剪诊断），api.md 已补登记 |
| INF-10 剩余项 | 采纳：pi-semantics 第五条（导航只经扩展命令上下文）+ taiji 调用点 grep 探针，归 filelog-runtime 枝 F-R4（断言已同步为五条） |
| 超阈值行正文读取路径（定稿代理提报的未闭合项） | 不开单条 RPC：图片走 attachment / image-cache，文本随所属 turn 窗口读；显式不做表登记（design D-23） |
| 三簇未覆盖四项（FL-39 / G6 ChatView kind 全集 / 对账表来源列行号 / FL-17 剩余职责清单） | 登记为 D5 生长期条件补核候选（触发即补核并重跑 root） |
| 定稿代理自定落点（InflightTracker → `services/session/event-interpreter-inflight-tracker.ts`；ChatLogDeltaMode → `services/message-bus/delta-batch-config.ts`；U1 恢复 + static-scan 断言改写同枝 filelog-verify；ConfirmedEntry 补 `type?`） | 采纳 |
| D-24（生长期宿主裁决 2026-12-01） | 对话事实帧不占总线 seq、不进 ring；提示帧保留传输用 `seq?`，仅供 `client.ack` 与出站合并，core 对话规则不读。F-T1/F-T2 场景实体按 design「任务根扩注」指定的 workspace 级住址就地维护 |
| D-25（生长期 D5 范围补核 2026-12-02） | 任务根增补 `packages/renderer/src/stores/chat.ts`、`packages/runtime/test/`、`packages/runtime/src/services/background-task/background-task-bundle.test.ts`、`.agents/skills/verify-taiji/`；分别对应刷新端口接线、bundle 契约测试、空批次尾读触发契约、真机剧本与 runner 维护 |
| D-26（生长期证据裁决 2026-12-02） | F-C2 替换前红采用旧 API 适配的语义等价探针；原命令在旧提交的导出缺失错误保留为反例，不作为语义红 |
| D-27（生长期竞态修复 2026-12-02） | 确认序号 ≤ W 但持久层缺失且落在已加载窗口内时按权威 entry 回填；窗口外低序号才丢弃。F-C4 增低序号晚到回填步骤 |
| D-28（生长期 runtime 审查修订 2026-12-02） | `logDump.confirms` 为文件物理行全集、`sinceOrdinal` 排他、超阈值省略 entry；路径变更不清待确认/别名/提示记录；尾读采样不含发送与快照；F-R4 补非空 entry_appended 正例 |
| D-29（生长期 runtime 复核修订 2026-12-02） | 显式 history 窗口可解析超阈值正文；tail tick/dump/subscribe/snapshot 推送/leaf 重建不得解析。identity 核对由显式 history/subscribe 请求触发并单独采样，不参与空闲事件拍 p99 |
| D-30（生长期 core 复核修订 2026-12-02） | F-C7 追加真实 runtime cursor reply → core store 集成探针，覆盖 pathVersion/watermark/ordinal 的生产契约 |
| D-31（生长期 verify 前置裁决 2026-12-02） | live user key 由 delivery 提交侧按内容摘要队列提供；重载 key 由 `taiji.client-msg-id` 提供；identity-bind 在 verify 先停写/停注册，retire 再删文件 |
| D-32（生长期 verify 范围补核 2026-12-02） | 任务根增补 `packages/renderer/src/components/sidebar/SessionItem.vue`，供 F-I1 按 session id 稳定激活 |

### 编号对照

本文出现的深评轮次编号与流程编号按下列含义解码。深评角色 D1～D5 的分工定义在 `sources.md` §五与 tree-plant `reference/dispatch.md`（设计 D1 / 论据核实 D2 / 攻击 D3 / 定向复审 D4 / 条件补核 D5）；其余编号家族（FL / V / E / PR / INF / C / F case 前缀 / D-NN 修订条目等）的完整对照见 `design.md`「编号对照」节，此处不重复。

| 编号 | 含义 |
|---|---|
| D1 | 深评角色 1：设计深评——设计文稿首读，「亲核」行号登记的执行者（design.md 头注「亲核 = D1 本次读过该行」；V-17 行「D1 记 32」= D1 轮登记的对账表数据行数） |
| D2 | 深评角色 2：论据核实——接口 / 环境 / 前提三簇事实核查的执行轮，结论汇总即本文正典（§1～§3），处置修订落 design.md「修订记录」D-01～D-23；「D2 环境簇实测」= 该轮环境簇的实测结论（分册 environment §1） |
| D3 | 深评角色 3：攻击——九类缺陷清单对抗检查的执行轮（本文正文无直接引用，列全家族便于解码） |
| D4 | 深评角色 4：定向复审——按攻击发现做定向复核的执行轮（同上，列全家族） |
| D5 | 深评角色 5：条件补核——触发条件成立时才做的补核裁决（范围补核 / 任务根外文件授权 / 未覆盖项回补）；本文 INF 行「D5 条件补核」与 design.md 修订记录 D-25 / D-33 / D-34 的范围补核同属此环节 |
| D6-4 | 非本运行编号：历史 `wave:perf-w20` 的缺陷编号，仅作为 `trace-sync.ts` 源码注释的引用原文出现在核实行（§6 前提簇；PR-04 的 fallback 先例），与本运行深评轮次无关 |
