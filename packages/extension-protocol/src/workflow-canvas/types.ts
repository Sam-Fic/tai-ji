/**
 * workflow-canvas 中立派生模型（api.md「画布派生契约 C」的 plain-JSON 接口单源）。
 *
 * 本文件只含 JSON 可表达的 plain type：无 import、无类、无 Map/Set、无私有包类型引用
 * （零 @taiji/shared / subagent-core / renderer 依赖——GUI 与 TUI 各自把 journal 折叠产物、
 * 骨架与 I10 绑定结果适配成本输入，不把任何外部类型带进共享包）。
 *
 * 字段语义锚：
 * - callSiteId / phaseOccurrenceIndex 与骨架、step.started 事件同语义（I10 绑定键）；
 * - 骨架侧 line/column 永不进本输入（也永不进可见文本）——坐标只在 runtime wire 存在，
 *   callSiteId ← 坐标的映射由宿主适配层完成；
 * - startedAtMs / settledAtMs（epoch ms）是扇出重叠判定与 occurrence 时间窗归属的输入键：
 *   缺省 = 不参与重叠（NaN 语义）、occurrence 归属退 phase 名首配；journal 折叠的
 *   Step.startedAt/settledAt 与 PhaseOccurrence.enteredAt 原样透传即可。
 */

// ── 派生输入 ─────────────────────────────────────────────────────────────────

export interface WorkflowCanvasDerivationInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  skeleton: WorkflowCanvasSkeletonInput | null;
  phaseOccurrences: readonly WorkflowCanvasPhaseOccurrenceInput[];
  steps: readonly WorkflowCanvasStepInput[];
  totalTokens?: number;
}

export interface WorkflowCanvasSkeletonInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  parsed: boolean;
  parseError?: string;
  phases: readonly string[];
  declaredPhases: readonly string[];
  callSites: readonly WorkflowCanvasCallSiteInput[];
  branchRegions: readonly WorkflowCanvasBranchRegionInput[];
}

export interface WorkflowCanvasCallSiteInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  callSiteId: number;
  nameExpr: string;
  matchKind: 'literal' | 'pattern' | 'wildcard';
  literalValue?: string;
  patternSegments?: readonly string[];
  helperOf?: string;
  phase: string | null;
  callerPhases: readonly string[];
  loopNest: number;
}

export interface WorkflowCanvasBranchRegionInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  branchId: string;
  label: string;
  phase: string | null;
  parentBranchId?: string;
  loopNest: number;
  entrySiteId?: number;
  arms: readonly {
    armId: 'then' | 'else' | 'bypass' | 'body' | `arm-${number}`;
    armSeq: number;
    callSiteIds: readonly number[];
  }[];
  joinSiteId?: number;
  unsupportedReason?: string;
}

export interface WorkflowCanvasPhaseOccurrenceInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  phase: string;
  occurrenceIndex: number;
  startedSeq: number;
  settledSeq?: number;
  tokens?: number;
  /** epoch ms（时间窗实例归属；缺省退 phase 名首配）。 */
  startedAtMs?: number;
}

export interface WorkflowCanvasStepInput { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  stepIndex: number;
  stepName: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
  outcome?: string;
  phase?: string;
  phaseOccurrenceIndex?: number;
  /** I10 绑定结果；未绑定保持缺省（实例归「未归属」显式分组）。 */
  callSiteId?: number;
  tokens?: number;
  memberSubagentId?: string;
  sessionFile?: string;
  /** epoch ms（扇出重叠 + 时间窗 occurrence 归属；缺省不参与重叠）。 */
  startedAtMs?: number;
  /** epoch ms（缺省 = 仍在途，重叠区间右端按 +∞）。 */
  settledAtMs?: number;
}

// ── 派生输出 ─────────────────────────────────────────────────────────────────

/** 实例行（静态卡内一行；step 原样携带——宿主按 stepIndex 回联自己的富实例对象）。 */
export interface WorkflowCanvasInstance { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  step: WorkflowCanvasStepInput;
  /** 全局 stepIndex（列内排序决胜键）。 */
  stepIndex: number;
  /** 归属 cycle 序（1-based）。 */
  cycle: number;
}

/** 静态调用点卡（一列内一张；转发点在每个调用方 phase 列各一张独立卡）。 */
export interface WorkflowCanvasCard { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  site: WorkflowCanvasCallSiteInput;
  /** 人类可读卡名（命名降级规则——零 * / 零 L:col / 零裸表达式原文）。 */
  title: string;
  /** 本列挂接的实例（stepIndex 升序）。 */
  instances: WorkflowCanvasInstance[];
  /** 并行扇出组（时间重叠连续段；单实例/无重叠 = 空数组）。 */
  fanoutGroups: WorkflowCanvasFanoutGroup[];
  /** 待触发（零实例的静态点）。 */
  pending: boolean;
}

export interface WorkflowCanvasFanoutGroup { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  instances: WorkflowCanvasInstance[];
  /** 并发数（组内实例数）。 */
  concurrency: number;
  /** 组汇总状态：任一 running → running；否则有 failed → failed；有 cancelled → mixed；否则 done。 */
  status: 'running' | 'done' | 'failed' | 'mixed';
  /** 组 token 合计。 */
  totalTokens: number;
}

/** 一列 = 一个 PhaseOccurrence（Cycle 泳道内的分段）。 */
export interface WorkflowCanvasColumn { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  phase: string;
  /** 全局 occurrence 序。 */
  occurrenceIndex: number;
  /** Cycle 序（1-based；phase 名 re-encounter 即新一轮）。 */
  cycle: number;
  /** 本列静态卡（源码序；转发点卡按 callerPhases 归列插入）。 */
  cards: WorkflowCanvasCard[];
  /** 本列实例 token 合计。 */
  tokens: number;
}

/** Cycle 泳道（同 cycle 的列集合）。 */
export interface WorkflowCanvasCycle { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  index: number;
  columns: WorkflowCanvasColumn[];
  /** 本轮全部实例 token 合计。 */
  tokens: number;
}

// ── branch 声明 region 视图（E32 方案 iii：声明拓扑 + I10 运行证据的挂接产物）──────────

/**
 * region 臂视图：静态声明（armId/armSeq/callSiteIds）+ 运行证据（taken 由已绑定实例
 * 判定——实例经 I10 得 callSiteId 后按静态映射挂臂；绝不反向改写绑定）。
 */
export interface WorkflowCanvasRegionArmView { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  armId: 'then' | 'else' | 'bypass' | 'body' | `arm-${number}`;
  armSeq: number;
  callSiteIds: readonly number[];
  /** 该臂存在已绑定实例（全 run 口径）。 */
  taken: boolean;
  /** 该臂有已绑定实例的 cycle 序（1-based 升序；缺实例 = 空数组，画布保持候选态）。 */
  takenCycles: readonly number[];
  /** 臂内已绑定实例数。 */
  instanceCount: number;
}

/**
 * branch 声明 region 的派生视图（骨架 branchRegions + 步骤绑定证据的合成）：label 是
 * 臂组标题，arms 按 armSeq 升序；linearBody = 单 body 臂的标签化线性段（无分叉语义，
 * 只给原线性段加标签不制造分叉/汇聚边）。
 */
export interface WorkflowCanvasRegionView { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  branchId: string;
  label: string;
  phase: string | null;
  parentBranchId?: string;
  loopNest: number;
  entrySiteId?: number;
  joinSiteId?: number;
  /** 单 body 臂（标签化线性段）。 */
  linearBody: boolean;
  arms: readonly WorkflowCanvasRegionArmView[];
  unsupportedReason?: string;
}

/** 画布派生产物（双层合成的唯一形态）。 */
export interface WorkflowCanvasResult { // oe-exempt:20261216:framework:wire 形状契约（GUI/TUI 双呈现面共享的 plain-JSON 数据面，单实现常态）
  /** 骨架可用（parsed === true）。false 时画布显示「骨架不可用」+ 纯运行态列。 */
  skeletonParsed: boolean;
  skeletonError?: string;
  /** Cycle 泳道序。 */
  cycles: WorkflowCanvasCycle[];
  /** 未归属实例分组（无静态对应；永不伪造节点）。 */
  unattributed: WorkflowCanvasInstance[];
  /** 静态阶段序（declaredPhases ∪ skeleton.phases——开跑前列划分）。 */
  staticPhases: string[];
  /** branch 声明 region 视图（声明拓扑 + I10 绑定证据；零声明 = 空数组）。 */
  branchRegions: WorkflowCanvasRegionView[];
  /** token 三级统计：单步见卡内实例、本轮见 cycle.tokens、整 Run 见 totalTokens。 */
  totalTokens: number;
  /** 实例总数（绑定的 + 未归属）。 */
  instanceCount: number;
}
