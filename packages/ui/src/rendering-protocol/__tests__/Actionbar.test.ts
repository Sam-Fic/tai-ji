/**
 * Actionbar.test.ts —— 在途相位与回执 settle / 命令缺失置灰单测。
 *
 * 独立成文件的原因（同 TextInput.test.ts 先例）：本节原属 primitives.test.ts 机械合并
 * 产物；该合并文件已登记 domain-map.json 挂载排除（shell 域，默认档不跑）。在途与失败
 * 复位路径需要默认档（含 pr-cr-fix 覆盖率门禁）执行覆盖，故拆回独立文件；归属不变
 * （shell 域 tests glob `packages/ui/src/rendering-protocol/__tests__/**` 覆盖）。
 *
 * 覆盖（壳层 execute 透传 RPC Promise 后的原语侧行为）：
 * - 非 confirm 项 Promise 在途 → 进 in-flight（转圈 + 禁用），在途连点只分派一次；
 * - Promise settle（resolve 与 reject 两分支）统一复位在途相位回 idle；
 * - reject（业务拒绝 / RPC 失败）不进命令缺失置灰：按钮保持可点，重试不被锁死；
 * - resolve false / 同步 false（命令缺失）→ 回 idle + RL2 置灰通道 + guard 拦再击；
 * - 同步 void 执行器（无 Promise 回执）→ 不新造在途；重推新 items 复位相位与置灰。
 */
import type { GuiComponentProps } from '@zhushanwen/extension-protocol'
import { ACTION_EXECUTOR_KEY, type ActionExecutor } from '../action-executor-key'
import Actionbar from '../primitives/Actionbar.vue'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

type Items = GuiComponentProps['action-bar']['items']

const confirmItem = (): Items => [
  {
    id: 'abort-1',
    label: '中止',
    kind: 'danger',
    commandId: 'taiji.workflowAbort',
    args: { runId: 'wf-1' },
    confirm: '确认中止？',
  },
]

const plainItem = (): Items => [{ id: 'run-1', label: '立即执行', commandId: 'sched.run' }]

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mountBar = (items: Items, execute: ActionExecutor['execute']) => {
  const executor: ActionExecutor = { execute: vi.fn(execute) }
  const wrapper = mount(Actionbar, {
    props: { items },
    global: { provide: { [ACTION_EXECUTOR_KEY as symbol]: executor } },
  })
  return { executor, wrapper }
}

describe('Actionbar 在途相位与回执 settle', () => {
  it('confirm RPC reject（业务失败 lock_held）→ 回 idle 且不置灰，立即可重试', async () => {
    const retryBox = deferred<boolean>()
    let calls = 0
    const { executor, wrapper } = mountBar(confirmItem(), () => {
      calls += 1
      return calls === 1 ? Promise.reject(new Error('lock_held')) : retryBox.promise
    })
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    await btn.trigger('click')
    await btn.trigger('click')
    await flushPromises()

    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    expect(btn.attributes('disabled')).toBeUndefined()

    // 失败未置灰：可重新走两段式再击，再次进入分派
    await btn.trigger('click')
    expect(btn.attributes('data-confirm-phase')).toBe('confirming')
    await btn.trigger('click')
    expect(btn.attributes('data-confirm-phase')).toBe('in-flight')
    expect(executor.execute).toHaveBeenCalledTimes(2)

    retryBox.resolve(true)
    await flushPromises()
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(btn.attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('异步 resolve false（命令缺失）→ 相位回 idle + 置灰（与同步 false 同通道）', async () => {
    const { executor, wrapper } = mountBar(confirmItem(), () => Promise.resolve(false))
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    await btn.trigger('click')
    await btn.trigger('click')
    await flushPromises()

    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    expect(btn.attributes('disabled')).toBeDefined()
    await btn.trigger('click')
    await flushPromises()
    expect(executor.execute).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('confirm resolve true → settle 后复位 idle（在途期间拦截重复点击）', async () => {
    const d = deferred<boolean>()
    const { executor, wrapper } = mountBar(confirmItem(), () => d.promise)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    await btn.trigger('click')
    await btn.trigger('click')

    expect(btn.attributes('data-confirm-phase')).toBe('in-flight')
    expect(btn.attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(true)
    await btn.trigger('click')
    expect(executor.execute).toHaveBeenCalledTimes(1)

    d.resolve(true)
    await flushPromises()
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('confirm 同步 void 执行器（无 Promise 回执）→ 停在 confirm 在途态直至重推复位', async () => {
    const { executor, wrapper } = mountBar(confirmItem(), () => undefined)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    await btn.trigger('click')
    await btn.trigger('click')

    expect(btn.attributes('data-confirm-phase')).toBe('in-flight')
    expect(executor.execute).toHaveBeenCalledTimes(1)

    await wrapper.setProps({ items: confirmItem() })
    expect(wrapper.find('[data-testid="gui-action-bar-item-abort-1"]').attributes('data-confirm-phase')).toBe('idle')
    wrapper.unmount()
  })

  it('非 confirm 项 Promise 在途连点只发一次；resolve true 复位 idle 且可再次派发', async () => {
    const d = deferred<boolean>()
    const { executor, wrapper } = mountBar(plainItem(), () => d.promise)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-run-1"]')

    await btn.trigger('click')
    expect(btn.attributes('data-confirm-phase')).toBe('in-flight')
    expect(btn.attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(true)
    await btn.trigger('click')
    await btn.trigger('click')
    expect(executor.execute).toHaveBeenCalledTimes(1)

    d.resolve(true)
    await flushPromises()
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)

    await btn.trigger('click')
    expect(executor.execute).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('非 confirm 项异步 reject → 只回 idle 不置灰（不进 commandMissing），可直接连点重试', async () => {
    const { executor, wrapper } = mountBar(plainItem(), () => Promise.reject(new Error('lock_held')))
    const btn = wrapper.find('[data-testid="gui-action-bar-item-run-1"]')

    await btn.trigger('click')
    await flushPromises()
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)

    await btn.trigger('click')
    await flushPromises()
    expect(executor.execute).toHaveBeenCalledTimes(2)
    expect(btn.attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('非 confirm 项异步 resolve false（命令缺失）→ 复位 idle 且置灰 + guard 拦再击；重推恢复可点', async () => {
    const { executor, wrapper } = mountBar(plainItem(), () => Promise.resolve(false))
    const btn = wrapper.find('[data-testid="gui-action-bar-item-run-1"]')

    await btn.trigger('click')
    await flushPromises()
    expect(btn.attributes('disabled')).toBeDefined()
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    await btn.trigger('click')
    await flushPromises()
    expect(executor.execute).toHaveBeenCalledTimes(1)

    await wrapper.setProps({ items: plainItem() })
    expect(wrapper.find('[data-testid="gui-action-bar-item-run-1"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })

  it('非 confirm 项同步 void 执行器 → 不进入在途态，正常可点', async () => {
    const { executor, wrapper } = mountBar(plainItem(), () => undefined)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-run-1"]')
    await btn.trigger('click')
    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(executor.execute).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('同步 false（命令缺失，RL2）→ 非 confirm 项立即置灰 + guard 拦再击', async () => {
    const { executor, wrapper } = mountBar(plainItem(), () => false)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-run-1"]')
    await btn.trigger('click')

    expect(btn.attributes('disabled')).toBeDefined()
    await btn.trigger('click')
    expect(executor.execute).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('同步 false + confirm 项 → 在途态复位 idle + 置灰', async () => {
    const { executor, wrapper } = mountBar(confirmItem(), () => false)
    const btn = wrapper.find('[data-testid="gui-action-bar-item-abort-1"]')
    await btn.trigger('click')
    await btn.trigger('click')

    expect(btn.attributes('data-confirm-phase')).toBe('idle')
    expect(wrapper.find('[data-testid="gui-action-bar-item-spinner"]').exists()).toBe(false)
    expect(btn.attributes('disabled')).toBeDefined()
    await btn.trigger('click')
    await flushPromises()
    expect(executor.execute).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})
