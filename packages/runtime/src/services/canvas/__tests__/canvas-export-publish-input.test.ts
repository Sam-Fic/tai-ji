/** @real-impl src/services/artifact/publish-input.ts, src/services/canvas/canvas-service.ts, src/utils/fs-utils.ts, src/utils/jsonl.ts */

import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import {
  buildConvergedCanvas,
  createCanvas,
  makeService,
  makeTmpCanvasDir,
  removeDir,
  SID,
  type ServiceHandle,
} from './canvas-helpers.js'
import type { CanvasExportPublisher } from '../canvas-service.js'
import { assembleCanvas } from '../../../transport/canvas-assembly.js'
import { getDataDir } from '@taiji/shared/paths'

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


// ======================================================================
// 增量覆盖补强（Gate-1.6）：导出发布未装配的结构化拒绝 / 基础设施失败语义 /
// 内存镜像摘除后的重建寻址 / 清单视图派生 / 装配体广播接线
// ======================================================================

describe('CanvasService 失败语义补充（export 未装配 / 落盘失败 / 重建寻址）', () => {
  it('publishArtifact 未注入 → export 折为 artifact_publish_failed 结构化失败（不落事件不进内存）', async () => {
    let handle: ServiceHandle | undefined
    try {
      handle = makeService()
      const base = await createCanvas(handle.svc)
      const conv = await buildConvergedCanvas(handle.svc, base)
      const reply = await handle.svc.mutate(
        { action: 'export', params: { canvasId: conv.canvasId, target: { target: 'planning-doc' } } },
        'user',
        SID,
      )
      expect(reply.ok).toBe(false)
      if (!reply.ok) {
        expect(reply.error.code).toBe('artifact_publish_failed')
        expect(reply.error.message).toContain('导出发布通道未装配')
        expect(reply.error.recover).toContain('ArtifactRepository')
      }
      // 失败先行：事件未落盘、状态未提交（seq 仍停在 create 的事件数内）
      expect(handle.svc.listCanvases(SID).canvases).toHaveLength(1)
    } finally {
      handle?.dispose()
    }
  })

  it('落盘目录被外部破坏（目录位被文件占据）→ mutate 基础设施失败上抛 + 内存镜像摘除；后续 transform 经 loadCanvas 重建 miss 报 canvas_not_found', async () => {
    let handle: ServiceHandle | undefined
    try {
      handle = makeService()
      const base = await createCanvas(handle.svc)
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        // 破坏落盘位：canvas 目录删除后原位放同名文件（ensureDir/append 必然失败）
        const canvasDir = join(handle.dir, 'ext-sessions', SID, 'canvases', base.canvasId)
        removeDir(canvasDir)
        const { writeFileSync } = await import('node:fs')
        writeFileSync(canvasDir, 'occupied')
        // 基础设施失败语义：mutate reject（领域拒绝才是 reply 失败腿）
        await expect(handle.svc.mutate(
          { action: 'comment', params: { canvasId: base.canvasId, anchorId: base.rootId, text: 'x' } },
          'user',
          SID,
        )).rejects.toThrow()
      } finally {
        errSpy.mockRestore()
      }
      // 写失败 = 内存不得超前磁盘：镜像已摘除 → 后续 transform 走 loadCanvas 重建；
      // 落盘位仍损坏 → 重建 miss（事件流不存在）→ canvas_not_found 结构化拒绝
      const second = await handle.svc.mutate(
        { action: 'comment', params: { canvasId: base.canvasId, anchorId: base.rootId, text: 'y' } },
        'user',
        SID,
      )
      expect(second.ok).toBe(false)
      if (!second.ok) expect(second.error.code).toBe('canvas_not_found')
    } finally {
      handle?.dispose()
    }
  })

  it('listCanvases 派生视图：openComments 统计 pending 评论数', async () => {
    let handle: ServiceHandle | undefined
    try {
      handle = makeService()
      const base = await createCanvas(handle.svc)
      await handle.svc.mutate({ action: 'comment', params: { canvasId: base.canvasId, anchorId: base.rootId, text: '议题一' } }, 'user', SID)
      await handle.svc.mutate({ action: 'comment', params: { canvasId: base.canvasId, anchorId: base.rootId, text: '议题二' } }, 'user', SID)
      const list = handle.svc.listCanvases(SID)
      expect(list.canvases).toHaveLength(1)
      expect(list.canvases[0]).toMatchObject({ canvasId: base.canvasId, openComments: 2 })
      // 非 owner 会话清单为空（归属过滤）
      expect(handle.svc.listCanvases('sid-other').canvases).toHaveLength(0)
    } finally {
      handle?.dispose()
    }
  })
})

describe('assembleCanvas 装配体（onUpdated → handler.broadcastUpdated 广播接线）', () => {
  it('service mutate 成功 → broadcast 回调收到 canvas.updated 全局帧（闭包晚绑定：handler 构造后即就绪）', async () => {
    const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = []
    const messaging = { send: vi.fn(), reply: vi.fn(), sendError: vi.fn() }
    const assembly = assembleCanvas({
      messaging: messaging as never,
      sessionService: { getRpcClient: () => undefined } as never,
      broadcast: (msg) => broadcasts.push({ type: msg.type, payload: msg.payload as Record<string, unknown> }),
      nextPushId: () => 'push-1',
    })
    const createdCanvasId: string[] = []
    try {
      const reply = await assembly.canvasService.mutate(
        { action: 'create', params: { statement: '广播接线验证', criterias: ['c1'], scopeExclusions: [] } },
        'agent',
        SID,
      )
      expect(reply.ok).toBe(true)
      createdCanvasId.push(reply.canvasId as string)
      // 同一事件回执与广播同源同值（成功腿单点）
      expect(broadcasts).toHaveLength(1)
      expect(broadcasts[0]).toMatchObject({
        type: 'canvas.updated',
        payload: { canvasId: reply.canvasId, sessionId: SID, evType: 'CanvasCreated' },
      })
    } finally {
      assembly.canvasService.dispose()
      if (createdCanvasId[0] !== undefined) {
        removeDir(join(getDataDir(), 'ext-sessions', SID, 'canvases', createdCanvasId[0]))
      }
    }
  })

  it('makeTmpCanvasDir 自建目录可注入独立 dataDir（发布装配隔离面回归）', () => {
    const dir = makeTmpCanvasDir()
    expect(dir).toContain('taiji-canvas-test-')
    removeDir(dir)
  })
})
