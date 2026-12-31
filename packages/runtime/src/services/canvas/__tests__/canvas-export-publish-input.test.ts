/** @real-impl src/services/artifact/publish-input.ts, src/services/canvas/canvas-service.ts, src/utils/fs-utils.ts, src/utils/jsonl.ts */

import { describe, expect, it } from 'vitest'
import { buildPublishInput } from '../../artifact/publish-input.js'
import {
  buildConvergedCanvas,
  createCanvas,
  makeService,
  SID,
  type ServiceHandle,
} from './canvas-helpers.js'
import type { CanvasExportPublisher } from '../canvas-service.js'

describe('canvas export 发布输入对拍（CanvasService.export ↔ publish-input 下沉单源）', () => {
  it('CanvasService.export 实际发布输入 === 下沉函数同参输出（防两通道装配规则分叉）', async () => {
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


      const built = buildPublishInput({
        namespace: 'canvas',
        subDir: conv.canvasId,
        fileName: 'planning-doc.md',
        content: 'ignored',
        kind: 'markdown',
        format: 'markdown',
        supportingFiles: [],
      })
      expect(built.ok).toBe(true)
      if (!built.ok || !captured) return
      expect(captured.entry).toBe(built.entry)
      expect(captured.manifest).toEqual(built.manifest)
    } finally {
      handle?.dispose()
    }
  })
})
