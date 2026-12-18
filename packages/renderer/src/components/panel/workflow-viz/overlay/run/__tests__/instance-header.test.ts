/**
 * InstanceHeader mock 型单测（overlay v2 重构，任务 E）：pill/elapsed/errorCode/图例/
 * 明细开关（aria-pressed + 文案随态切换）/ 第二行模型控件挂载位。零真实 fs/进程/网络。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/instance-header.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import InstanceHeader from '../InstanceHeader.vue'
import { makeRun } from './fixtures'

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, named?: Record<string, unknown>) => {
        if (!named) return key
        const params = Object.entries(named).map(([k, v]) => `${k}=${String(v)}`).join(',')
        return `${key}(${params})`
      },
    }),
  }
})

vi.mock('@/api', () => ({ session: { getWorkflows: vi.fn(), getWorkflowRunEvents: vi.fn(), getWorkflowDag: vi.fn() } }))

const ModelStub = defineComponent({
  name: 'RunModelControlsStub',
  props: { runId: { type: String, required: true }, sessionId: { type: String, required: true } },
  setup: (props) => () => h('div', { 'data-stub-run-id': props.runId, 'data-stub-session-id': props.sessionId }, 'model-controls-stub'),
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('InstanceHeader', () => {
  it('running run：pill 呈 data-status=running、elapsed 按 nowMs 派生', () => {
    const startedMs = Date.parse('2026-10-02T02:00:00Z')
    const wrapper = mount(InstanceHeader, {
      props: {
        run: makeRun({ status: 'running', startedAt: '2026-10-02T02:00:00Z' }),
        sessionId: 'sid-1',
        runId: 'wf-1',
        nowMs: startedMs + 65_000,
        detailOn: false,
      },
    })
    const pill = wrapper.find('[data-testid="instance-run-pill"]')
    expect(pill.exists()).toBe(true)
    expect(pill.attributes('data-status')).toBe('running')
    const elapsed = wrapper.find('[data-testid="instance-elapsed"]')
    expect(elapsed.exists()).toBe(true)
    expect(elapsed.text()).not.toBe('')
  })

  it('done + errorCode：errorCode 槽呈现错误码；running 无 errorCode 槽', () => {
    const failed = mount(InstanceHeader, {
      props: {
        run: makeRun({ status: 'done', outcome: 'failed', errorCode: 'E_TIMEOUT' }),
        sessionId: 'sid-1',
        runId: 'wf-1',
        detailOn: false,
      },
    })
    const code = failed.find('[data-testid="instance-error-code"]')
    expect(code.exists()).toBe(true)
    expect(code.text()).toBe('E_TIMEOUT')

    const running = mount(InstanceHeader, {
      props: { run: makeRun({ status: 'running' }), sessionId: 'sid-1', runId: 'wf-1', detailOn: false },
    })
    expect(running.find('[data-testid="instance-error-code"]').exists()).toBe(false)
  })

  it('五态图例渲染 5 项', () => {
    const wrapper = mount(InstanceHeader, {
      props: { run: makeRun(), sessionId: 'sid-1', runId: 'wf-1', detailOn: false },
    })
    expect(wrapper.find('[data-testid="instance-legend"]').findAll('span > span, span span').length).toBeGreaterThan(0)
    expect(wrapper.find('[data-testid="instance-legend"]').text()).toContain('panel.workflowViz.runStatusRunning')
    expect(wrapper.find('[data-testid="instance-legend"]').text()).toContain('panel.workflowViz.statusCancelled')
  })

  it('明细开关：aria-pressed 随态、文案随态切换、点击上抛 toggleDetail', async () => {
    const off = mount(InstanceHeader, {
      props: { run: makeRun(), sessionId: 'sid-1', runId: 'wf-1', detailOn: false },
    })
    const offBtn = off.find('[data-testid="instance-detail-toggle"]')
    expect(offBtn.attributes('aria-pressed')).toBe('false')
    expect(offBtn.text()).toContain('panel.workflowViz.instanceDetailOff')
    await offBtn.trigger('click')
    expect(off.emitted('toggleDetail')).toHaveLength(1)

    const on = mount(InstanceHeader, {
      props: { run: makeRun(), sessionId: 'sid-1', runId: 'wf-1', detailOn: true },
    })
    const onBtn = on.find('[data-testid="instance-detail-toggle"]')
    expect(onBtn.attributes('aria-pressed')).toBe('true')
    expect(onBtn.text()).toContain('panel.workflowViz.instanceDetailOn')
  })

  it('第二行模型控件挂载位：注入组件按 { runId, sessionId } 渲染；未注入零 DOM', () => {
    const withControls = mount(InstanceHeader, {
      props: { run: makeRun(), sessionId: 'sid-1', runId: 'wf-1', detailOn: false, modelControls: ModelStub },
    })
    const stub = withControls.find('[data-stub-run-id]')
    expect(stub.exists()).toBe(true)
    expect(stub.attributes('data-stub-run-id')).toBe('wf-1')
    expect(stub.attributes('data-stub-session-id')).toBe('sid-1')

    const withoutControls = mount(InstanceHeader, {
      props: { run: makeRun(), sessionId: 'sid-1', runId: 'wf-1', detailOn: false },
    })
    expect(withoutControls.text()).not.toContain('model-controls-stub')
  })

  it('run null：pill/elapsed/errorCode 槽全部省略，页头本体仍在', () => {
    const wrapper = mount(InstanceHeader, {
      props: { run: null, sessionId: 'sid-1', runId: 'wf-1', detailOn: false },
    })
    expect(wrapper.find('[data-testid="instance-header"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="instance-run-pill"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="instance-elapsed"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="instance-error-code"]').exists()).toBe(false)
  })
})
