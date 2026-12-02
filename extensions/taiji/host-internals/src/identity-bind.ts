/**
 * identity-bind 的 verify 中间态：消息体写入与注册已停用，文件保留到 filelog-retire。
 *
 * user 身份改由 msg-id-mapper 写 `taiji.client-msg-id` custom entry；assistant
 * 身份由 runtime live key 与文件 entry id 承担。此模块不再消费 pendingClientUuid，
 * 也不再写 taijiMsgId / taijiEntryId。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export function registerIdentityBind(_pi: ExtensionAPI): void {
  // Intentionally unregistered; retained only so filelog-retire can delete it.
}
