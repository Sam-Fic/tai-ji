#!/usr/bin/env node
// scripts/check-rename-freeze.mjs
//
// B0 改名冻结白名单机器检查：subagent / workflow 域 23 条「不可改名项」逐条验证
// 「冻结名字仍存在于其锚点」。后续所有改名批次（B1+）以本检查为护栏——动到冻结
// 名字（改名 / 删除 / 锚点漂移未登记）即红。
//
// 规则本体 = 下方 FROZEN_ITEMS 登记表（约定落在代码里原则：登记表即文档，每条
// 携带「为什么不能改」与「要改必须配什么迁移」，无平行规约文档）。
//
// 检查语义（与 B0 执行口径一致）：
//   1. 冻结 ≠ 必须继续写：允许「停写 + 读侧宽容」（manifest status / closedReason /
//      swept 都是这个形态），冻结只约束「名字不得变」——因此锚点允许是
//      字段声明、兼容映射表、文档化容忍注释或守卫函数，登记表逐条写明期望形态。
//   2. 本检查是全量锚点存在性判定（不依赖 staged 上下文，CI 面等价拦截）；本地
//      pre-commit 按锚点路径触发。
//   3. 锚点漂移（重构移动了文件）不红绿灯两可：名字字面量在新位置存在但登记表
//      路径过期 = 红——恢复动作是「更新登记表锚点路径，名字不动」，把漂移显式
//      落成一次登记表维护 commit，禁止静默改路径。
//
// 退出码：0 全绿 / 1 有冻结项破坏或锚点漂移。
// 接线：pre-commit（.githooks/install-hooks.sh，锚点路径 staged 触发）+
//       CI invariants（ci.yml，全量兜底）。
// 自检：node scripts/check-rename-freeze.mjs --self-test（引擎正反例）。
//
// 清单源起：subagent 域改名执行清单 §B0 / recon-naming §D（.tmp 工作产物，不入
// git）；本登记表自本 commit 起为其现行 SSOT。登记时点（本工作树 HEAD）逐条
// 实测锚点，与清单源起时点的文件级差异在对应条目注释登记（DRIFT 标记）。

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 冻结登记表。anchor 形态：
 *   { file, contains } — 文件必须含该字面量（逐字）
 *   { file, pattern }  — 文件必须命中该正则（多行模式；用于类型字段声明等格式
 *                        可能被 prettier 微调的锚）
 * 断言粒度刻意取「名字仍在SSOT」而非「整文件逐字不变」——重构允许动周边代码，
 * 唯独冻结名字与其承载形态（映射键 / 字段名 / 守卫语义）不得消失。
 */
const FROZEN_ITEMS = [
  {
    id: "B0-01",
    name: "customType 'subagent-record'",
    why: "主 session JSONL v2 条目身份键；改值 = 历史 session 的 subagent 条目全部失联（无版本磁盘 schema，双写成本高）",
    migration: "读侧双识别映射表（LEGACY_TYPE_MAP 式）+ 等全部活跃 session 重写后停旧名",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry.ts", contains: 'SUBAGENT_RECORD_CUSTOM_TYPE = "subagent-record"' },
      { file: "packages/shared/src/constants.ts", contains: "SUBAGENT_RECORD_CUSTOM_TYPE = 'subagent-record'" },
    ],
  },
  {
    id: "B0-02",
    name: "旧事件名三代（record-round-* / record-execution-* / record-* 本体；LEGACY 归一映射 → subagent-*）",
    why: "存量 .events 文件里的三代旧事件名（波 7 record-round-*、[Batch B] record-execution-*、[Batch D] record-* 本体），靠归一映射读入；历史 session 永久存在 → 映射实际永久保留",
    migration: "映射表不可删（逐键列举不通配）；删除前必须确认全仓无旧事件（不可判定）——实际等于永久保留。[Batch D 2026-12] 映射扁平化到现行名 subagent-*，三代旧名同表逐键归一，锚点更新（映射语义不变：旧名读入归一）",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-round-started": "subagent-turn-started"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-round-idle": "subagent-turn-ended"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-execution-started": "subagent-turn-started"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-execution-idle": "subagent-turn-ended"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-created": "subagent-created"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-bound": "subagent-bound"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-turn-started": "subagent-turn-started"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-turn-ended": "subagent-turn-ended"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-settled": "subagent-settled"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-reopened": "subagent-reopened"' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"record-model-override": "subagent-model-override"' },
    ],
  },
  {
    id: "B0-03",
    name: "事件族 9 名（7 个磁盘事件类型 subagent-*，三代旧名经 B0-02 映射读；+ 2 个 runtime interpreter 事件 kind）",
    // DRIFT：清单源起时把 9 名全记在 subagent-events.ts SUBAGENT_EVENT_TYPES 一处；
    // 实测（含清单源起基线工作树）为 7+2 拆分——磁盘事件 7 类在 SUBAGENT_EVENT_TYPES，
    // record-entry-appended / record-reconcile-trigger 是 runtime 事件解释器词表
    // （event-adapter → event-interpreter → renderer 消费链），两处均为冻结锚。
    // [Batch D 2026-12] 磁盘事件 7 名词根 record-* → subagent-*（写侧只写新名，三代旧名
    // 经 B0-02 映射读，锚点随词表更新）；interpreter kind 是 runtime→renderer 通道
    // 自有词（不在磁盘事件词表），名不变。
    why: "磁盘事件已落盘 <id>.events；interpreter kind 在 renderer 消费链判定——磁盘事件名不得再改（新名只追加，旧名归映射读 B0-02）；interpreter kind 改名 = 老 renderer 分支失联",
    migration: "磁盘事件：写侧新名只追加 + 旧名映射读；interpreter kind：读侧双识别映射 + 长期共存",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-created",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-bound",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-turn-started",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-turn-ended",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-settled",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-reopened",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: '"subagent-model-override",' },
      { file: "packages/runtime/src/services/session/event-interpreter.ts", contains: "'record-entry-appended'" },
      { file: "packages/runtime/src/services/session/event-interpreter.ts", contains: "'record-reconcile-trigger'" },
    ],
  },
  {
    id: "B0-04",
    name: "record id 前缀 'sa-'",
    why: "已落盘 record id 与文件名（<id>.events / manifest / 目录名）；且 LLM 可见契约——session-reader 工具描述明写 sa-xxx，主 agent 历史消息里全是 sa- 串",
    migration: "读侧接受任意前缀 + 写侧新前缀双跑；session-reader 描述与提示词同步换代",
    anchors: [
      { file: "packages/subagent-core/src/execution/service/subagent-access.ts", contains: "const id = `sa-${crypto.randomUUID()}`;" },
      { file: "extensions/universal/session-reader/src/index.ts", contains: "subagent id (sa-xxx)" },
      { file: "extensions/universal/session-reader/src/index.ts", contains: "'sa- ids route transparently" },
    ],
  },
  {
    id: "B0-05",
    name: "投递承诺 id 前缀 'sa-msg-'",
    why: "投递承诺幂等键的承载形态",
    migration: "同 B0-04（读侧双识别 + 双跑）",
    anchors: [
      { file: "packages/subagent-core/src/execution/service/chat-delivery-queue.ts", contains: "const id = `sa-msg-${randomUUID()}`;" },
    ],
  },
  {
    id: "B0-06",
    name: "绑定 sidecar 扩展名 '.binding'（旧名 '.record-binding' 读侧回落 + 级联名单并收）",
    why: "已落盘绑定 sidecar（[Batch D] 前旧名 '.record-binding'，含 epoch/round 时代身份锚存量文件）；级联删除名单同源，漏改 = 孤儿文件",
    migration: "[Batch D 2026-12] 写侧只写新名 '.binding'；读侧新名缺失回落读旧名（不迁移不改写旧文件，LEGACY 常量锚定）；级联删除名单新旧两名并收",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/state-marker.ts", contains: 'BINDING_SIDECAR_EXT = ".binding"' },
      { file: "packages/subagent-core/src/execution/persistence/state-marker.ts", contains: 'LEGACY_BINDING_SIDECAR_EXT = ".record-binding"' },
      { file: "packages/runtime/src/services/session/session-content-cascade.ts", contains: "'.binding'," },
      { file: "packages/runtime/src/services/session/session-content-cascade.ts", contains: "'.record-binding'," },
    ],
  },
  {
    id: "B0-07",
    name: "sidecar 扩展名 '.alive'",
    why: "跨进程写权声明；写/读/删三处同源，缺一即写权判定失效",
    migration: "同 B0-06",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/alive-store.ts", contains: "const alivePath = `${sessionFile}.alive`;" },
      { file: "packages/runtime/src/services/session/session-content-cascade.ts", contains: "'.alive'," },
    ],
  },
  {
    id: "B0-08",
    name: "sidecar 扩展名 '.agent.json'",
    why: "会话角色标记（spawnSource + parentAgentSessionId），重启恢复源",
    migration: "同 B0-06",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/agent-binding-sidecar.ts", contains: "const sidecarPath = `${sessionFile}.agent.json`;" },
      { file: "packages/runtime/src/services/session/session-content-cascade.ts", contains: "'.agent.json'," },
    ],
  },
  {
    id: "B0-09",
    name: "事件流扩展名 '.events'",
    why: "事件流物理名；写面守卫脚本按此字面量做写点白名单，改名 = 守卫与物理文件同时失配",
    migration: "同 B0-06 + 守卫脚本同步",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: 'SUBAGENT_EVENTS_SUFFIX = ".events"' },
      { file: "scripts/check-record-write-surface.mjs", contains: "EVENTS_PATH_LITERAL_RE" },
    ],
  },
  {
    id: "B0-10",
    name: "manifest 文件名 + 全部键名（21 键；[Batch C-7] agentName 磁盘键改 agent，旧键 parseManifest 归一读）",
    why: "外部 npm 包 session-reader 直读（m.status 等）；无版本磁盘 schema 不做破坏性变更，停写需其先切",
    migration: "先发 session-reader 新版本切新词汇，再停旧键；期间永久双写",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", contains: "无版本磁盘 schema 不做破坏性变更" },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*id: string;/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*mainSessionId:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*parentSubagentId\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*agent:/m },
      // 锚点随承载形态演化更新（metrics-gate 复杂度收敛批）：agentName 旧键归一读由
      // parseManifest 内联三元迁至 stringFieldOf(v, key, legacyKey) 单点，旧键字面仍在
      // legacyKey 参数位——「名字不得变」语义不变，锚点跟随承载位。
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", contains: 'stringFieldOf(v, "agent", "agentName")' },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*status: "running" \| "closed" \| "cancelled";/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*executionStatus\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*engine\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*engineHandle\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*origin\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*parentRunId\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*stepIndex\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*modelOverride\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*closedReason\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*stopReason\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*createdAt:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*completedAt\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*sessionFile\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*task\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*slug\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*model\?:/m },
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", pattern: /^\s*eventsStamp\?:/m },
    ],
  },
  {
    id: "B0-11",
    name: "manifest status 三态 'running'/'closed'/'cancelled' + 旧值映射 mapManifestStatus",
    why: "同 B0-10 外部包消费；且历史 completed/failed 靠 mapManifestStatus 映射",
    migration: "同 B0-10",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/manifest-store.ts", contains: 'status: "running" | "closed" | "cancelled";' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store-rebuild.ts", contains: "function mapManifestStatus(" },
    ],
  },
  {
    id: "B0-12",
    name: "工具名 9 个（subagent 族 4 + workflow 族 5）",
    why: "历史 session 的 toolCall 按名字路由渲染分支；渲染判定集合只能并集追加",
    migration: "渲染侧永不改判定集合；新工具名只追加",
    anchors: [
      { file: "packages/shared/src/constants.ts", contains: "export const SUBAGENT_TOOL_NAMES" },
      { file: "packages/shared/src/constants.ts", contains: "'subagent'," },
      { file: "packages/shared/src/constants.ts", contains: "'subagent_start'," },
      { file: "packages/shared/src/constants.ts", contains: "'subagent_manage'," },
      { file: "packages/shared/src/constants.ts", contains: "'subagent_message'," },
      { file: "packages/shared/src/constants.ts", contains: "export const WORKFLOW_TOOL_NAMES" },
      { file: "packages/shared/src/constants.ts", contains: "'workflow'," },
      { file: "packages/shared/src/constants.ts", contains: "'subagents'," },
      { file: "packages/shared/src/constants.ts", contains: "'subagent_batch'," },
      { file: "packages/shared/src/constants.ts", contains: "'workflow_run'," },
      { file: "packages/shared/src/constants.ts", contains: "'workflow_control'," },
    ],
  },
  {
    id: "B0-13",
    name: "protocol 字段 failedMembers[].taskIndex / partialMembers",
    why: "additionalProperties:false 的 protocol 契约 + 历史 notify 载荷",
    migration: "契约版本升位 + 读侧双键容错",
    anchors: [
      { file: "packages/extension-protocol/src/contracts/workflow-result.ts", contains: "failedMembers: Type.Optional" },
      { file: "packages/extension-protocol/src/contracts/workflow-result.ts", contains: "taskIndex: Type.Number()" },
      { file: "packages/extension-protocol/src/contracts/workflow-result.ts", contains: "partialMembers: Type.Optional" },
    ],
  },
  {
    id: "B0-13b",
    name: "engine wire 字段 RunParams.runId / RunParams.task / CancelParams.runId / ReadParams.handle / RunResumeParams.subagentId+resume",
    // 锚点取字段形态而非接口声明行——冻结对象是 wire 字段名，接口名（TS identifier）
    // 不在冻结范围；字段锚点同时避免本脚本源码出现 interface 声明形态被 oe-assert
    // single-impl 初筛误拦（新增 .mjs 内的字符串字面量被当新增接口声明计数）。
    // [F2 补登记] B4 双键登记漏了 resume 帧：RunResumeParams 外层 subagentId 与内层
    // ResumeAnchor.sessionRef 定位键（pi = subagentId）同属冻结帧——宿主构造点
    // resumeAnchorOf 曾把 sessionRef 键改 subagentId（无消费点，断链），已回退。
    why: "engine-protocol v1 已发布；外部引擎按字段名取数",
    migration: "engine-protocol 升位（v2）+ 双名兼容期",
    anchors: [
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "task: AgentCallOpts;" },
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "runId: string;" },
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "reason: string;" },
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "handle: EngineHandleData;" },
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "subagentId: string;" },
      { file: "packages/subagent-engine-sdk/src/protocol/methods.ts", contains: "resume?: RunResumeParams;" },
    ],
  },
  {
    id: "B0-13c",
    name: "RunContext.subagentId",
    why: "SDK 发布包公共 API（engine 端口契约），第三方法包实现对它取数；[Batch A 改名] 原名 taskId 已按命名方案合并为 subagentId（引擎服务器对旧 wire taskId/recordId 保留读侧兼容）",
    migration: "SDK major 变更；旧 wire taskId 读侧兼容期见 pi/zcode server normalizeLegacyRunParams",
    anchors: [
      { file: "packages/subagent-engine-sdk/src/port-contract.ts", contains: "subagentId: string;" },
    ],
  },
  {
    id: "B0-14",
    name: "customType 4 个（workflow-record / workflow-state-link / workflow-result / subagent-bg-notify）",
    // DRIFT：subagent-notify 扩展已解散，workflow-result / subagent-bg-notify 两 customType
    // 的声明 SSOT 现在位于 extension-protocol（原扩展目录已不存在）。
    // [E28 收口] workflow-record-entry.ts 已拆除（runtime 旧读臂切 legacy_format_unsupported
    // 后整族退役）——workflow-record 锚点迁至 extension-protocol contracts 注册表；
    // workflow-state-link 生产面归零（读侧不再识别旧指针条目），契约登记项随 C-ext-33
    // 双门同步移除。
    // [B0-14 显式接受（攻击视角二 S2，恢复动作 3）] workflow-state-link 读侧已退役：
    // runtime workflow-extractor 与 session-reader 发现链不再识别旧指针条目（历史盘上
    // 数据静默消失，不解析不迁移）——裁决来源 cead18082（wave 6，E28 家族收口）。名字
    // 面只在 contracts/index.ts 注释注册位与盘上存量数据（无活性代码锚可钉，锚点 =
    // 该注释行：注释消失 = 退役事实失登记，红）。本条为「显式接受退役」而非改名放行：
    // 名字面若在未来任何载体复活，仍受「同名字面不得漂移」约束（复活即双门红）。
    why: "同 B0-01，已落盘 custom entry（workflow-state-link 例外：读侧已退役——cead18082 显式接受，见上方 [B0-14 显式接受] 注）",
    migration: "同 B0-01；workflow-state-link 不迁移（读侧已退役，复活须先恢复识别链再谈键名）",
    anchors: [
      { file: "packages/extension-protocol/src/contracts/workflow-record.ts", contains: "'workflow-record'" },
      { file: "packages/extension-protocol/src/extensions/subagent-notify/custom-types.ts", contains: "WORKFLOW_RESULT_CUSTOM_TYPE = 'workflow-result'" },
      { file: "packages/extension-protocol/src/extensions/subagent-notify/custom-types.ts", contains: "SUBAGENT_BG_NOTIFY_CUSTOM_TYPE = 'subagent-bg-notify'" },
      { file: "packages/extension-protocol/src/contracts/index.ts", contains: "'workflow-state-link' 契约项已随生产面归零移除" },
    ],
  },
  {
    id: "B0-15",
    name: "env 键 PI_SUBAGENT_DEPTH / PI_SUBAGENT_TASK / PI_SUBAGENT_SLUG",
    why: "跨进程出站契约；子进程/引擎已按此名读取",
    migration: "双读期（新名优先、旧名兜底），等全部引擎升级",
    anchors: [
      { file: "packages/subagent-engine-sdk/src/identity-env.ts", contains: 'depth: "PI_SUBAGENT_DEPTH"' },
      { file: "packages/subagent-engine-sdk/src/identity-env.ts", contains: 'task: "PI_SUBAGENT_TASK"' },
      { file: "packages/subagent-engine-sdk/src/identity-env.ts", contains: 'slug: "PI_SUBAGENT_SLUG"' },
      { file: "extensions/universal/subagent-workflow/src/session-lifecycle.ts", contains: "process.env.PI_SUBAGENT_DEPTH" },
      { file: "extensions/universal/subagent-workflow/src/session-lifecycle.ts", contains: "process.env.PI_SUBAGENT_TASK" },
      { file: "extensions/universal/subagent-workflow/src/session-lifecycle.ts", contains: "process.env.PI_SUBAGENT_SLUG" },
    ],
  },
  {
    id: "B0-16",
    name: "存量字段读容忍（closedReason / round / worktree / patchFile / resumable / chatMode / displayItems / eventLog）",
    // DRIFT（登记时点实测，语义未失守）：① v1 全量快照 entry 形态已随「项目未上线、
    // 无 v1 数据」整体删除（subagent-entry.ts 头注），本条现行语义 = 存量字段读容忍
    // 不撤——旧 entry 仍可解析。② resumable / chatMode 已从 record 契约删除字段本体，
    // 容忍语义文档化（「读侧自然忽略 / 宽容形状」注释）——锚点 = 该文档注释仍在；
    // 注释消失 = 容忍依据失登记，红。③ displayItems / eventLog 现役载体 = 读模型
    // （assembly/types.ts）+ 写面死字节守卫（check-record-write-surface R6）。
    // ④ batchFinalized 声明位随 redesign §5.2 删除（conformance D15，2026-12-15）——
    // 写点随 sync 批机制退役后零读零写，磁盘存量键容忍由「多余 JSON 字段无害」
    // 结构容忍承接，锚点撤销（B0-19 同批登记）。
    why: "旧 session 文件必须可解析；删读容忍 = 老 session 解析失败",
    migration: "字段可停写（不写即可），解析容忍不可删",
    anchors: [
      { file: "packages/subagent-core/src/execution/domain/subagent-model.ts", pattern: /^\s*closedReason\?:/m },
      // DRIFT（B5 批登记）：round 读容忍锚由 subagent-model.ts 内存字段声明迁至 binding
      // 载荷磁盘键声明——B5 A5 把内存字段改名 roundIndex（reopenGeneration 同批），
      // 磁盘键 `round` 字节不变；冻结名字的现行承载位 = binding 载荷（写读两侧唯一
      // 磁盘键位）+ idle/settled 事件的 round 值域（subagent-events）。锚点更新不改变
      // 「名字不得变」语义，冻结对象自始至终是磁盘键。
      { file: "packages/subagent-core/src/execution/persistence/state-marker.ts", pattern: /^\s*turn\?:/m },
      // [Batch B/C] 旧键 round/epoch 读侧归一/忽略锚（normalizeLegacyBindingKeys）。
      // 锚点随承载形态演化更新（metrics-gate 复杂度收敛批）：五键归一读由内联展开迁至
      // LEGACY_BINDING_KEY_ALIASES 映射表，round 旧键字面仍在表行 legacyKey 位——
      // 「名字不得变」语义不变，锚点跟随承载位。
      { file: "packages/subagent-core/src/execution/persistence/state-marker.ts", contains: '["turn", "round"],' },
      { file: "packages/subagent-core/src/execution/domain/subagent-model.ts", pattern: /^\s*patchFile\?:/m },
      { file: "packages/subagent-core/src/execution/domain/subagent-model.ts", pattern: /^\s*worktreeHandle\?:/m },
      { file: "packages/subagent-core/src/execution/domain/subagent-model.ts", contains: "已删除字段] chatMode" },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store.ts", pattern: /resumable\s*——\s*字段已退役/ },
      { file: "packages/subagent-core/src/execution/assembly/types.ts", contains: "eventLog: AgentEventLogEntry[];" },
      { file: "packages/subagent-core/src/execution/assembly/types.ts", contains: "displayItems: DisplayItem[];" },
    ],
  },
  {
    id: "B0-17",
    name: "旧 run log 形态的枚举排除语义（wf2- 旧格式不入新投影）",
    why: "新读侧「只认新格式 wf-<uuid v4>、排除旧 wf2- 形态」是裁决 2=A / 切流裁决 ② 的行为；放宽成兼容读或迁移 = 行为变更",
    migration: "排除判定不可改成迁移或兼容读；要迁必须一次性转换旧文件",
    // 切流后（workflow 域重做 next，设计 D12 无历史兼容）：排除判据单点 =
    // workflow/domain/ids.ts 的 isWorkflowRunId（wf- 前缀 + UUID v4 形态，wf2- 不匹配），
    // runtime 目录枚举（infra/workflow-next/projection-io，投影 IO 端口 fs 实装）与
    // 事件入口（event-ingestion）都经它过滤。
    anchors: [
      { file: "packages/subagent-core/src/workflow/domain/ids.ts", contains: "export function isWorkflowRunId(" },
      { file: "packages/subagent-core/src/workflow/domain/ids.ts", contains: 'const WORKFLOW_RUN_ID_PREFIX = "wf-";' },
      { file: "packages/runtime/src/infra/workflow-next/projection-io.ts", contains: ".filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))" },
      { file: "packages/runtime/src/services/workflow-next/event-ingestion.ts", contains: "!isWorkflowRunId(runId)" },
    ],
  },
  {
    id: "B0-18",
    name: "origin 的 undefined ≡ 'tool' 归一（四个读点）",
    // DRIFT：sessions-index.ts 自 execution/service/ 移至 execution/persistence/；
    // session-records.ts / subagent-extractor.ts 路径未变（runtime 侧）。
    why: "存量 record/entry/manifest 无 origin 键；四个读点必须同改，单点改 = 过滤口径分裂",
    migration: "四读点同批改造，缺一即红",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-store.ts", contains: "if (base.origin === undefined) {" },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store.ts", pattern: /tool 来源 undefined 与 "tool" 读侧同义/ },
      { file: "packages/subagent-core/src/execution/persistence/sessions-index.ts", contains: 'v.origin === undefined || v.origin === "workflow" || v.origin === "tool"' },
      { file: "packages/runtime/src/services/session/session-records.ts", pattern: /record\.origin === 'workflow'/ },
      { file: "packages/runtime/src/services/session/subagent-extractor.ts", pattern: /origin === 'workflow'/ },
    ],
  },
  {
    id: "B0-19",
    name: "读侧字段名 swept",
    why: "存量事件可能带该键；删读点 = 旧数据丢标注",
    migration: "字段名冻结；解析容忍保留（派生视图字段可按主方案删除，读容忍不可删）",
    // [B4 退役登记] 派生视图字段（SubagentListItem/LastRoundView.swept）已按主方案
    // 口径删除（清点写点不存在，标注不再上浮——B4 同 commit 登记理由）；读容忍位
    // 保持：swept = subagent-events 事件字段。
    // [D15 退役登记 2026-12-15] batchFinalized 声明位（subagent-model.ts）随 redesign
    // §5.2 删除——写点随 sync 批机制退役后零读零写，磁盘存量键容忍由「多余 JSON
    // 字段无害」结构容忍承接（B0-16 ④ 同批登记），本条锚点随之收敛到 swept 一处。
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", pattern: /^\s*swept\?:/m },
    ],
  },
  {
    id: "B0-20",
    name: "record id 字符集校验 [\\w-]{1,128}",
    why: "路径穿越防护；放宽 = 旧 id 被拒、穿越面扩大",
    migration: "不可放宽，只可收紧并配数据清洗",
    anchors: [
      { file: "packages/subagent-core/src/execution/persistence/subagent-events.ts", contains: "const SUBAGENT_ID_PATTERN = /^[\\w-]{1,128}$/;" },
    ],
  },
  {
    id: "B0-21",
    name: "B5 写点映射的磁盘键（[Batch B/C 改名后键位：.events 事件 turn/reopenGeneration/turnOutcome · v2 entry task/status/turnOutcome · bg-notify 载荷 reopenGeneration；旧键经解析层归一/忽略）",
    // [F2b 补登记（攻击视角二 S1）] B5 泛词消歧只改内存字段名（taskPrompt /
    // executionPhase / settlementOutcome / roundIndex / reopenGeneration），磁盘键
    // 字节不变——写点映射行是磁盘键的现行承载位。锚点取映射行字面量：内存字段
    // 再改名时漏改映射行 = 磁盘载荷缺键（写入侧崩）或错键（历史数据失联），映射行
    // 消失/漂移即红。binding 载荷 round/epoch 的声明侧锚已在 B0-16（state-marker），
    // 本条补齐其余写点。
    why: "已落盘 .events 事件与 v2 entry / bg-notify 载荷的磁盘键名；无版本磁盘 schema，改名 = 历史 session 解析失联",
    migration: "读侧双识别 + 长期共存；新名只能追加（同 B0-01）",
    anchors: [
      // .events 事件键 turn/reopenGeneration：record-turn-started（store-turns 217-218）/
      // record-turn-ended（store-turns 410）/ record-reopened（terminal 420-421）/
      // record-bound（entry-write 381）/ settle 快照 binding patch（terminal 443-446）
      // .events 事件键 turn/reopenGeneration：record-turn-started（store-turns 217-218）/
      // record-turn-ended（store-turns 410）/ record-reopened（terminal 420-421）/
      // record-bound（entry-write 381）/ settle 快照 binding patch（terminal 443-446）
      { file: "packages/subagent-core/src/execution/persistence/subagent-store-turns.ts", contains: "turn: rec.turnIndex ?? 0," },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store-turns.ts", contains: "reopenGeneration: rec.reopenGeneration ?? 0," },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store-terminal.ts", contains: "reopenGeneration: record.reopenGeneration ?? 0," },
      { file: "packages/subagent-core/src/execution/persistence/subagent-store-terminal.ts", contains: "turn: 0," },
      // settled .events 事件磁盘键 turnOutcome（终局写点——读侧 outcome 旧键归一已存在）
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: "{ turnOutcome: record.settlementOutcome }" },
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: "reopenGeneration: record.reopenGeneration ?? 0," },
      // v2 entry 磁盘键 task/status/turnOutcome（registered entry task 映射行 + settled
      // entry status 字面/turnOutcome 条件键 + SettledEntrySource status 映射行）
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: "task: record.task," },
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: "status: record.status," },
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: 'status: "idle",' },
      { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", contains: "{ turnOutcome: source.turnOutcome }" },
      // bg-notify 载荷 reopenGeneration：wire 契约 schema 声明 + 内存映射写点
      { file: "packages/extension-protocol/src/contracts/subagent-bg-notify.ts", contains: "reopenGeneration: Type.Optional(Type.Number())," },
      { file: "packages/subagent-core/src/execution/notify/notify-host.ts", contains: "reopenGeneration: record.reopenGeneration," },
    ],
  },
];

function anchorExpectation(anchor) {
  return anchor.contains !== undefined
    ? `字面量 ${JSON.stringify(anchor.contains)}`
    : `模式 ${String(anchor.pattern)}`;
}

function anchorHit(content, anchor) {
  if (anchor.contains !== undefined) return content.includes(anchor.contains);
  return anchor.pattern.test(content);
}

/** 全量校验：返回违规列表（id / 锚点 / 期望 / 恢复动作已在条目内）。 */
export function check() {
  const violations = [];
  const fileCache = new Map();
  const contentOf = (file) => {
    if (!fileCache.has(file)) {
      try {
        fileCache.set(file, readFileSync(resolve(ROOT, file), "utf8"));
      } catch {
        fileCache.set(file, null);
      }
    }
    return fileCache.get(file);
  };

  for (const item of FROZEN_ITEMS) {
    for (const anchor of item.anchors) {
      const content = contentOf(anchor.file);
      if (content === null) {
        violations.push({
          item,
          anchor,
          reason: "锚点文件不存在（被删除或移动未登记）",
        });
        continue;
      }
      if (!anchorHit(content, anchor)) {
        violations.push({ item, anchor, reason: "冻结名字或其承载形态在锚点缺失" });
      }
    }
  }
  return { violations, total: FROZEN_ITEMS.length };
}

function recoveryHint(item) {
  return [
    `恢复动作（三选一，按实际情况）：`,
    `  1. 误删/改名了冻结名字 → 从 git 历史恢复原名。冻结项不允许改名${item.migration ? `；确需迁移必须先按登记的迁移方案改造外部消费方：${item.migration}` : ""}。`,
    `  2. 重构移动了锚点文件、名字本体完好 → 更新本脚本 FROZEN_ITEMS 对应条目的锚点路径（名字字面量不得动），显式落一次登记表维护 commit。`,
    `  3. 冻结项的承载形态合法演化（如停写转读容忍）→ 更新登记条目的锚点与注释，保持「名字不得变」语义可判定。`,
  ].join("\n");
}

function report(violations, total) {
  if (violations.length > 0) {
    console.error(`[rename-freeze] FAIL：${violations.length} 处冻结项破坏 / 锚点漂移（登记表共 ${total} 条）`);
    const seen = new Set();
    for (const v of violations) {
      const key = `${v.item.id}|${v.anchor.file}|${v.reason}`;
      const dup = seen.has(key);
      seen.add(key);
      console.error(`  ✗ [${v.item.id}] ${v.item.name}`);
      console.error(`      锚点：${v.anchor.file}`);
      console.error(`      期望：${anchorExpectation(v.anchor)}`);
      console.error(`      判定：${v.reason}——为什么冻结：${v.item.why}`);
      if (!dup) console.error(recoveryHint(v.item));
      console.error("");
    }
    return 1;
  }
  console.log(`[rename-freeze] OK：${total} 条冻结项全部在锚（B0 改名冻结白名单）`);
  return 0;
}

/** 引擎自检：登记表匹配器（contains / pattern）正反例，防检查自身静默失效。 */
export function selfTest() {
  const failures = [];
  const positive = {
    contains: "const SUBAGENT_ID_PATTERN = /^[\\w-]{1,128}$/;",
    patternSample: "  closedReason?: SubagentClosedReason;\n  stopReason?: string;",
  };
  const negative = {
    contains: "const SUBAGENT_ID_PATTERN = /something-else/;",
    patternSample: "  stopReason?: string;",
  };
  const cases = [
    { name: "contains 正例命中", content: positive.contains, anchor: { contains: "const SUBAGENT_ID_PATTERN" }, expectPass: true },
    { name: "contains 反例不命中", content: negative.contains, anchor: { contains: "const SUBAGENT_ID_PATTERN = /^[\\w-]{1,128}$/;" }, expectPass: false },
    { name: "pattern 正例命中", content: positive.patternSample, anchor: { pattern: /^\s*closedReason\?:/m }, expectPass: true },
    { name: "pattern 反例不命中", content: negative.patternSample, anchor: { pattern: /^\s*closedReason\?:/m }, expectPass: false },
  ];
  for (const c of cases) {
    const pass = anchorHit(c.content, c.anchor);
    if (pass !== c.expectPass) {
      failures.push(`  ✗ ${c.name}: 期望 ${c.expectPass ? "命中" : "不命中"}，实际 ${pass ? "命中" : "不命中"}`);
    } else {
      console.log(`  ✓ ${c.name}`);
    }
  }
  // 登记表自身健全性：每条 ≥1 锚点、锚点二选一字段恰有其一、id 唯一。
  const ids = new Set();
  for (const item of FROZEN_ITEMS) {
    if (ids.has(item.id)) failures.push(`  ✗ 登记表 id 重复：${item.id}`);
    ids.add(item.id);
    if (item.anchors.length === 0) failures.push(`  ✗ ${item.id} 无锚点`);
    for (const a of item.anchors) {
      const has = (a.contains !== undefined) !== (a.pattern !== undefined);
      if (!has) failures.push(`  ✗ ${item.id} 锚点须恰有 contains/pattern 之一：${a.file}`);
    }
    if (!item.why) failures.push(`  ✗ ${item.id} 缺 why（登记表即文档，每条必须写明为什么不能改）`);
  }
  if (failures.length > 0) {
    console.error(`[rename-freeze] SELF-TEST FAIL：`);
    for (const f of failures) console.error(f);
    return 1;
  }
  console.log(`[rename-freeze] SELF-TEST OK：匹配器正反例 + 登记表健全性通过（${FROZEN_ITEMS.length} 条）`);
  return 0;
}

function main() {
  if (process.argv.includes("--self-test")) return selfTest();
  const { violations, total } = check();
  return report(violations, total);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exit(main());
