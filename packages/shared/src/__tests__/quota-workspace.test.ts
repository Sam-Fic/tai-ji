/**
 * normalizeQuotaWorkspaceUrl 单测（P1-1，timeout-audit-hygiene-batch D1-1）。
 *
 * 覆盖：完整 URL 与裸 wrk_ id 两形态归一化、尾路径收敛、非法输入（非 URL /
 * 非 opencode.ai 域 / 路径无 wrk_ id / 空输入）报错文案可操作。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/quota-workspace.test.ts
 */
import { describe, it, expect } from 'vitest'
import { extractQuotaWorkspaceId, normalizeQuotaParamValue, mapLegacyWorkspaceParams } from '../quota-types'
import { QUOTA_PRESETS } from '../quota-presets'

describe('normalizeQuotaWorkspaceUrl · 两形态归一化（P1-1）', () => {
  it('裸 wrk_ id → 规范额度页 URL', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', 'wrk_userowned01')).toEqual({
      ok: true,
      value: 'https://opencode.ai/workspace/wrk_userowned01/go',
    })
  })

  it('完整 /go 额度页 URL → 规范 URL（原样收敛）', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', 'https://opencode.ai/workspace/wrk_abc123/go')).toEqual({
      ok: true,
      value: 'https://opencode.ai/workspace/wrk_abc123/go',
    })
  })

  it('完整 URL 尾路径差异（/usage 等其他页）→ 收敛为 /go 额度页', () => {
    const r = normalizeQuotaParamValue('opencode-workspace', 'https://opencode.ai/workspace/wrk_abc123/usage')
    expect(r).toEqual({ ok: true, value: 'https://opencode.ai/workspace/wrk_abc123/go' })
  })

  it('完整 URL 无尾路径（以 id 结尾）→ 收敛为 /go 额度页', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', 'https://opencode.ai/workspace/wrk_abc123')).toEqual({
      ok: true,
      value: 'https://opencode.ai/workspace/wrk_abc123/go',
    })
  })

  it('输入含首尾空白 → trim 后归一化', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', '  wrk_x9\n')).toEqual({
      ok: true,
      value: 'https://opencode.ai/workspace/wrk_x9/go',
    })
  })
})

describe('normalizeQuotaWorkspaceUrl · 非法输入报错（P1-1）', () => {
  it('空串 / 纯空白 → error', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', '').ok).toBe(false)
    expect(normalizeQuotaParamValue('opencode-workspace', '   ').ok).toBe(false)
  })

  it('非 URL 非-id 文本 → error（文案含期望形态示例）', () => {
    const r = normalizeQuotaParamValue('opencode-workspace', 'hello world')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('wrk_')
  })

  it('http 协议的 opencode URL → 归一化为 https 规范 URL（升级不降级）', () => {
    const r = normalizeQuotaParamValue('opencode-workspace', 'http://opencode.ai/workspace/wrk_abc/go')
    expect(r).toEqual({ ok: true, value: 'https://opencode.ai/workspace/wrk_abc/go' })
  })

  it('他域 URL（钓鱼域）→ error，文案点名 cookie 仅发往 opencode.ai', () => {
    const r = normalizeQuotaParamValue('opencode-workspace', 'https://evil.example.com/workspace/wrk_abc/go')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('opencode.ai')
      expect(r.error).toContain('evil.example.com')
    }
  })

  it('opencode.ai 域但路径无 wrk_ id → error', () => {
    const r = normalizeQuotaParamValue('opencode-workspace', 'https://opencode.ai/other/page')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('wrk_')
  })

  it('路径中 id 形态非法（非 wrk_ 前缀）→ error', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', 'https://opencode.ai/workspace/abc123/go').ok).toBe(false)
  })
})

describe('QUOTA_PRESETS · requiresWorkspace 标记（D1-1）', () => {
  it('仅资源维度 fetcher 声明 requiresWorkspace（opencode-go / opendesign），账号维度不声明', () => {
    const requiring = QUOTA_PRESETS.filter((p) => p.params && p.params.length > 0)
    expect(requiring.map((p) => p.fetcher)).toEqual(['opencode-go', 'opendesign'])
  })
})

describe('normalizeQuotaWorkspaceUrl · opendesign 分流', () => {
  const USAGE = (id: string) => `https://amr-api.open-design.ai/api/v1/workspaces/${id}/billing/coding-plan-usage`

  it('裸 workspace id（fetcherId=opendesign）→ 规范额度查询 URL', () => {
    expect(normalizeQuotaParamValue('opendesign-workspace', 'b8jtqydx4xmfogrkjokgonsp')).toEqual({
      ok: true,
      value: USAGE('b8jtqydx4xmfogrkjokgonsp'),
    })
  })

  it('完整 API URL（fetcherId=opendesign）→ 收敛为规范 URL', () => {
    expect(normalizeQuotaParamValue('opendesign-workspace', USAGE('wsabc123'))).toEqual({
      ok: true,
      value: USAGE('wsabc123'),
    })
  })

  it('不带 fetcherId 时同样的 id 输入走 opencode 规则 → error（分流生效证据）', () => {
    expect(normalizeQuotaParamValue('opencode-workspace', 'b8jtqydx4xmfogrkjokgonsp').ok).toBe(false)
  })

  it('他域 URL（fetcherId=opendesign）→ error，文案点名 cookie 仅发往 amr-api.open-design.ai', () => {
    const r = normalizeQuotaParamValue('opendesign-workspace', 'https://evil.example.com/api/v1/workspaces/wsabc123/billing/coding-plan-usage')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('amr-api.open-design.ai')
      expect(r.error).toContain('evil.example.com')
    }
  })

  it('域正确但路径无 workspace id（fetcherId=opendesign）→ error', () => {
    expect(normalizeQuotaParamValue('opendesign-workspace', 'https://amr-api.open-design.ai/other/page').ok).toBe(false)
  })

  it('id 含非法字符（大写/连字符，fetcherId=opendesign）→ error', () => {
    expect(normalizeQuotaParamValue('opendesign-workspace', 'WS-abc123').ok).toBe(false)
  })

  it('过短输入（fetcherId=opendesign）→ error（不满足 id 最短形态）', () => {
    expect(normalizeQuotaParamValue('opendesign-workspace', 'abc').ok).toBe(false)
  })
})

describe('extractQuotaWorkspaceId · 读侧 id 提取', () => {
  it('规范 URL（normalizeQuotaWorkspaceUrl 产物）→ 提取 id', () => {
    expect(extractQuotaWorkspaceId('https://opencode.ai/workspace/wrk_abc123/go')).toBe('wrk_abc123')
  })

  it('裸 wrk_ id → 原样返回', () => {
    expect(extractQuotaWorkspaceId('wrk_abc123')).toBe('wrk_abc123')
  })

  it('其他路径形态（如 /console/<id>/go）→ 提取 id（读侧容忍存量数据形态差异）', () => {
    expect(extractQuotaWorkspaceId('https://opencode.ai/console/wrk_abc123/go')).toBe('wrk_abc123')
  })

  it('首尾空白 → trim 后提取', () => {
    expect(extractQuotaWorkspaceId('  https://opencode.ai/workspace/wrk_abc123/go  ')).toBe('wrk_abc123')
  })

  it('无 wrk_ id → null（调用方按配置不可用处理）', () => {
    expect(extractQuotaWorkspaceId('https://opencode.ai/console')).toBeNull()
    expect(extractQuotaWorkspaceId('')).toBeNull()
  })
})

// ── mapLegacyWorkspaceParams 读侧映射（自 quota-legacy-workspace-params.test.ts 并簇——runtime quota-params 下沉 shared 的单源语义锁定）──
// runtime fetch 侧 params 解析与扩展侧守望帧装配共用同一映射——providers.json 只带旧版
// 单 workspace 字段时折入 params.workspaceUrl，params 在场优先（原样返回，不合并）。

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
