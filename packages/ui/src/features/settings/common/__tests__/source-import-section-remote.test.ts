// MS7（F31）provider 迁移导入源主机标注单测：远程标主机名 / 本地标本机 + 扫描机制不变。
//
// 驱动形态：mount SourceImportSection（scanHostname prop 两态；settings transport 桩注入
// detectSources spy）。断言面：
// 1. scanHostname 非空 → import-scan-target 文案 =「将扫描主机 <hostname> 上的配置」
//    （renderer 键 remoteMode.importScanHost，ui 测试的 vue-i18n setup t 返回 key + 命名
//    参数替换 → 断言 key + hostname 注入）。
// 2. 缺省/空串 → 「将扫描本机配置」（key remoteMode.importScanLocal）。
// 3. 两种形态 detectSources 均照常调用（扫描机制不变，只差标注）。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { provideSettingsTransport } from '@taiji/core/domain/settings'
import { makeSettingsTransportStub } from '@taiji/core/testing'
import SourceImportSection from '../SourceImportSection.vue'

// ui vitest.setup 的 t mock 不渲染 {hostname} 占位（key 无占位时替换为 no-op）。本文件
// override：key + 命名参数以「{k=v}」后缀呈现——断言 hostname 确实作为命名参数流入 t。
vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, ...rest: unknown[]) => {
      let result = key
      const opts = rest.find((r) => r && typeof r === 'object') as Record<string, unknown> | undefined
      if (opts) {
        for (const [k, v] of Object.entries(opts)) result += ` {${k}=${String(v)}}`
      }
      return result
    },
  }),
}))

const detectSourcesSpy = vi.hoisted(() => ({ fn: vi.fn() }))

beforeEach(() => {
  detectSourcesSpy.fn.mockReset()
  detectSourcesSpy.fn.mockResolvedValue([])
  provideSettingsTransport(makeSettingsTransportStub({ detectSources: detectSourcesSpy.fn }))
})

async function mountSection(scanHostname?: string) {
  const w = mount(SourceImportSection, {
    props: {
      kind: 'skill' as const,
      existingDirs: [],
      ...(scanHostname !== undefined ? { scanHostname } : {}),
    },
  })
  await flushPromises()
  return w
}

function targetText(w: ReturnType<typeof mount>): string {
  const el = w.find('[data-testid="import-scan-target"]')
  expect(el.exists()).toBe(true)
  return el.text()
}

describe('MS7（F31）：迁移导入扫描目标主机标注', () => {
  it('远程（scanHostname 注入）：文案标注扫描目标主机名', async () => {
    const w = await mountSection('build-host-1')
    expect(targetText(w)).toContain('remoteMode.importScanHost')
    // hostname 以命名参数流入 t（{hostname=build-host-1} 后缀即绑定证据）
    expect(targetText(w)).toContain('{hostname=build-host-1}')
    expect(targetText(w)).not.toContain('remoteMode.importScanLocal')
    expect(detectSourcesSpy.fn).toHaveBeenCalledTimes(1)
  })

  it('本地（缺省）：文案标注扫描本机配置', async () => {
    const w = await mountSection()
    expect(targetText(w)).toContain('remoteMode.importScanLocal')
    expect(targetText(w)).not.toContain('remoteMode.importScanHost')
    expect(detectSourcesSpy.fn).toHaveBeenCalledTimes(1)
  })

  it('空串 hostname 同缺省（宿主侧远程但 hostInfo 未达时不标主机名）', async () => {
    const w = await mountSection('')
    expect(targetText(w)).toContain('remoteMode.importScanLocal')
  })
})
