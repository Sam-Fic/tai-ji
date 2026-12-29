/** trellis-case:case-r3-01 */
import { describe, expect, it } from 'vitest'
import { pendingBashTaskIdsOf } from '../pending-entries.js'
import { EXTENSION_FEATURES_FILE_NAME, ExtensionFeaturesFileError, parseExtensionFeaturesFile } from '../extension-features.js'

function reg(id: string, type?: string, extra: Record<string, unknown> = {}): unknown {
  return {
    type: 'custom',
    customType: 'pending:register',
    data: { id, ...(type !== undefined ? { type } : {}), name: id, registeredAt: 1, sessionId: 's1', ...extra },
  }
}

function unreg(id: string, reason = 'completed'): unknown {
  return {
    type: 'custom',
    customType: 'pending:unregister',
    data: { id, reason, status: reason },
  }
}

describe('case-r3-01: pendingBashTaskIdsOf 差集投影', () => {
  it('① register 后在册、unregister 后消失、同 id 重复登记首见去重、resumed 世代复活', () => {
    expect(pendingBashTaskIdsOf([reg('bt-1', 'bash')])).toEqual(['bt-1'])
    expect(pendingBashTaskIdsOf([reg('bt-1', 'bash'), unreg('bt-1')])).toEqual([])
    // 同 id 未申报 resumed 重复登记：首见去重（保留一条）
    expect(pendingBashTaskIdsOf([reg('bt-1', 'bash'), reg('bt-1', 'bash')])).toEqual(['bt-1'])
    // resumed 申报的复活登记：注销后重新在册
    expect(
      pendingBashTaskIdsOf([
        reg('bt-1', 'bash'),
        unreg('bt-1'),
        reg('bt-1', 'bash', { resumed: true }),
      ]),
    ).toEqual(['bt-1'])
  })

  it('② 只收 type==="bash"（workflow/session/subagent 域条目不入）', () => {
    expect(
      pendingBashTaskIdsOf([
        reg('bt-1', 'bash'),
        reg('wf-1', 'workflow'),
        reg('sa-1', 'session'),
        reg('sub-1', 'subagent'),
        reg('no-type'),
      ]),
    ).toEqual(['bt-1'])
  })

  it('③ unregister 按 id 删（他域 id 删除为 no-op）', () => {
    expect(
      pendingBashTaskIdsOf([
        reg('bt-1', 'bash'),
        reg('bt-2', 'bash'),
        unreg('wf-1'),
        unreg('bt-1'),
      ]),
    ).toEqual(['bt-2'])
  })

  it('④ 空/畸形条目容错（非对象、缺 id、id 非 string）', () => {
    expect(pendingBashTaskIdsOf([])).toEqual([])
    expect(pendingBashTaskIdsOf([null, undefined, 'x', 1, { customType: 'pending:register', data: {} }])).toEqual([])
    expect(
      pendingBashTaskIdsOf([
        { customType: 'pending:register', data: { id: 123, type: 'bash' } },
        { customType: 'pending:unregister', data: { id: null } },
        reg('bt-1', 'bash'),
      ]),
    ).toEqual(['bt-1'])
  })

  it('⑤ 与旧泵 Set 增量语义在 bash 域（register→unregister 序列）逐案例等价', () => {
    // 字面期望表：bash 域 id 唯一（bt-… 不复用），两套语义逐条一致
    const table: Array<{ entries: unknown[]; expect: string[] }> = [
      { entries: [], expect: [] },
      { entries: [reg('bt-1', 'bash')], expect: ['bt-1'] },
      { entries: [reg('bt-1', 'bash'), reg('bt-2', 'bash')], expect: ['bt-1', 'bt-2'] },
      { entries: [reg('bt-1', 'bash'), reg('bt-2', 'bash'), unreg('bt-1')], expect: ['bt-2'] },
      {
        entries: [reg('bt-1', 'bash'), reg('bt-2', 'bash'), unreg('bt-1'), unreg('bt-2')],
        expect: [],
      },
      {
        entries: [
          reg('bt-1', 'bash'),
          reg('bt-2', 'bash'),
          unreg('bt-1'),
          reg('bt-3', 'bash'),
          unreg('bt-2'),
        ],
        expect: ['bt-3'],
      },
    ]
    for (const row of table) {
      expect(pendingBashTaskIdsOf(row.entries)).toEqual(row.expect)
    }
  })
})

describe('extension-features: EXTENSION_FEATURES_FILE_NAME', () => {
  it('快照文件名固定为 extension-features.json（runtime 写侧与扩展读侧共用）', () => {
    expect(EXTENSION_FEATURES_FILE_NAME).toBe('extension-features.json')
  })
})

describe('extension-features: ExtensionFeaturesFileError', () => {
  it('fail-visible 错误：name 显式落 ExtensionFeaturesFileError', () => {
    const err = new ExtensionFeaturesFileError('snapshot unreadable')
    expect(err.name).toBe('ExtensionFeaturesFileError')
    expect(err.message).toBe('snapshot unreadable')
    expect(err instanceof Error).toBe(true)
  })
})

describe('extension-features: parseExtensionFeaturesFile', () => {
  it('合法快照：多包 × 多子开关逐条投影', () => {
    const snapshot = {
      '@zhushanwen/pi-goal': { plan: true, todo: false, scheduler: true },
      '@zhushanwen/pi-base-tools': { bashEnhance: false },
    }
    expect(parseExtensionFeaturesFile(snapshot)).toEqual(snapshot)
  })

  it('空对象是合法快照（零包声明）', () => {
    expect(parseExtensionFeaturesFile({})).toEqual({})
  })

  it('顶层非对象 → null（数组/原始值/null 都不算对象形状）', () => {
    expect(parseExtensionFeaturesFile([])).toBe(null)
    expect(parseExtensionFeaturesFile('snapshot')).toBe(null)
    expect(parseExtensionFeaturesFile(42)).toBe(null)
    expect(parseExtensionFeaturesFile(null)).toBe(null)
  })

  it('包条目非对象 → null', () => {
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': true })).toBe(null)
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': ['plan'] })).toBe(null)
    expect(parseExtensionFeaturesFile({ '@zhushanwen/pi-goal': null })).toBe(null)
  })

  it('子开关值非布尔 → null（不猜：字符串/数字/undefined 都拒绝）', () => {
    expect(parseExtensionFeaturesFile({ pkg: { plan: 'yes' } })).toBe(null)
    expect(parseExtensionFeaturesFile({ pkg: { plan: 1 } })).toBe(null)
    expect(parseExtensionFeaturesFile({ pkg: { plan: undefined } })).toBe(null)
  })

  it('空包名（键为空串）→ null', () => {
    expect(parseExtensionFeaturesFile({ '': { plan: true } })).toBe(null)
  })
})
