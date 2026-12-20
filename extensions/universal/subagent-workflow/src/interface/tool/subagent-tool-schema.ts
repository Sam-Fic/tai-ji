// src/interface/tool/subagent-tool-schema.ts
//
// subagent 工具组的参数 schema 纯常量叶子（零运行时依赖）。
//
// tool-declaration-slimming D3 拆分终态：按动作拆为三个工具（拆分前是 6 action 拍平 21 参数的单一工具）
// 拆为三工具，schema 各自真实反映必填性：
//   - `subagent_start`  → SubagentStartParams（task/slug 必填 + 13 个 start 场景可选字段）
//   - `subagent_manage` → SubagentManageParams（action: list/cancel/close）
//   - `subagent_message`→ SubagentMessageParams（action: message/fork-from）
// manage/message 内部保留小 action 枚举是 D3 范围裁决（参数同构、条件必填失真可忽略）。
//
// 抽取自 subagent-tool.ts（跨包契约另一半）：subagent-tool 依赖树沉重（pi SDK /
// handler / render 链），structured-output 侧的跨包契约测试若从它 import schema
// 会把整条依赖树拖进测试进程。本模块只含 schema 常量，运行时 import 仅
// typebox（Type 构造）与 pi-ai（StringEnum helper），为 structured-output 侧
//（及任何消费者）的跨包契约测试提供稳定 import 点。
//
// [跨包契约] structured-output 的 cross-package-contract.test.ts 经真实 typebox
// 编译本 schema 并断言 required/description/enum/pattern 存活——SW 自身测试环境
// 把 typebox alias 到 mock（丢 options），SO 侧测试以真实构造为对照基准。
//
// 层归属：Interface（工具 schema 的家）。SLUG_MAX_LENGTH 权威定义在 core 侧
// shared/run-vocabulary.ts（= 35），经 orchestration/models/types.ts re-export
// 保持既有 import 路径（core 切面不得反向 import 壳侧 interface 的约束不变）——
// 此处 re-export 同理。

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { MODEL_TIER_USAGE_HINT } from "@zhushanwen/extension-protocol/model-tiers";
import { THINKING_ORDER } from "@zhushanwen/subagent-core";

import { SLUG_MAX_LENGTH } from "@zhushanwen/subagent-core";

export { SLUG_MAX_LENGTH };

// ── subagent_start：task/slug 必填由 schema 表达（拆分收益本体，D3）──

export const SubagentStartParams = Type.Object({
  task: Type.String({
    description: "The task to execute. Throws if missing or whitespace-only.",
  }),
  slug: Type.String({
    description:
      "Short label (≤35 chars), e.g. 'fix-login'. " +
      "Shown in TUI to distinguish concurrent subagents.",
    maxLength: SLUG_MAX_LENGTH,
  }),
  agent: Type.Optional(Type.String({
    description: 'Agent ref: absolute path to an agent .md file — usually a <location> from <available_subagents>, but ANY absolute .md path works. Relative paths and bare names are rejected. Omit for the default general-purpose agent.',
  })),
  model: Type.Optional(Type.String({
    // 缺省继承主 agent 的纪律句已删（tool-declaration-slimming D1 单源化：缺省继承
    // 属跨工具通用纪律，收敛到 <available_subagents> 注入段（subagent-list-injector.ts
    // SUBAGENT_DISPATCH_SHARED_RULES）说一次，原文见 git 历史。Resolution order
    // 是本参数的功能语义（三层优先级链），保留。
    description: 'Model override in "provider/modelId" format. For concrete provider/modelId refs: CASE-SENSITIVE — must equal a registry entry exactly; mismatches are rejected with "Did you mean" suggestions (retry with the exact string). A bare id (no "/") is first looked up as a tier id (see the tier sentence below); if it matches no session tier it falls through to the exact-match checks above. Resolution order (top wins): this param > agent .md frontmatter > the main agent\'s current model. A missing or unauthorized explicit model THROWS — no silent fallback. Omit to inherit. ' + MODEL_TIER_USAGE_HINT,
  })),
  thinkingLevel: Type.Optional(StringEnum(THINKING_ORDER, {
    description: "Thinking depth (THINKING_ORDER SSOT, includes 'max'). Requires a model — pass model too (an agent .md frontmatter model also counts); thinking alone is rejected. With a model: that level, or that model's highest available level when the level is not supported. Omit with no model at all: inherits the main agent's current model and thinking level.",
  })),
  skillPath: Type.Optional(Type.String({
    description:
      "Absolute path to a skill directory, injected via --skill. Must be absolute; '..' segments rejected.",
    pattern: "^/",
  })),
  appendSystemPrompt: Type.Optional(Type.Array(Type.String())),
  schema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  maxTurns: Type.Optional(Type.Number({
    description: "Turn limit: SIGTERM after maxTurns turn_end events + graceTurns slack (no graceful wrap-up). 0/omitted = unlimited.",
  })),
  graceTurns: Type.Optional(Type.Number({
    description: "Extra turns after maxTurns before SIGTERM (default 2). Only with maxTurns.",
  })),
  fork: Type.Optional(Type.Boolean({
    description: "Fork mode: inherit the parent's conversation via --fork (the subagent sees prior turns). Still a separate process — context inheritance, not process sharing; independent of worktree. Only for tasks that genuinely extend prior turns; keep false by default (fork drags in unrelated parent context).",
  })),
  worktree: Type.Optional(Type.Boolean({
    description: "Worktree isolation: run in a dedicated git worktree (file-system isolation — prevents write conflicts). Independent of fork. For parallel multi-agent writes; false for single-agent or read-only tasks.",
  })),
  // [subagent-domain-redesign §6.1 M2] 组参数：模型显式给（不自动生成——模型拿不到自动
  // id 就无法把后续成员追加到同一组）。groupId 进交付文件名，pattern 收窄到文件名安全
  // 集防路径注入；maxLength 复用 SLUG（同族短标签单一量级锚）。运行时二次校验在
  // startHandler（schema 强制之上再叠 handler 兜底，同 slug maxLength 双闸先例）。
  group: Type.Optional(Type.String({
    description:
      "Group label (<=35 chars, [A-Za-z0-9._-]) — appends this member to that group; the group is created on first use. When ALL members of the group are settled, their results are merged into one artifact file and a single group notification arrives (with the file path and a per-member index). Adding another member or messaging a member produces the next delivery. Use the SAME group value across subagent_start calls to batch related members; omit to dispatch without a group (legacy behavior).",
    maxLength: SLUG_MAX_LENGTH,
    pattern: "^[A-Za-z0-9._-]+$",
  })),
  cwd: Type.Optional(Type.String({
    description: "Working directory override. Absolute path only (no '~', no '..'). Defaults to the parent session's cwd.",
    pattern: "^/",
  })),
  // [modeless 波5] conversation 参数已删除：chatMode 字段消亡后「模式」不存在——
  // 一切 record 永续可续聊（idle 后 message 即续、fork-from 可继承），无模式开关可表达。
  engine: Type.Optional(StringEnum(["pi", "zcode"], {
    description:
      "Execution engine. Omit to inherit config. Priority: this param > agent .md frontmatter > config.json defaultEngine. Non-pi engines reject fork/worktree.",
  })),
  // [collect 退役] collect 参数已删除——批量派发的并行聚合通道是 subagent_start 的 group
  // 组追加机制（subagent-domain-redesign M3：subagent_batch 工具已退役），单数 start 不再有
  // 通知路由选项。旧调用形态（显式带 collect）不会被 pi 参数校验拒绝（typebox Object 不产
  // additionalProperties → 未知字段静默放行）；声明层无迁移期提示（原 description 的退役说明
  // 已随声明压缩删除，未在其他层重新承载）。
});

// ── subagent_manage：list / cancel / close 三管理动作 ──

export const SubagentManageParams = Type.Object({
  action: StringEnum(["list", "cancel", "close"], {
    description: "Operation: 'list' shows subagents, 'cancel' stops a background one, 'close' archives (recoverable).",
  }),
  // action:"list" → listParam OPTIONAL (all fields optional, defaults apply). Ignored by other actions.
  listParam: Type.Optional(Type.Object({
    includeFinished: Type.Optional(Type.Boolean({
      description: "Include finished (done/failed/cancelled) records. Default false (running only).",
    })),
    includeWorkflow: Type.Optional(Type.Boolean({
      description:
        "Include workflow-dispatched records. Default false; pair with includeFinished:true for finished ones.",
    })),
    // [subagent-domain-redesign §6.1 M2] 组过滤：只列出该组成员（组只含 tool 来源，
    // G3——includeWorkflow 缺省 false 不影响本过滤）。入参与 start `group` 参数同名值域
    // （maxLength/pattern 同款双闸；过滤是全等比对，非法值只会查空——收窄值域让
    // 拼写错误在 schema 层即报错而非静默空结果）。入参/出参同名（groupId）。
    groupId: Type.Optional(Type.String({
      description:
        "Filter by group label (the 'group' param of subagent_start; <=35 chars, [A-Za-z0-9._-]). Returns only members of that group.",
      maxLength: SLUG_MAX_LENGTH,
      pattern: "^[A-Za-z0-9._-]+$",
    })),
    limit: Type.Optional(Type.Number({
      description: "Max items to return. Default 20, clamped to [1, 100].",
    })),
  })),
  // action:"cancel" → cancelParam.subagentId REQUIRED (handler throws if missing).
  cancelParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      description: "REQUIRED for action:'cancel'. The subagentId to cancel. Only background subagents are cancellable.",
    }),
  })),
  // action:"close" → closeParam.subagentId REQUIRED. 归档（archived）：列表隐藏、可寻回、
  // 非终态化（v13.1 D1）。idle / running 无在途执行 → 立即归档；running 有在途执行 →
  // 忙时拒绝 `{closed:false, running:true, hint}`（父重试或改 force:true），force:true
  // 才 abort 当前执行后归档（未结清投递不自动取消，回执附 pending:N）。
  closeParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      description: "REQUIRED for action:'close'. The subagentId to close (running or idle). Archives the record: hidden from list, recoverable, not terminal.",
    }),
    force: Type.Optional(Type.Boolean({
      description:
        "true = abort the in-flight execution, then archive (work lost; unsettled deliveries are NOT cancelled — the reply carries pending:N). " +
        "false (default) = archive only when idle; if an execution is in flight the call is rejected with {closed:false, running:true, hint} and nothing changes (retry after it settles, or pass force:true).",
    })),
  })),
});

// ── subagent_message：message / fork-from 两续聊动作 ──

export const SubagentMessageParams = Type.Object({
  action: StringEnum(["message", "fork-from"], {
    description: "Operation: 'message' sends a follow-up to a subagent, 'fork-from' spawns a new subagent from older history (restart recovery).",
  }),
  // action:"message" → messageParam.subagentId + text REQUIRED. Any reachable subagent works —
  // idle transparently revives on the same session file（[U4 §3.2.3] 万物可续）；running 有
  // 在途执行 → **受理入队 + steer 送达**（[subagent-message-steer] R10 改裁决：与
  // composer 对在跑会话输入后发送等价——忙时自动排队以 steer 形态注入当前执行，
  // 受理即持久，勿重发；插播不可用时承诺留守，下一回合边界补投）。
  // engine 能力轴 gate 保留（core messageHandler 入口）。
  // 拒绝条件与恢复动作（unknown id / 异进程占用 / 跨 session 树 / workflow-origin / 引擎
  // 不支持续聊）由 core messageHandler 的运行时错误文案承载（tool-declaration-slimming D1：
  // 拒绝清单不进 schema 说明——运行时错误本就带恢复动作），此处不重复。
  messageParam: Type.Optional(Type.Object({
    subagentId: Type.String({
      // message 的复活副作用在此承载：必填字段的说明是模型填参的必读内容，
      // 不依赖模型去翻 deprecated interrupt 字段（D1 单源化——interrupt 只声明 no-op）。
      description:
        "REQUIRED for action:'message'. The subagentId to message — any subagent in this session tree, running or idle. " +
        "An idle subagent revives on the same id and starts a new round; if it is running an execution, the message is " +
        "accepted and queued — delivered as a steer into the running execution (same as typing into the composer and " +
        "sending). Delivery is durable: do NOT resend the same message after an accepted receipt.",
    }),
    text: Type.String({
      description: "REQUIRED for action:'message'. The message to send. Whitespace-only throws.",
    }),
    interrupt: Type.Optional(Type.Boolean({
      // [H1 U6 / D2] 参数已退役（messageHandler 零消费）：v13.1 D1 起在途执行不
      // 打断——[subagent-message-steer] 后忙时 = 受理入队 + steer 送达——字段保留防
      // 存量调用 schema 报错，description 声明 no-op。
      description:
        "Deprecated, no effect — kept only so legacy calls pass schema validation. " +
        "Interrupt/revive semantics live on subagentId above.",
    })),
  })),
  // action:"fork-from" → forkFromParam.sourceSubagentId REQUIRED ([v8.5 B] 断联恢复通道).
  // 从旧 subagent 的会话历史 spawn 新 id：新进程 --fork 指向旧 session 文件（copy-on-write，
  // 源文件只读不续写）；旧记录/状态机不动。pi 引擎限定（非 pi 在 execute 层拒绝）。
  // 拒绝条件与恢复指引（still-running / 异进程活跃 / worktree-bound / 锚不可解析 → message
  // reopen）由 core forkFromHandler 检查链文案承载（D1，同 messageParam），此处不重复。
  forkFromParam: Type.Optional(Type.Object({
    sourceSubagentId: Type.String({
      description: "REQUIRED for action:'fork-from'. The OLD subagentId whose history the new subagent inherits (pi engines only). Works for any idle record (disconnected, finished, or closed).",
    }),
    prompt: Type.Optional(Type.String({
      description: "Continuation instruction. Omitted = standard handover frame (reconstruct done/remaining, continue). Whitespace-only treated as omitted.",
    })),
  })),
});

// ── subagent_set_model：改已有子代理 / workflow run 的模型与档位（2026-12） ──

/**
 * 四象限规则（与 create 同族，2026-12 用户裁决）：
 *   - model + thinking → 按指定；档位在该模型不可用 → 该模型最高可用档
 *   - 仅 thinking     → 报错（模型必填，推断不出档位属于谁）
 *   - 仅 model        → 该模型最高可用档
 * 「都不给」在 set-model 无意义（无操作）→ model 必填。
 *
 * 目标二选一：subagentId（chat 域 record）或 runId（workflow run 级，逐成员转发 +
 * run 级覆盖记账）。模型存在性 / 凭据 / 档位由 core 的 setModel 编排校验（
 * assertModelInCatalog + resolveModel 预检），本 schema 只做形状约束。
 */
export const SubagentSetModelParams = Type.Object({
  subagentId: Type.Optional(Type.String({
    description:
      "Target subagent record id (from subagent_start / subagent_manage list). " +
      "Exactly one of subagentId or runId is required.",
  })),
  runId: Type.Optional(Type.String({
    description:
      "Target workflow run id — switches every member (and records the override for not-yet-dispatched " +
      "steps; terminal runs are rejected). Exactly one of subagentId or runId is required.",
  })),
  model: Type.String({
    description:
      'Model in "provider/modelId" format. For concrete refs: CASE-SENSITIVE, must equal a registry entry exactly — ' +
      'an unknown model fails before anything changes. A bare id (no "/") is first looked up as a tier id (see the tier sentence below); if it matches no session tier it falls through to the exact-match check. This parameter is REQUIRED: a thinking level ' +
      'alone has no model to belong to. ' + MODEL_TIER_USAGE_HINT,
  }),
  thinkingLevel: Type.Optional(StringEnum(THINKING_ORDER, {
    description:
      "Thinking depth. Omit for the model's highest available level; a level the model does not " +
      "support also falls back to its highest available level.",
  })),
});
