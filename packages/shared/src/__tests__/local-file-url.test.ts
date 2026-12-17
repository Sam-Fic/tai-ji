/**
 * artifactsRelPathOf 纯函数单测（remote-host-parity F11：桌面缓存链路的 rel 推导单点）。
 *
 * 覆盖：标准树内路径取 rel；Windows 反斜杠归一；会话外 / 跨会话路径 → null（HP5 统一
 * 边界的推导侧语义）；树根裸目录（无文件段）→ null。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/local-file-url.test.ts
 */
import { describe, it, expect } from 'vitest'
import { artifactsRelPathOf, localFileUrl } from '../local-file-url'

const SID = '11111111-2222-3333-4444-555555555555'

describe('localFileUrl（既有契约回归）', () => {
  it('整体 encodeURIComponent 编码', () => {
    expect(localFileUrl('/a b/x#1.png')).toBe('local-file:///' + encodeURIComponent('/a b/x#1.png'))
  })
})

describe('artifactsRelPathOf（rel 推导）', () => {
  it('树内路径 → 取 artifacts/ 后段', () => {
    expect(artifactsRelPathOf(`/data/ext-sessions/${SID}/artifacts/report.html`, SID)).toBe('report.html')
    expect(artifactsRelPathOf(`/data/ext-sessions/${SID}/artifacts/sub/dir/x.css`, SID)).toBe('sub/dir/x.css')
  })

  it('Windows 反斜杠路径归一后推导', () => {
    expect(artifactsRelPathOf(`C:\\data\\ext-sessions\\${SID}\\artifacts\\x.html`, SID)).toBe('x.html')
  })

  it('路径同时含其它会话段与本会话段 → 以本会话标记段为准（最近锚定）', () => {
    expect(
      artifactsRelPathOf(`/data/ext-sessions/${SID}/artifacts/ref/ext-sessions/other/artifacts/y.html`, SID),
    ).toBe('ref/ext-sessions/other/artifacts/y.html')
  })

  it('会话外路径 → null', () => {
    expect(artifactsRelPathOf('/home/user/report.html', SID)).toBeNull()
    expect(artifactsRelPathOf('/data/ext-sessions/other-sid/artifacts/x.html', SID)).toBeNull()
  })

  it('artifacts 树根裸目录（无文件段）→ null', () => {
    expect(artifactsRelPathOf(`/data/ext-sessions/${SID}/artifacts/`, SID)).toBeNull()
  })

  it('前缀路径未到 artifacts 段 → null', () => {
    expect(artifactsRelPathOf(`/data/ext-sessions/${SID}/image-cache/x.png`, SID)).toBeNull()
  })
})
