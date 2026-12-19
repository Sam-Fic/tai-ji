import { describe, expect, it } from 'vitest'
import type { UpdateErrorPayload } from '@taiji/shared'
import { createStartupErrorQueue } from '../startup-error-queue.js'

function rejection(reason: string): UpdateErrorPayload {
  return { stage: 'replacing', message: '', errorCode: `COMPAT_FERRY_REJECTED:${reason}` }
}

describe('startup-error-queue：启动相位升级错误补投', () => {
  it('启动相位入队的载荷在 renderer 启动拉取（drain）时补投', () => {
    const sent: UpdateErrorPayload[] = []
    const queue = createStartupErrorQueue((payload) => sent.push(payload))
    queue.enqueue(rejection('holder-version-unsupported'))
    // 启动相位的即时推送落在 renderer 订阅之前 → 丢失
    sent.length = 0
    queue.drain()
    expect(sent).toEqual([rejection('holder-version-unsupported')])
  })

  it('drain 一次性：排空后不再重复补投', () => {
    const sent: UpdateErrorPayload[] = []
    const queue = createStartupErrorQueue((payload) => sent.push(payload))
    queue.enqueue(rejection('holder-state'))
    sent.length = 0
    queue.drain()
    queue.drain()
    expect(sent).toHaveLength(1)
  })

  it('订阅后到达的拒绝即时推送可见，队列仍持有同一条供下一次启动拉取补投', () => {
    const sent: UpdateErrorPayload[] = []
    const queue = createStartupErrorQueue((payload) => sent.push(payload))
    queue.drain()
    queue.enqueue(rejection('no-update-credential'))
    expect(sent).toEqual([rejection('no-update-credential')])
    sent.length = 0
    queue.drain()
    expect(sent).toEqual([rejection('no-update-credential')])
  })
})
