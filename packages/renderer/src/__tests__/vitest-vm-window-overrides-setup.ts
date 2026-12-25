/**
 * vm 池（vitest.config.ts `pool: 'vmThreads'`）下 happy-dom Window 只读访问器的赋值垫片。
 *
 * 为什么需要：vm 池每个测试文件在新的 VM 上下文求值，vitest 内置 happy-dom 环境走
 * `setupVM` → `getVmContext: () => win`，把 happy-dom **plain Window 实例直接当全局对象**
 * （forks / threads 池则是 GlobalWindow + populateGlobal：每个键装 getter/setter 对，赋值进
 * overrideObject，`globalThis.CSS = {...}` 生效）。happy-dom 20.10.6 的 Window 上
 * `top / history / navigator / screen / sessionStorage / localStorage / opener / scrollX /
 * pageXOffset / scrollY / pageYOffset / CSS` 这 12 个属性是**只有 getter 的访问器**，且同时存在于
 * 两层：实例自有层（构造时 [PropertySymbol.bindMethods] 把原型访问器绑定 this 后复制到实例）与
 * BrowserWindow.prototype 层（原型 getter 读 this[PropertySymbol.*]）。访问器无 setter，测试对
 * `globalThis.X` / `window.X` 的赋值不生效（forks 下同一行代码生效），踩中的用例在 vm 池下才红。
 *
 * 垫片语义：把访问器改成「getter 转发原访问器 + setter 把值物化为自有数据属性」——即 Node 全局
 * 对象的语义：赋值建自有属性、`delete globalThis.X` 整体移除、原访问器重新暴露原值（happy-dom
 * 内部读 `this.top` / `this.navigator` 不受影响）。两层都要补：只补自有层时，测试 afterEach 的
 * `delete globalThis.X` 删掉自有层后原型层访问器回潮，下一个用例的赋值再次不生效。
 *
 * 非 vm 池本文件自判 no-op：vitest 只在 vm 池 worker 内置 `process.env.VITEST_VM_POOL = '1'`
 * （runVmTests，早于 setupFiles 执行）；forks / threads 池下 populateGlobal 已提供 setter，且
 * BrowserWindow.prototype 在 threads 池内跨文件共享，不应被改写。
 *
 * 测试写法规则（全局覆写优先 `vi.stubGlobal` + `vi.unstubAllGlobals`，不依赖本垫片之外的赋值形态）
 * 见实操手册 docs/testing/test-duration-optimization.md「vm 池 realm 规则」。
 */

const isVmPool = process.env.VITEST_VM_POOL === '1'

/** getter-only 访问器 → 可覆盖形态（语义见文件头）；返回改写的访问器数，仅作自检日志用。 */
function makeOverridable(holder: object): number {
  let patched = 0
  for (const key of Object.getOwnPropertyNames(holder)) {
    const desc = Object.getOwnPropertyDescriptor(holder, key)
    if (!desc?.get || desc.set || desc.configurable === false) continue
    const originalGet = desc.get
    Object.defineProperty(holder, key, {
      configurable: true,
      enumerable: desc.enumerable,
      get(this: object) {
        return originalGet.call(this)
      },
      set(this: object, value: unknown) {
        // 物化为自有数据属性（替换本层访问器）：随后的 delete globalThis.key 可整体移除
        Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true })
      },
    })
    patched += 1
  }
  return patched
}

if (isVmPool) {
  makeOverridable(globalThis)
  // VM 内 globalThis 是 context 代理，原型链不可靠：经 document.defaultView 取 Window 实例的真实原型链
  const windowInstance = (globalThis as { document?: { defaultView?: object } }).document?.defaultView
  let proto = windowInstance ? Object.getPrototypeOf(windowInstance) : null
  while (proto && proto !== Object.prototype) {
    makeOverridable(proto)
    proto = Object.getPrototypeOf(proto)
  }
}

export {}
