import { describe, expect, it, vi } from 'vitest'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerIdentityBind } from '../identity-bind'

describe('identity-bind verify 中间态', () => {
  it('不注册任何钩子，不写消息体字段', () => {
    const on = vi.fn(() => () => {})
    const appendEntry = vi.fn()
    registerIdentityBind({ on, appendEntry } as unknown as ExtensionAPI)
    expect(on).not.toHaveBeenCalled()
    expect(appendEntry).not.toHaveBeenCalled()
  })
})
