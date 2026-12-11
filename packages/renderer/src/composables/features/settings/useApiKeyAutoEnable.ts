/**
 * useApiKeyAutoEnable —— provider 启用开关链路 + 「apikey 配置完成即自动启用」增强。
 *
 * 从 ProviderPage 收编 onToggleEnabled/toggling（wave4 C1 乐观更新 + 回滚链路原样搬迁，
 * 页面 template 解构同名不变），并叠加 afterApiKeySave：
 *
 * 背景：runtime 侧 setProvider 新建分支与 importer applyImport 已自动 ensureProviderInWhitelist
 * （新建/导入即启用）；唯一缺口是「编辑已存在但被禁用的 provider」——setProvider 编辑分支
 * 不动 enabledModels 白名单，用户重填 apikey 后仍需手动拨开关。
 *
 * 判定信号 = 本次保存是否写入非空 apiKey（save() 的 wroteApiKey / QuickSetup 的 data.apiKey），
 * 不用 ProviderInfo.authMethod 状态判定：编辑体新建未切形态的 provider authMethod 聚合为
 * undefined（严格判定漏「重填 key」主诉场景；放宽判定会误启存量无标注的 OAuth provider——
 * catalog 的 apiKeySet 含 auth.json OAuth 凭据无法区分）。oauth/ambient 形态保存不携带
 * apiKey，天然不触发；未来新增 provider 零代码（无清单）。
 *
 * no-op 边界：wroteApiKey=false（只改配置不动凭据/清除 key，尊重此前的禁用意图）；列表中
 * 无该 provider（新建，broadcast 未回——runtime ensure 已启用）；已启用（幂等）。
 */
import { ref } from 'vue'
import { getSettingsTransport, getSettingsStore } from '@taiji/core'
import { runOptimisticUpdate } from '@taiji/core/foundation/optimistic-update'
import { useToast } from '@/composables/useToast'
import i18n from '@/i18n'
import type { ProviderInfo } from '@taiji/shared'
import { buildProviderLabelIndex } from '@taiji/shared'

const t = i18n.global.t

export function useApiKeyAutoEnable(opts: {
  /** 当前 provider 列表读取器（ProviderPage props.providers 的 getter——enabled 旧值即真值：setProvider 编辑分支不改白名单） */
  providers: () => ProviderInfo[]
  /** 动作错误上报（写页面常驻 inline error，与删除/设默认共用） */
  setActionError: (msg: string) => void
}) {
  /** toggle 中的 provider id 集合（防双击） */
  const toggling = ref<Set<string>>(new Set())
  const settingsStore = getSettingsStore()
  const toast = useToast()

  /** 启用开关：乐观更新 store + config.toggleProviderEnabled 持久化（wave4 C1），失败回滚。返回是否成功 */
  async function onToggleEnabled(p: ProviderInfo, enabled: boolean): Promise<boolean> {
    if (toggling.value.has(p.id)) return false
    opts.setActionError('')
    const next = new Set(toggling.value)
    next.add(p.id)
    toggling.value = next
    try {
      // 乐观更新协议（回滚语义唯一 = 失败回滚 + rethrow）：apply 顺带捕获旧值供回滚。
      // 失败在本调用方映射到既有错误范围（actionError + 返回值 false），用户可见行为不变。
      let old = false
      await runOptimisticUpdate({
        apply: () => {
          old = settingsStore.setProviderEnabled(p.id, enabled)
        },
        rollback: () => {
          settingsStore.setProviderEnabled(p.id, old)
        },
        // wave4：走 toggleProviderEnabled（写 enabledModels 白名单）。旧 setProvider({enabled})
        // 在 wave3 停用 provider 级 enabled 写入后无效。newDefault 经 onDefaults 订阅推回。
        // provider-instances 设计：实例行启停走 setProviderInstanceEnabled（写实例记录 enabled
        // 字段，注册层过滤）——与 catalog/custom 的白名单机制正交，R1 停用不删定义与凭据。
        // reply 回显 providerId 在此无消费，await 后丢弃（乐观更新协议回滚语义不变）。
        commit: async () => {
          if (p.kind === 'instance') {
            await getSettingsTransport().setProviderInstanceEnabled(p.id, enabled)
          } else {
            await getSettingsTransport().toggleProviderEnabled(p.id, enabled)
          }
        },
      })
      if (!enabled && settingsStore.defaultModel.value.startsWith(`${p.id}/`)) {
        settingsStore.defaultModel.value = ''
      }
      return true
    } catch (e) {
      opts.setActionError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      const after = new Set(toggling.value)
      after.delete(p.id)
      toggling.value = after
    }
  }

  /** 保存成功后：本次写入了非空 apiKey 且 provider 当前未启用 → 自动启用 + toast（复用手动开关链路） */
  async function afterApiKeySave(providerId: string, wroteApiKey: boolean): Promise<void> {
    if (!wroteApiKey) return
    const p = opts.providers().find(x => x.id === providerId)
    if (!p || p.enabled) return
    const ok = await onToggleEnabled(p, true)
    if (!ok) return
    // toast 对象名用标签原语（F6 同族收口）：同名 custom 与首实例时裸 name 不可辨，
    // 与行名/删除确认同一单点（同名 = `name (id)`）。
    const label = buildProviderLabelIndex(opts.providers()).get(p.id) ?? p.name
    toast.info(t('settings.provider.autoEnabledToast', { name: label }))
  }

  return { toggling, onToggleEnabled, afterApiKeySave }
}
