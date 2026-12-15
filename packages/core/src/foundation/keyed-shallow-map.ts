/**
 * createKeyedShallowMap —— 单键隔离的浅响应式 Map（frontend-incremental E4 基建原语）。
 *
 * 解决的缺陷（W2/W3/C2 同族）：per-session 表用单个 `shallowRef<Map>` + 「整 Map 替换」
 * 写法时，任一 session 的写入都会替换 Map 引用，订阅**其他** session 分区的 computed /
 * watch 全部失效重算（S 个会话互相连坐，O(S) 无谓重算/次写入）。
 *
 * 响应式隔离语义（核心不变量，本文件存在的唯一理由）：
 * - **同 key 写隔离**：`set(keyB, v)` 只推进 keyB 自己的内层槽位，订阅 `get('keyA')`
 *   （keyA 已存在）的 computed/watch 重算次数严格为 0——同 key set 不触碰键集版本号；
 * - **新增/删除 key 不连坐已存在 key**：`get(key)` 命中槽位时只 track 该槽位（不 track
 *   键集版本号），故新增/更新/删除 keyB 对 keyA 的订阅者均为 0 次重算；
 * - **缺席 key 可唤醒**：`get(key)` 未命中时读键集版本号 `keysTrigger` 并返回 undefined，
 *   后续 `set(key, v)`（新增时 `keysTrigger.value++`）仍能正确唤醒「先读缺席 key」的
 *   computed——惰性分区范式（先按 id 读、建分区后再写）依赖此通路。
 *
 * 浅响应式边界（ADR-0039）：值 V 经 `shallowRef` 持有，不被深代理；V 内部 mutate 不触发
 * 响应式，更新必须 `set(key, 新值)` 整值替换。
 *
 * 实现形态：普通 `Map<string, ShallowRef<V | undefined>>` 存 per-key 槽位 + 独立
 * `keysTrigger = shallowRef(0)` 供 size/keys()/has()/缺席 get 追踪键集变化。delete/clear
 * 先把命中槽位置 undefined（通知该 key 订阅者回到 undefined）再摘槽位并推进键集版本号，
 * 不残留死 key 槽位。全部容器在工厂闭包内创建，零模块级可变状态（实例间零共享）。
 */
import { shallowRef } from 'vue'
import type { ShallowRef } from 'vue'

/** 单键隔离浅响应式 Map（接口只读暴露；写入仅经 set/delete/clear）。 */
export interface KeyedShallowMap<V> { // oe-exempt:20261213:framework:foundation container contract returned by createKeyedShallowMap
  /** 当前 key 数（键集响应式：增删 key 触发依赖本字段的 computed/watch）。 */
  readonly size: number
  /** 键集迭代器（键集响应式，语义同 size）。 */
  keys(): IterableIterator<string>
  /** key 存在性查询（键集响应式：只依赖键集 membership，同 key 值更新不触发）。 */
  has(key: string): boolean
  /**
   * 读 key 槽位值。命中时只 track 该 key 槽位（同 key set 触发、其他 key 读写不触发）；
   * 未命中时 track 键集版本号（后续首次 set 该 key 时唤醒）并返回 undefined。
   */
  get(key: string): V | undefined
  /**
   * 写 key：首次新增建槽位 + 推进键集版本号（唤醒缺席读者，不惊动已存在 key 的订阅者）；
   * 已存在时只推进该槽位（`Object.is` 相等 no-op，避免冗余触发）。
   */
  set(key: string, value: V): void
  /** 删 key：命中槽位先置 undefined（订阅者回到 undefined）再摘槽位并推进键集版本号。 */
  delete(key: string): boolean
  /** 清空：全部命中槽位先置 undefined 再摘除，键集版本号推进一次。 */
  clear(): void
}

export function createKeyedShallowMap<V>(): KeyedShallowMap<V> {
  // per-key 槽位表：同 key 写入只触碰自己的槽位，是「单键隔离」的承载体
  const slots = new Map<string, ShallowRef<V | undefined>>()
  // 键集版本号：size/keys()/has()/缺席 get 的依赖源（槽位表本身非响应式）
  const keysTrigger = shallowRef(0)

  return {
    get size(): number {
      void keysTrigger.value
      return slots.size
    },
    keys(): IterableIterator<string> {
      void keysTrigger.value
      return slots.keys()
    },
    has(key: string): boolean {
      void keysTrigger.value
      return slots.has(key)
    },
    get(key: string): V | undefined {
      const slot = slots.get(key)
      // 命中：只 track 该 key 槽位——其他 key 的增删改对本读者零触发
      if (slot) return slot.value
      // 缺席：track 键集版本号，让「先读缺席 key」的读者在该 key 首次 set 时被唤醒
      void keysTrigger.value
      return undefined
    },
    set(key: string, value: V): void {
      const existing = slots.get(key)
      if (!existing) {
        // 首次新增：槽位直接以终值建（shallowRef 构造本身零触发），键集版本号推进
        // 唤醒缺席读者/size/keys()/has()——已存在 key 的订阅者未 track 键集，不受影响
        slots.set(key, shallowRef(value))
        keysTrigger.value += 1
        return
      }
      // 同值 no-op：避免冗余触发（幂等写不产生下游重算）
      if (Object.is(existing.value, value)) return
      existing.value = value
    },
    delete(key: string): boolean {
      const slot = slots.get(key)
      if (!slot) return false
      // 先置 undefined 通知该 key 订阅者，再摘槽位（不残留死槽位——防内存泄漏）
      slot.value = undefined
      slots.delete(key)
      keysTrigger.value += 1
      return true
    },
    clear(): void {
      if (slots.size === 0) return
      for (const slot of slots.values()) slot.value = undefined
      slots.clear()
      keysTrigger.value += 1
    },
  }
}
