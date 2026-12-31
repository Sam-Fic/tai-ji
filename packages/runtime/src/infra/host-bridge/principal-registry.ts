/**
 * Host Bridge 主体与票据登记处（runtime 侧唯一权威）。
 *
 * 规则（设计 §6）：
 * - 每个 runtimeEpoch + processInstanceId 独立随机 32 字节票据；
 * - 票据只保存在 runtime 与对应 pi 进程内存（bootstrap 经 stdin 内部命令下发）；
 * - 主 pi 身份按 client 动态求值（rekey 后更新 clientToId，连接/票据不变）；
 * - 孙 pi 身份 = 父进程担保的委托绑定（独立受限主体，不共享主 pi 票据）；
 * - runtime 重启后旧票据全部失效（新 runtimeEpoch）。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { BridgePrincipal } from '@zhushanwen/extension-protocol/host-bridge'

export type MainBinding = {
  kind: 'main'
  processInstanceId: string
  runtimeEpoch: string
  ticket: string
  /** 请求受理时求值的当前会话 id（rekey / switch_session 后自动反映） */
  resolveSessionId: () => string | undefined
}

export type SubagentBinding = {
  kind: 'subagent'
  processInstanceId: string
  runtimeEpoch: string
  ticket: string
  rootProcessInstanceId: string
  parentProcessInstanceId: string
  rootSessionId: string
  subagentId: string
  runId: string
  depth: number
  childPid?: number
  /** 孙 Session.id（callerSessionId 来源；缺省回退 subagentId） */
  callerSessionId: string
}

export type Binding = MainBinding | SubagentBinding

/** 票据熵字节数（randomBytes）：hex 展开 64 字符，防碰撞与伪造。 */
const TICKET_RANDOM_BYTES = 32

export type ChildBootstrapRequest = {
  parentProcessInstanceId: string
  rootSessionId?: string
  subagentId: string
  runId: string
  callerSessionId?: string
  childPid?: number
}

export type ChildBootstrapGrant = {
  address: string
  runtimeEpoch: string
  processInstanceId: string
  ticket: string
  rootSessionId: string
  subagentId: string
  runId: string
  depth: number
}

export class PrincipalRegistry {
  readonly runtimeEpoch: string
  private readonly bindings = new Map<string, Binding>()

  constructor(
    private readonly address: string,
    runtimeEpoch?: string,
  ) {
    this.runtimeEpoch = runtimeEpoch ?? randomUUID()
  }

  /** 主 pi 绑定登记（createSession / resume 后调用）；返回签发的票据。 */
  registerMain(processInstanceId: string, resolveSessionId: () => string | undefined): MainBinding {
    const binding: MainBinding = {
      kind: 'main',
      processInstanceId,
      runtimeEpoch: this.runtimeEpoch,
      ticket: randomBytes(TICKET_RANDOM_BYTES).toString('hex'),
      resolveSessionId,
    }
    this.bindings.set(processInstanceId, binding)
    return binding
  }

  /**
   * 为父进程的下一代签发票据（host.issue_child_bootstrap）。
   * 父进程必须是已认证主体；root 归属从父主体继承，不允许为其他 root 的后代签发。
   */
  issueChild(request: ChildBootstrapRequest): ChildBootstrapGrant {
    const parent = this.bindings.get(request.parentProcessInstanceId)
    if (parent === undefined) {
      throw Object.assign(new Error('parent principal not found'), { code: 'not_authorized' })
    }
    const rootProcessInstanceId = parent.kind === 'main' ? parent.processInstanceId : parent.rootProcessInstanceId
    // MF-6：rootSessionId 由服务端权威派生——main 父主体从 resolveSessionId() 取（payload
    // 值仅允许相等或省略，不等即拒绝），subagent 父主体恒继承自身 rootSessionId。
    // 原实现 main 分支「payload 优先」允许伪造跨 root 归属（越权访问他人 artifact/canvas）。
    let rootSessionId: string
    if (parent.kind === 'main') {
      const authoritative = parent.resolveSessionId() ?? ''
      if (request.rootSessionId !== undefined && request.rootSessionId !== authoritative) {
        throw Object.assign(new Error('root session id mismatch: payload may not override the principal-derived root'), { code: 'not_authorized' })
      }
      rootSessionId = authoritative
    } else {
      if (request.rootSessionId !== undefined && request.rootSessionId !== parent.rootSessionId) {
        throw Object.assign(new Error('cannot issue child bootstrap for a different root session'), { code: 'not_authorized' })
      }
      rootSessionId = parent.rootSessionId
    }
    if (rootSessionId === '') {
      throw Object.assign(new Error('root session id unavailable for child bootstrap'), { code: 'not_authorized' })
    }
    const depth = parent.kind === 'main' ? 1 : parent.depth + 1
    const processInstanceId = `child-${randomUUID()}`
    const binding: SubagentBinding = {
      kind: 'subagent',
      processInstanceId,
      runtimeEpoch: this.runtimeEpoch,
      ticket: randomBytes(TICKET_RANDOM_BYTES).toString('hex'),
      rootProcessInstanceId,
      parentProcessInstanceId: parent.processInstanceId,
      rootSessionId,
      subagentId: request.subagentId,
      runId: request.runId,
      depth,
      callerSessionId: request.callerSessionId ?? request.subagentId,
      ...(request.childPid !== undefined ? { childPid: request.childPid } : {}),
    }
    this.bindings.set(processInstanceId, binding)
    return {
      address: this.address,
      runtimeEpoch: binding.runtimeEpoch,
      processInstanceId,
      ticket: binding.ticket,
      rootSessionId,
      subagentId: binding.subagentId,
      runId: binding.runId,
      depth: binding.depth,
    }
  }

  /** hello 认证：processInstanceId + ticket + runtimeEpoch 三元组必须与登记一致。 */
  authenticate(processInstanceId: string, ticket: string, runtimeEpoch: string): Binding | undefined {
    if (runtimeEpoch !== this.runtimeEpoch) return undefined
    const binding = this.bindings.get(processInstanceId)
    if (binding === undefined) return undefined
    if (binding.ticket !== ticket) return undefined
    return binding
  }

  get(processInstanceId: string): Binding | undefined {
    return this.bindings.get(processInstanceId)
  }

  /**
   * subagent.raw_stdout 子桥目标归属判定（嵌套子代理生产者拓扑）：
   * - 允许：目标为调用者自身 subagentId、调用者桥子树内后代的 subagentId，或尚未有任何
   *   在册桥绑定的新子代理（新子 task pi 桥 bootstrap 未完成前先开 raw 流，不可误杀；
   *   record id 为不可猜测 UUID，且子桥断连后尾批仍在父桥通道上继续到达）。
   * - 拒绝：目标 subagentId 在册于同 root 会话下另一分支的桥主体（伪造兄弟 subagentId）。
   */
  isRawStdoutTargetAllowed(
    caller: { processInstanceId: string; rootSessionId: string; subagentId: string },
    targetSubagentId: string,
  ): boolean {
    if (targetSubagentId === caller.subagentId) return true
    let foundElsewhere = false
    for (const candidate of this.bindings.values()) {
      if (
        candidate.kind !== 'subagent' ||
        candidate.rootSessionId !== caller.rootSessionId ||
        candidate.subagentId !== targetSubagentId
      ) continue
      let cur: Binding | undefined = candidate
      while (cur !== undefined && cur.kind === 'subagent') {
        if (cur.parentProcessInstanceId === caller.processInstanceId) return true
        cur = this.bindings.get(cur.parentProcessInstanceId)
      }
      foundElsewhere = true
    }
    return !foundElsewhere
  }

  /** 主体 → 认证 principal（不含 session 解析；上下文推导在 server 侧按请求受理时求值）。 */
  principalOf(binding: Binding): BridgePrincipal {
    if (binding.kind === 'main') {
      return { kind: 'main', processInstanceId: binding.processInstanceId, runtimeEpoch: binding.runtimeEpoch }
    }
    return {
      kind: 'subagent',
      processInstanceId: binding.processInstanceId,
      runtimeEpoch: binding.runtimeEpoch,
      rootProcessInstanceId: binding.rootProcessInstanceId,
      parentProcessInstanceId: binding.parentProcessInstanceId,
      rootSessionId: binding.rootSessionId,
      subagentId: binding.subagentId,
      runId: binding.runId,
      depth: binding.depth,
      ...(binding.childPid !== undefined ? { childPid: binding.childPid } : {}),
    }
  }

  /** 撤销单个主体（进程退出）。返回被撤销的 processInstanceId 集合（含其后代树）。 */
  revoke(processInstanceId: string): string[] {
    const doomed = new Set<string>([processInstanceId])
    let grew = true
    while (grew) {
      grew = false
      for (const [id, binding] of this.bindings) {
        if (doomed.has(id)) continue
        if (binding.kind === 'subagent' && doomed.has(binding.parentProcessInstanceId)) {
          doomed.add(id)
          grew = true
        }
      }
    }
    for (const id of doomed) this.bindings.delete(id)
    return [...doomed]
  }

  /** 根会话销毁：撤销该 root 下全部主/孙主体。 */
  revokeByRootSession(rootSessionId: string): string[] {
    const doomed: string[] = []
    for (const [id, binding] of this.bindings) {
      if (binding.kind === 'subagent' && binding.rootSessionId === rootSessionId) doomed.push(id)
    }
    return doomed.flatMap((id) => this.revoke(id))
  }

  get size(): number {
    return this.bindings.size
  }
}
