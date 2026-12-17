// use-candidate-sources —— InputOverlay 候选数据源装配（自 InputOverlay.vue 提取的
// composable，行为零变化；script 行数预算回归项）。
//
// 数据源（动态来源，壳层零写死枚举）：命令 = session.getCommands（pi 真源 command 项，
// skill 项剔除——滞后快照由 registry 源承接）；技能 = registry globalSkills∪projectSkills
// （core config 域 RPC 对移动壳可达，桌面 useGlobalSkills/useProjectSkills 消费同一
// transport API）；会话 = sessionList 投影；子代理 = subagent-records 全量（桌面 @ 通道
// 全量口径，非仅 running）+ 固定「新建子代理…」尾项（pinned）。
//
// 拉取时序（broadcast 时序竞争规则的主动拉取模式）：挂载主动拉命令清单 + registry 技能；
// 切会话重拉 registry 技能（按 cwd 分区）。
import { computed, onMounted, ref, watch } from 'vue'
import { getGlobalSkills, getProjectSkills } from '@taiji/core/transport/api/domains/config'
import type { SkillInfo } from '@taiji/shared'
import { fetchSessionCommands, sessionList } from '../shell/app-runtime'
import { subagentRecordsOf } from '../shell/subagent-records'
import type { CandidateItem } from './candidate'

export function useCandidateSources(sessionId: () => string, t: (key: string) => string) {
  const pendingCommands = ref<Array<{ name: string; description?: string; source: string }>>([])
  // registry 技能（/ 通道数据面对齐桌面：pi getCommands 的 skill 项是滞后快照，桌面
  // CommandPopover panel 态已剔除改 registry 源——mobile 同判同源）。
  const registrySkills = ref<SkillInfo[]>([])

  /** 内部命令过滤（`__` 前缀 = host 内部命令不可见；桌面 internal-command-filter 同约定） */
  function isInternalName(name: string): boolean {
    return name.startsWith('__')
  }

  /** registry 技能拉取：global ∪ project（按 cwd 分区；name 去重——桌面 buildSkillCandidates 同口径）。
   *  独立数据源 Promise.allSettled（全局/项目任一失败不拖垮另一路，失败路静默空表）。 */
  async function loadRegistrySkills(): Promise<void> {
    const cwd = sessionList.value.find((s) => s.id === sessionId())?.cwd ?? null
    const [global, project] = await Promise.allSettled([
      getGlobalSkills(),
      cwd === null ? Promise.resolve<SkillInfo[]>([]) : getProjectSkills(cwd),
    ])
    if (global.status === 'rejected') console.warn('[input-overlay] getGlobalSkills failed:', global.reason)
    if (project.status === 'rejected') console.warn('[input-overlay] getProjectSkills failed:', project.reason)
    const seen = new Set<string>()
    const merged: SkillInfo[] = []
    for (const result of [global, project]) {
      if (result.status !== 'fulfilled') continue
      for (const s of result.value) {
        if (seen.has(s.name)) continue
        seen.add(s.name)
        merged.push(s)
      }
    }
    registrySkills.value = merged
  }

  const candidateItems = computed<CandidateItem[]>(() => {
    const fromCommands: CandidateItem[] = pendingCommands.value
      .filter((c) => c.source !== 'skill' && !isInternalName(c.name))
      .map((c) => ({ name: c.name, kind: 'command' as const, description: c.description }))
    const fromSkills: CandidateItem[] = registrySkills.value
      .filter((s) => !isInternalName(s.name))
      .map((s) => ({ name: s.name, kind: 'skill' as const, description: s.description }))
    const fromSessions: CandidateItem[] = sessionList.value.map((s) => ({
      name: s.label,
      kind: 'session' as const,
      id: s.id,
      description: s.cwd,
    }))
    // 全量 records（桌面 buildSubagentCandidates 同口径）：slug 缺省兜底 subagentId；
    // 副行 = agent（缺省 direct）· status（桌面 subText 同构）
    const fromSubagents: CandidateItem[] = subagentRecordsOf(sessionId()).map((r) => ({
      name: r.slug || r.subagentId,
      kind: 'subagent' as const,
      id: r.subagentId,
      description: [r.agent || 'direct', r.status].filter(Boolean).join(' · '),
    }))
    const newSubagent: CandidateItem = { name: t('mobile.candidate.newSubagent'), kind: 'subagent', pinned: true }
    return [...fromCommands, ...fromSkills, ...fromSessions, ...fromSubagents, newSubagent]
  })

  /** label → sessionId（# 会话候选 chip 组装；sessionList 投影内查——同 label 取首个，与行展示同源） */
  function findSessionIdByLabel(label: string): string | undefined {
    return sessionList.value.find((s) => s.label === label)?.id
  }

  onMounted(() => {
    // 候选数据源主动拉：命令清单 + registry 技能
    fetchSessionCommands(sessionId())
      .then((list) => {
        pendingCommands.value = list
      })
      .catch((e) => {
        console.warn('[input-overlay] getCommands failed:', e)
        pendingCommands.value = []
      })
    void loadRegistrySkills()
  })

  // 切会话重拉 registry 技能（按 cwd 分区；挂载时序由上方 onMounted 承接）
  watch(sessionId, () => {
    void loadRegistrySkills()
  })

  return { candidateItems, findSessionIdByLabel, loadRegistrySkills }
}
