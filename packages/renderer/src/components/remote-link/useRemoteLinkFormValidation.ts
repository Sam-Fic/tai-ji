/**
 * RemoteLinkDialog 表单字段与校验（desktop-remote-connect M2 自组件拆分：script setup
 * 300 行上限——字段状态 + 三字段校验是内聚单元，搬出后对话框组件只剩装配与连接编排）。
 *
 * 校验判据与 shared parseConnectionString / REMOTE_TOKEN_HEX64 同源；长度上界
 * REMOTE_HOST_MAX_LENGTH / REMOTE_LABEL_MAX_LENGTH 是 shared 单源常量，与 main 侧
 * validators 同值——超长输入给内联格式错误，不放行到 IPC 层吃 invoke rejection。
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { MAX_PORT, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, REMOTE_TOKEN_HEX64 } from '@taiji/shared'

export function useRemoteLinkFormValidation() {
  const { t } = useI18n()

  /** 表单字段（失败保留输入：error 面板「返回修改」回到 form 时值原样还在） */
  const addr = ref('')
  const token = ref('')
  const hostName = ref('')
  const addrError = ref('')
  const tokenError = ref('')
  const nameError = ref('')
  /** 保存通道勾选态（validateName 依赖：checked 后名称必填） */
  const saveChecked = ref(false)

  function validateAddr(): { host: string; port: number } | null {
    addrError.value = ''
    const raw = addr.value.trim()
    const colonIdx = raw.lastIndexOf(':')
    const host = colonIdx === -1 ? '' : raw.slice(0, colonIdx)
    const portRaw = colonIdx === -1 ? '' : raw.slice(colonIdx + 1)
    if (host === '' || /[\s/:]/.test(host) || host.length > REMOTE_HOST_MAX_LENGTH) {
      addrError.value = t('settings.remoteLink.dialog.addrErrorFormat')
      return null
    }
    if (!/^\d+$/.test(portRaw)) {
      addrError.value = t('settings.remoteLink.dialog.addrErrorPort')
      return null
    }
    const port = Number(portRaw)
    if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
      addrError.value = t('settings.remoteLink.dialog.addrErrorPort')
      return null
    }
    return { host, port }
  }

  function validateToken(): boolean {
    tokenError.value = ''
    const value = token.value.trim()
    if (!REMOTE_TOKEN_HEX64.test(value)) {
      tokenError.value = t('settings.remoteLink.dialog.tokenError')
      return false
    }
    return true
  }

  function validateName(): boolean {
    nameError.value = ''
    if (!saveChecked.value) return true
    // 名称可留空（desktop-remote-connect M2 §2.2：连接过自动进列表，不要求用户命名）——
    // main 侧缺省 = 远端 hostname 回退 host（archive-connected.ts）；只拦超长（shared 上界）
    const name = hostName.value.trim()
    if (name.length > REMOTE_LABEL_MAX_LENGTH) {
      nameError.value = t('settings.remoteLink.dialog.nameError')
      return false
    }
    return true
  }

  /** 关闭/重开时清全部校验错误（resetDialogState 消费） */
  function clearErrors(): void {
    addrError.value = ''
    tokenError.value = ''
    nameError.value = ''
  }

  return {
    addr,
    token,
    hostName,
    addrError,
    tokenError,
    nameError,
    saveChecked,
    validateAddr,
    validateToken,
    validateName,
    clearErrors,
  }
}
