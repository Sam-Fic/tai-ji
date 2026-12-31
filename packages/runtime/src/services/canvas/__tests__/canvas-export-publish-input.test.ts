/** @real-impl src/services/artifact/publish-input.ts, src/services/canvas/canvas-service.ts, src/utils/fs-utils.ts, src/utils/jsonl.ts */

import { describe, expect, it } from 'vitest'
import {
  buildConvergedCanvas,
  createCanvas,
  makeService,
  SID,
  type ServiceHandle,
} from './canvas-helpers.js'
import type { CanvasExportPublisher } from '../canvas-service.js'

describe('canvas export 发布输出契约（CanvasService.export → publisher 实传值直断言）', () => {
  it('planning-doc 导出传给 publisher 的 entry / manifest 等于发布装配契约的确定性形态', async () => {
    let captured: { entry: string; manifest: unknown } | undefined
    const publisher: CanvasExportPublisher = async (input) => {
      captured = { entry: input.entry, manifest: input.manifest }
      return {
        ok: true,
        ref: { sessionId: SID, providerId: 'file', artifactId: input.entry, kind: 'markdown', revision: 'r1' },
      }
    }
    let handle: ServiceHandle | undefined
    try {
      handle = makeService({ publishArtifact: publisher })
      const base = await createCanvas(handle.svc)
      const conv = await buildConvergedCanvas(handle.svc, base)
      const reply = await handle.svc.mutate(
        { action: 'export', params: { canvasId: conv.canvasId, target: { target: 'planning-doc' } } },
        'user',
        SID,
      )
      expect(reply.ok).toBe(true)
      expect(captured).toBeDefined()
      // 直接断言生产链路实传值（装配单源 publish-input.buildPublishInput 已在
      // publishExportArtifact 生产代码内调用；此处不再平行调用同函数做同义反复对拍）。
      const entry = `canvas/${conv.canvasId}/planning-doc.md`
      expect(captured?.entry).toBe(entry)
      expect(captured?.manifest).toEqual({
        schemaVersion: 1,
        kind: 'markdown',
        format: 'markdown',
        entry,
        origin: { kind: 'canvas', refId: conv.canvasId },
        supportingFiles: [],
      })
    } finally {
      handle?.dispose()
    }
  })
})
