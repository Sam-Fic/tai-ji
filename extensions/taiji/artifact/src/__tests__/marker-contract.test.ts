import { describe, it, expect } from 'vitest'
import { ARTIFACT_MARKER_ACTIONS, isArtifactMarkerPayload } from '@zhushanwen/extension-protocol'

describe('pi-artifact marker contract', () => {
  it('四个工具对应四个 marker action 且 snake_case', () => {
    expect(ARTIFACT_MARKER_ACTIONS).toEqual(['register', 'present', 'comments_list', 'comment_respond'])
    for (const action of ARTIFACT_MARKER_ACTIONS) {
      expect(/^[a-z0-9_]+$/.test(`artifact_${action}`)).toBe(true)
    }
  })

  it('present 参数支持调用会话缺省（sessionId 省略）', () => {
    expect(isArtifactMarkerPayload({ action: 'present', params: { key: { providerId: 'file', artifactId: 'index.html' } } })).toBe(true)
  })
})
