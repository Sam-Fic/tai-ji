# 事实核查文档

## 环境盘点

| 项 | 内容 | 依据 |
|---|---|---|
| 测试入口 | 各子包 vitest（`pnpm --filter <pkg> exec vitest run`，从包目录运行；全量编排 = `pnpm test` → `scripts/run-daily-tests.mjs`；禁 `node:test` / `tsx --test`） | package.json:17-21；docs/TEST-STRATEGY.md 测试分层节 |
| 类型检查入口 | `pnpm --filter <pkg> run typecheck`（renderer/ui/mobile-renderer 三包 vue-tsc 全量；extensions 三连另见 `pnpm extensions:typecheck`） | package.json scripts；AGENTS.md SKIP_TYPE_CHECK 段 |
| 真机验证入口 | `.agents/skills/verify-taiji`（doctor.mjs 体检 + vp.mjs 能力原语 + run.mjs 剧本；仓内稳定入口 = `scripts/perf-probes/vp/vp.mjs`）；本任务新增探针 `scripts/verify-quota-call-refresh.mjs`（mock-http 零 token，孙进程唯一零 token 通道） | .agents/skills/verify-taiji/SKILL.md §1/§6；AGENTS.md 前端调试节 |
| 登记清单 | `docs/testing/domain-slices/`（新增 .test.ts 必须登记唯一 owner 域）；两个新探针脚本落在 e2e-map 现行看护根 `scripts/` 下，必须登记为 asset（先例 E2E-MODELS-02 登记 verify-provider-live-sync.mjs、E2E-SCHED-01 登记 verify-scheduler-e2e.cjs）——新增 rule 或并入既有 usage/quota rule；否则 pre-commit 的 select-affected-e2e --staged 红灯 | docs/TEST-STRATEGY.md「登记义务导航」表；scripts/select-affected-e2e.mjs:64-68 watchedRoots 语义；docs/testing/e2e-map.json 既有条目 |

## 论据三分类表

已核实 = verified-findings.md 已列结论（编号 A1-E4），D1 直接采用；待 D2 核实 = 本设计新增的推导（编号 F1-F8）。

| 编号 | 论据 | 分类 | 证据 | 说明 |
|---|---|---|---|---|
| A1 | assistant `message.message_end` = 一次 provider 往返；payload `{sessionId, entry, messageId?}`，assistant 帧带 messageId | 已核实 | verified-findings A1（packages/shared/src/protocol.ts:3671；pi-entry.ts:81-140） | 主路径计数信号 |
| A2 | renderer 对侧栏列表全部会话建流订阅（不只焦点会话） | 已核实 | verified-findings A2（useSessionStreamSync.ts:88-120） | 覆盖 managed session |
| A3 | `message.message_end` 入 ring，首次订阅全量回放 → 直接计数双计；去重键 = 帧 messageId | 已核实 | verified-findings A3（message-bus.ts:109-227；session-message-handler.ts:1000-1012；subscription-state.ts:320-336） | 去重集合设计依据 |
| A4 | `session.subagentEntriesAppended` 是 state-no-key topic：无回放 | 已核实 | verified-findings A4（message-bus.ts:138 + STATE_NO_KEY_TOPICS :327） | 引擎路径免去重 |
| A5 | tee 发布的 entries 与主会话 message_end 同构（含 assistant usage） | 已核实 | verified-findings A5（subagent-tee.ts:213-245） | 引擎路径计数口径 |
| A6 | renderer 侧该帧唯一链 = ROUTE_TABLE 条目 → onSubagentEntries → chatStore 虚拟分区 | 已核实 | verified-findings A6（route-inbound.ts:317-330；useMessageEffects.ts:211-221） | monitor 挂点 |
| A7 | managed session 进侧栏列表，已被 A2 覆盖 | 已核实 | verified-findings A7（session-lifecycle.ts:494-495；session-manager-handler.ts:528） | 覆盖矩阵行 |
| A8 | btw 线不在侧栏列表，仅 drawer 打开时订阅 → 部分覆盖 | 已核实 | verified-findings A8（session-scanner.ts:52-58；useBtwTabData.ts:21） | 显式不做登记 |
| B1 | subagent 工具派发与 workflow 成员同走 executeWorkflowAgent → pi-subagent-cli | 已核实 | verified-findings B1（workflow-events.ts:460-475；record-types.ts:47） | 同一条镜像通路 |
| B2 | 引擎 stdout 经 fd3 raw mirror（`{v:1, recordId, seq, b64}`）→ SubagentMirrorHub → SubagentTee → 帧发布 | 已核实 | verified-findings B2（raw-mirror.ts:53-59；mirror.ts:1-20） | additive `m` 落点 |
| B3 | 孙进程扩展集 = 主进程 `--extension` 受管三根白名单 − denylist；host-internals 不在 denylist | 已核实 | verified-findings B3（pi-host.ts:287-289, 328-341） | 方案 B 成本论据 |
| B4 | pi 引擎不实现 translateModelRef；`SpawnRunParams.model` 即 canonical `provider/id`（pi 词汇） | 已核实 | verified-findings B4（model-ref-translation.ts:75；spawn-runner.ts:123-124；port.ts:261 可选成员 + grep translateModelRef packages/pi-subagent-cli/src 零命中） | |
| B5 | pi 路由 `SpawnRunParams.model` 恒有值（显式 > agent frontmatter > 主 agent 当时模型）；全缺席派发失败；「引擎缺省」属非 pi 引擎语义 | 已核实 | spawn-runner.ts:298-308 与 :748 fail-fast；model-resolver.ts:103/210-213/225 三层解析；model-ref-translation.ts:75/91；run-orchestration.ts:589-591 | 触发 F6 设计推导（原场景不可达，论据已改写） |
| B6 | get_state 应答 data 含 `model:{provider,id}`；spawn 时已有握手且先于 prompt | 已核实 | verified-findings B6（control-responses.ts:176-190 extractPiStateSnapshot；spawn-runner.ts:914 握手 / :919 prompt） | 方案 A 数据源 |
| B7 | setModel 热切通路已回读生效模型（不信 set_model 应答） | 已核实 | verified-findings B7（control-responses.ts:1-30, 107-120） | stamp 热更新通路 |
| B8 | zcode-subagent-cli 不写 raw mirror → zcode 引擎无 live 通路 | 已核实 | verified-findings B8（rg 检索空） | 裁决② 不做登记 |
| C1 | 浮层数据通道 = useQuotaQuery → quotaApi.fetchQuota（10s 节流 THROTTLE_MS） | 已核实 | verified-findings C1（PlanQuotaFloatPanel.vue；useQuotaQuery.ts:118-148） | |
| C2 | 现有刷新触发四条（挂载首查/缓存清/10 分钟定时/hover） | 已核实 | verified-findings C2 | 本任务加第五条触发沿 |
| C3 | `onHoverEnter` 函数体可整段抽成模块级 `fetchProviderQuota(pid)` 供第二触发方复用 | 已核实 | verified-findings C3（useQuotaQuery.ts:118-220） | |
| C4 | quota store 三写入口 + PlanQuotaItem 响应式读同一 store（触发方零 UI 改动） | 已核实 | verified-findings C4（stores/quota.ts:36-95） | |
| C5 | 对未启用 provider 触发查询会污染 store（无 preset 匹配静默零写 / 无凭证写 no-credential / 参数型缺参写 not_configured，且 preset 命中会发真实 HTTP）→ monitor 必须先过 quota.enabled 过滤 | 已核实 | verified-findings C5（useQuotaPlanList.ts:24-28；quota-service.ts:672-675/:683-693；opendesign.ts:84-86） | T2 case 依据 |
| D1 | 配置范式 = 独立 JSON + reply/broadcast 同 payload + renderer store 字段 + lifecycle 常驻订阅（terminal.json 先例） | 已核实 | verified-findings D1（protocol.ts:3317-3318, 4044-4045；config-service.ts:724-740；settings-store.ts） | 阈值配置四件套蓝本 |
| D2 | AppConfig = 零散偏好（另一范式，本任务不采用） | 已核实 | verified-findings D2（app-config-store.ts:36-96） | |
| D3 | 用法页 = UsagePage.vue（settings 菜单 usage；i18n `settings.usage.*`） | 已核实 | verified-findings D3 | 设置 UI 落点 |
| E1 | 孙进程生效模型在 spawn 时冻结（= 派发时三层解析产物，无显式声明时即主 agent 当时模型）；用户随后切主 agent 模型不影响在跑孙进程——按帧到达时会话 live state 归因在切换后错配 | 已核实 | packages/core/src/domain/session/live-state.ts:36-83（renderer stores/session-live-state.ts 是薄壳）；model-resolver.ts:210-213；session-lifecycle.ts:401 | 裁决③ 论据 |
| E2 | pi 不发射「初始模型」事件（同模型 early-return）；session_start 拿不到默认模型，只能主动读 | 已核实 | verified-findings E2（pi dist agent-session.js:1894-1904；protocol.ts:3205-3206） | 方案 B 缺点论据 |
| E3 | 扩展 API 有 `getModel: () => this.model`（扩展侧可读当前模型） | 已核实 | verified-findings E3（pi dist agent-session.js:2720-2722） | 方案 B 可行性面 |
| E4 | 「扩展经隐藏 custom message 送事实、runtime 诊断成帧」先例存在（host-internals model-select-forwarder） | 已核实 | verified-findings E4（model-select-forwarder.ts；protocol.ts:3202-3206） | 方案 B 转发通道先例 |
| F1 | quota fetcher 声明式配置可指向 localhost mock 任意路径并按 provider 分路径计数（探针自建第三个 HTTP 面 `/quota/{a,b,c}` 计数，不搭在 mock LLM server 上——createMockLlm 只服务 /chat/completions，余者 404）；fetcher 配置注入 = 预置 `<dataDir>/remote-config/quota-fetchers.json` envelope 依赖 4h 节流窗 | 推断 | declarative-fetch.ts:30（URL 原样进 fetch，无 host 白名单）；remote-config-fetch.ts:22/:100；quota-types.ts:57 | D2 已核实：URL 无白名单成立；注入路径与陈旧覆盖失败形态见未核实风险节 |
| F2 | get_state 握手扩展提取 model 不破坏既有 settle 契约（sessionFile 到手才 settle；model 缺席不影响 settle） | 推断 | packages/pi-subagent-cli/src/get-state-handshake.ts:44-58 | 待 D2 核实：改提取字段后 LC-4 兜底反查行为不变 |
| F3 | per-record stamp 可被 raw-mirror writer 每帧读取，且 setModel 回读路径可触达同一 stamp（跨 run 接续） | 推断 | packages/pi-subagent-cli/src/control-responses.ts；packages/pi-subagent-cli/src/spawn-runner.ts | 待 D2 核实：stamp 生命周期与活跃子进程定位锚（recordId）对齐 |
| F4 | 阈值文件外部手改不热生效（读时检查范式，runtime 侧无文件 watcher） | 推断 | terminal-config-helper.ts 无 watch 调用 | 待 D2 核实：terminal/systemPrompt 两范式确认无 watcher，B5 的「重连生效」断言才成立 |
| F5 | CDP 重载 renderer 会触发 ring 全量回放且回放帧经同一 dispatchRouted 管线到达 monitor | 推断 | verified-findings A3 机制 + verify-taiji render capability | 待 D2 核实：重载后订阅重建 → 回放时序可观测 |
| F6 | 探针装配「无显式 model 的派发」不可达（host 三层解析恒有值 + 引擎 fail-fast 双保险）；get_state 提取的真实价值 = ① pi pattern 解析可能静默换同族条目（先例 session-model-control.ts readEffectiveModelId）② setModel 热切回读更新 stamp ③ 对宿主/引擎解析链的前向兼容防御 | 推断 | spawn-runner.ts:298-308 fail-fast；model-resolver.ts:103/210-213/225；control-responses.ts:247 setModel 回读 | D2 已核实：原场景前提不成立，论据已改写 |
| F7 | mock-http 可同实例挂多个 provider（主会话/孙进程/热切目标不同 provider id），quota 端点按路径分别计数；多 provider 非 skill 库开箱能力（ensureLlm 只写一个 provider），需探针 launch 后、session.create 前二次写 models.json + settings.json enabledModels + subagents/config.json engineDefaults | 推断 | instance.mjs:413-439 ensureLlm 单 provider 写入；孙进程 spawn 时读同一份 models.json | D2 已核实：二次装配可行（T4/B2 多 provider 场景前提）；装配成本见未核实风险节 |
| F8 | 聚合路由会话可在探针里装配（providers.json routes + aggregation 路由） | 推断 | provider-aggregation-ext-config skill（routes 配置契约） | 待 D2 核实：dev 实例装配 routes 后会话模型可切到虚拟键 |

## 外部接口核实表

| 接口 | 形态 | 依据 | case |
|---|---|---|---|
| `message.message_end` 帧 | broadcast，payload `{sessionId, entry, messageId?}`；assistant role = 一次 provider 往返；入 ring 可回放 | verified-findings A1/A3 | T1,T7 |
| 会话 live state modelId | renderer store 按 sid 寄存，切模型即更新；取 `/` 前段为 providerId | verified-findings A2/E1；packages/core/src/domain/session/live-state.ts:36-83（renderer stores/session-live-state.ts 是薄壳） | T1,T2 |
| `session.subagentEntriesAppended` 帧 | broadcast，payload `{sessionId, subagentId, entries}`（本任务 additive `model?`）；state-no-key 无回放 | verified-findings A4/A5 | T3,T4 |
| get_state RPC 应答 data | pi RpcSessionState，`model:{provider,id}`；spawn 握手先于 prompt；setModel 后回读 | verified-findings B6/B7 | T4,B2 |
| `SpawnRunParams.model` | canonical `provider/id`（pi 词汇，无翻译面）；**pi 路由恒有值**（显式 > agent frontmatter > 主 agent 当时模型；全缺席派发失败——spawn-runner.ts:298-308 与 :748 fail-fast）；「引擎缺省」属非 pi 引擎语义（model-ref-translation.ts:75/91、run-orchestration.ts:589-591） | verified-findings B4/B5 | T3,B2 |
| raw mirror wire 帧 | fd3 NDJSON `{v:1, recordId, seq, b64}`（本任务 additive `m?`）；best-effort 非阻塞 | verified-findings B2 | T3 |
| 孙进程扩展装载面 | 主进程 `--extension` 受管三根白名单 − denylist（plan/canvas/goal/scheduler） | verified-findings B3 | T4（方案对照：归因不经扩展） |
| `config.terminalConfig` 范式 | reply + broadcast + sendInitialState 三用；get/set RPC 对 | verified-findings D1 | T6 |
| terminal-config-helper 持久化范式 | 独立 JSON + 越界拒写 + atomicWrite（tmp+rename）+ 损坏回落默认 + corrupted 标记 | verified-findings D1；terminal-config-helper.ts | T6,B5 |
| settings store + lifecycle 订阅 | store 字段 + 常驻订阅（不随设置页卸载失效） | verified-findings D1 | T6 |
| quota.enabled 过滤判据 | `useQuotaPlanList` 清单判据；不过滤的后果按匹配形态三分：无 preset 匹配 → 静默读缓存零写入（quota-service.ts:672-675 出口①）；preset 命中无凭证 → no-credential（:683-693 出口②）；仅参数型 fetcher 缺必填参 → not_configured（opendesign.ts:84-86）——monitor 必须先过滤（还会发真实 HTTP、污染 store 失败态） | verified-findings C5；useQuotaPlanList.ts:24-28 | T2 |
| `fetchProviderQuota` 链 | markPending 并发保护 + 10s 节流（runtime THROTTLE_MS）+ 失败态契约 + unauthorized 续链表 | verified-findings C1/C3/C4 | B3 |
| mock-http 装配 | `createInstance({ llm })`：models.json 自定义 provider + settings.json 默认模型 + engineDefaults.pi；孙进程读同一 PI_CODING_AGENT_DIR 可达；多 provider / 计数端点 / fetcher 注入属探针自建装配（见 api.md「命令」节） | .agents/skills/verify-taiji/SKILL.md §1.1b | T3,T4,B2,B3 |
| vp.mjs CLI 原语 | `session.create` / `chat.send` / `chat.wait` / `subagent.list` / `workflow.list`（权威清单 vp.mjs runner，20 个能力） | .agents/skills/verify-taiji/scripts/vp.mjs:14-16 CAPABILITY 映射表 | T1,T3 |
| subagent/workflow 派发 | agent 驱动（chat.send 委派 prompt），无 CLI dispatch 原语（`subagent.dispatch` 是 capability 文档层 id，非 CLI 子命令） | .agents/skills/verify-taiji/capabilities/subagent.md:15-19 | T3,B2 |
| UsagePage + settings i18n | settings 菜单 usage 页；i18n `settings.usage.*` 双侧 key | verified-findings D3 | T6 |
| 聚合路由配置 | `<agentDir>/config/providers.json` 顶层 routes 键（虚拟键 `aggregation/<routeId>`） | provider-aggregation-ext-config skill | B1 |

## 未核实风险

- F1：若 declarative fetcher 不能指向 localhost mock 路径，T1-T5 的「端点命中计数」观测面改 runtime 日志或浮层 DOM lastFetchAt——触发条件：leaf-probes 探针装配失败；另一触发条件 = remote-config 缓存被判陈旧 → 远程真实配置覆盖、自定义 fetcher 消失（quota 显式失败而非静默，探针排障注释须写明预置 envelope + 4h 节流窗的依赖）。
- F5：renderer 重载后 ring 回放的历史帧计入全新计数器（去重集合同被清零，跨重载不去重）的口径已由 D-HOST-2 定义（T7 两阶段断言）；剩余风险 = phase B「增量 ≤1」断言在历史帧极大时的稳定性——触发条件：leaf-probes 实测 phase B 增量 >1。
- F7：若多 provider 同实例分路径计数不可行，T4/B2 改断言浮层 DOM 的数据源 provider + mock 请求体 model 字段——触发条件：leaf-probes 装配失败（注：多 provider 二次装配有成本——需自行写 models.json + settings.json enabledModels + engineDefaults，且 fetcher 注入依赖 remote-config 缓存预置）。
- F8：若聚合路由实例装配不可行，B1 收缩为 monitor 单测（虚拟键过滤）+ 显式不做表补登记——触发条件：leaf-probes 装配失败。
- F2/F3：若握手扩展或 stamp 触达不可行，引擎归因退路 = 仅 spawn 时提取一次（不跟 setModel 热切），T4 需补「热切后归因」降级说明——触发条件：leaf-mirror 代码走查失败。
- 在途热切（subagent.setModel）在 mock-http 探针内的可驱性：B2 依赖「dispatch 后经 subagent.setModel 在途热切到 C」可驱动（探针 WS RPC 直连 runtime 端口、recordId 寻址）；若不可驱，B2 降级 = stamp 更新单测（testCommand 层）+ T4 加强断言（spawn 时归因即正确）+ 结束报告登记降级——触发条件：leaf-probes 实测 setModel 通道不可达或子进程不接受热切。
