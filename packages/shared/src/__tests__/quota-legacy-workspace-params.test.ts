/**
 * mapLegacyWorkspaceParams 单测（2026-12 自 runtime quota-params.ts 下沉 shared 的
 * 单源语义锁定）：runtime fetch 侧 params 解析与扩展侧守望帧装配共用同一映射——
 * providers.json 只带旧版单 workspace 字段时折入 params.workspaceUrl，params 在场
 * 优先（原样返回，不合并）。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/quota-legacy-workspace-params.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mapLegacyWorkspaceParams } from '../quota-types'

describe('mapLegacyWorkspaceParams · 读侧映射语义（单源 SSOT）', () => {
  it('undefined 条目 → undefined（无配置语义）', () => {
    expect(mapLegacyWorkspaceParams(undefined)).toBeUndefined()
  })

  it('params 在场优先：原样返回，不与 legacy workspace 合并', () => {
    expect(mapLegacyWorkspaceParams({
      params: { workspaceUrl: 'https://canonical.example/ws' },
      workspace: 'https://legacy.example/ws',
    })).toEqual({ workspaceUrl: 'https://canonical.example/ws' })
    expect(mapLegacyWorkspaceParams({
      params: { orgId: 'org-1' },
      workspace: 'https://legacy.example/ws',
    })).toEqual({ orgId: 'org-1' })
  })

  it('params 缺席且 legacy workspace 在场 → 折入 { workspaceUrl }', () => {
    expect(mapLegacyWorkspaceParams({ workspace: 'https://legacy.example/ws' })).toEqual({
      workspaceUrl: 'https://legacy.example/ws',
    })
  })

  it('params 缺席且 workspace 也缺 → undefined（与旧 workspace 清除态一致）', () => {
    expect(mapLegacyWorkspaceParams({})).toBeUndefined()
    expect(mapLegacyWorkspaceParams({ params: undefined, workspace: undefined })).toBeUndefined()
  })

  it('空 params 对象按在场处理（写侧空表落 undefined 的约定之外，读侧不二次改写）', () => {
    expect(mapLegacyWorkspaceParams({ params: {}, workspace: 'https://legacy.example/ws' })).toEqual({})
  })
})
