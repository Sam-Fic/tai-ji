/**
 * plan-state entry legacy 读取（plan-mode-audit-remediation D-B4-1：旧 entry 映射单源下沉）。
 *
 * plan-state entry 是磁盘持久化数据，真实跨版本存在：新 schema（state / resumeHint，状态机
 * 显式化 D2 取代式演进）与旧 schema（reviewState / reviewStateSource 已停写）在历史 session
 * 文件中长期并存。读取规则与 entry schema 同属一个变化原因——未来停支持旧 entry 时删除点
 * 唯一（本模块）。
 *
 * 消费方 = 扩展 reconstructPlanState（读方①）+ runtime plan-state-extractor（读方②）直引；
 * renderer 侧兜底映射已随批次 3 条目 1 删除（不引）。原 shared fixture 等价表与双套平行断言
 * 随下沉删除——映射契约唯一断言范围 = 本目录 legacy-entries.test.ts。
 *
 * 范围注记：本模块只承载 lifecycle/resumeHint 两个跨包映射；templateProvidedPath 等其余旧
 * 字段映射仍留扩展读侧（extension 域私有，无第二消费方，无跨包单源诉求）。
 *
 * 纯数据 + 纯函数，零外部依赖（仅同包 state-machine 契约——词表与 coerceState 判定），与 state-machine.ts（纯契约模块）
 * 刻意分文件——legacy 读取规则有自己的退役时钟，不混入长期契约范围。
 */
import type { PlanLifecycleState } from './state-machine'
import { PLAN_LIFECYCLE_STATES } from './state-machine'
import type { PlanDocMeta } from '../../core/types'

/**
 * 收窄后的读出值域（8→5 领域收窄的 codec 出口）：`revising` → planning、`dispatching` →
 * approved 在本函数单点完成（MVP §6.2 Plan codec），消费方（扩展 state 重建 / runtime
 * extractor）不再见两旧值。
 */
export type PlanLifecycleStateRead = Exclude<PlanLifecycleState, 'revising' | 'dispatching'>

/**
 * plan-state entry 的 customType（pi appendEntry custom entry 判别键）。磁盘形态冻结：
 * 扩展写读两侧（persistPlanState / isPlanStateEntry）与 runtime 派生视图链（plan-state-extractor /
 * session-records）均消费本常量，值同源——改值即历史会话全部失联，禁改（冻结锚测试见
 * 本目录 legacy-entries.test.ts）。
 */
export const PLAN_STATE_CUSTOM_TYPE = 'plan-state'

/**
 * 生命周期状态读取（D2 读方①②共用映射，原扩展 state.ts / runtime extractor 内联拷贝的
 * 单源归并）：
 * ① 新字段直读（值域检查 = 机器 coerceState 归化，词表外/原型链键垃圾值按缺失处理，
 *    落映射——不信任外部写入；M4 白名单口径统一）；
 * ② 旧 entry 无 state（或垃圾 state）时映射 reviewState（awaiting→reviewing /
 *    revising→revising / 其余值→planning|idle 按 isActive）。
 */
export function readLifecycleState(
  data: { state?: unknown; reviewState?: unknown },
  isActive: boolean,
): PlanLifecycleStateRead {
  const raw = data.state
  if (typeof raw === 'string' && (PLAN_LIFECYCLE_STATES as readonly string[]).includes(raw)) {
    // 收窄 codec 单点：revising→planning（修订归规划期）、dispatching→approved（批准事实
    // 保留——表单挂起期等同已批准未执行）。其余值直读；includes 词表守卫是运行时白名单，
    // TS 不随 includes 收窄，此处 cast 安全（raw 已验为词表成员）。
    if (raw === 'revising') return 'planning'
    if (raw === 'dispatching') return 'approved'
    return raw as PlanLifecycleStateRead
  }
  if (data.reviewState === 'awaiting') return 'reviewing'
  if (data.reviewState === 'revising') return 'planning'
  return isActive ? 'planning' : 'idle'
}

/**
 * resumeHint 读取（D2 读方①②共用映射）：新字段直读（只认 'resubmit' 一字面量）+
 * 旧 reviewStateSource 同义映射（'explain' 等存量值归无值——explain 交互已删）；
 * resumeHint 存在但非法（垃圾值）时不挡 reviewStateSource 映射（与原两份拷贝逐字同构）。
 */
export function readResumeHint(
  data: { resumeHint?: unknown; reviewStateSource?: unknown },
): 'resubmit' | undefined {
  if (data.resumeHint === 'resubmit') return 'resubmit'
  return data.reviewStateSource === 'resubmit' ? 'resubmit' : undefined
}

/**
 * plan-state entry 的 docs 读取（读方①②共用单源）：逐项白名单重建 PlanDocMeta。
 * 规则：fileName/absPath 非 string 丢弃；sourceSkill 非 string 归 ''；version 非 number 归 1；
 * artifactId 仅 string 且非空时透传（缺失不落键——旧 entry 输出四字段与旧读侧逐字同构）。
 */
export function readPlanDocMetas(input: unknown): PlanDocMeta[] {
  if (!Array.isArray(input)) return []
  const out: PlanDocMeta[] = []
  for (const item of input) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const d = item as Record<string, unknown>
    if (typeof d.fileName !== 'string' || typeof d.absPath !== 'string') continue
    const meta: PlanDocMeta = {
      fileName: d.fileName,
      absPath: d.absPath,
      sourceSkill: typeof d.sourceSkill === 'string' ? d.sourceSkill : '',
      version: typeof d.version === 'number' ? d.version : 1,
    }
    if (typeof d.artifactId === 'string' && d.artifactId !== '') meta.artifactId = d.artifactId
    out.push(meta)
  }
  return out
}
