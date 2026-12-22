import type { ProcessTreeOps } from '../supervisor/process-tree/index.js'
import { HolderInstance } from './instance.js'
import { stateToMode, type PidFileWriter } from './pid-file.js'
import type { ClientFrame, EnterFerry, FerryRejectionReason, FrameSink, HolderState, InstanceSnapshot, RuntimeConnection, ServerFrame } from './protocol.js'

export interface HolderControllerOptions { // oe-exempt:20261201:framework:holder 组合根契约，单实现为当前端口装配
  holderPid: number
  socketPath: string
  appVersion: string
  piBinarySha256: string
  mainPid?: number
  maxBufferedBytes: number
  tree: ProcessTreeOps
  pidFile: PidFileWriter
  persist?: () => void
  onShutdownComplete?: () => void
}

/** 所有转移由 stdin/socket/pi 的确定性事件驱动，不建时间推测或自动恢复。 */
export class HolderController {
  private state: HolderState = 'normal'
  private readonly instances = new Map<number, HolderInstance>()
  private readonly runtimeConnections = new Set<RuntimeConnection>()
  private nextInstanceId = 1
  private lifeline: RuntimeConnection | undefined
  private ferry: { appVersion: string; expected: { toAppVersion: string; piBinarySha256: string } } | undefined
  private finished = false
  private mainPid: number | undefined

  constructor(private readonly options: HolderControllerOptions) {
    this.mainPid = options.mainPid
  }

  get currentState(): HolderState { return this.state }

  snapshots(): InstanceSnapshot[] { return [...this.instances.values()].map(i => i.snapshot()) }

  initialize(): void { this.persist() }

  private persist(): void {
    // 收尾态不再落盘：pid 文件的生命周期在 maybeFinish 的 remove() 处结束，
    // 之后的任何 persist（例如 runtime 连接的 close 事件）都会把已删文件写回。
    if (this.state === 'shutting-down') return
    if (this.options.persist) {
      this.options.persist()
      return
    }
    const record = { holderPid: this.options.holderPid, socketPath: this.options.socketPath,
      mode: stateToMode(this.state), appVersion: this.options.appVersion,
      piBinarySha256: this.options.piBinarySha256, mainPid: this.mainPid,
      expected: this.ferry?.expected,
      instances: this.snapshots().map(i => ({ instanceId: i.instanceId, sessionId: i.sessionId, pid: i.pid, attached: i.attached })) }
    // expected 是 attach 的认证材料，不落盘（G3-C8-1）：写进同用户可读的 pid 文件等于
    // 把凭据摆在门口。新 main 的 attach 身份来自 update-result.json 的完成凭据 + 自算
    // pi 二进制 sha256（ack 标志路径同理由新 main 经 getHolderFerryAckFlagPath 自推导，
    // 不需要 holder 告知）。
    delete record.expected
    this.options.pidFile.write(record)
  }

  /**
   * 渡口入口（main 专属 stdin 控制行）。
   *
   * 幂等：同一份 expected 的重复注入是 no-op —— 该通道可能由 handler 重试、双击确认
   * 或持有 fd 3 的脚本重发（通道本身只保证不可从 socket 伪造，不保证只写一次）。
   * 重复注入若走 invalidTransition 会把渡口期的全部 pi SIGTERM 掉，那正是这条通道
   * 唯一要避免的后果（P1）。
   *
   * 不同 expected 的第二次注入 = 两个升级流程互相踩，回错误并保持现渡口，
   * 不 beginShutdown（不得为一个错误请求杀 pi）；调用方据错误码自行处置。
   */
  enterFerry(frame: EnterFerry): { ok: true; duplicate: boolean } | { ok: false; code: 'HOLDER_FERRY_CONFLICT' | 'HOLDER_FERRY_REJECTED' } {
    if (this.state === 'ferry' && this.ferry) {
      const same = this.ferry.expected.toAppVersion === frame.expected.toAppVersion
        && this.ferry.expected.piBinarySha256 === frame.expected.piBinarySha256
      if (same) return { ok: true, duplicate: true }
      process.stderr.write('[holder] enter-ferry conflict: a different upgrade is already waiting\n')
      return { ok: false, code: 'HOLDER_FERRY_CONFLICT' }
    }
    // 拒绝路径回 REJECTED 不杀 pi（dmg-r2-3）：非 normal 态 / 已有接管 lifeline 时这次
    // 渡口请求不成立——invalidTransition 的 beginShutdown(1) 会把渡口要保的全部 pi
    // 杀光，与通道目的相反。supervisor 侧 stdin 门禁与接管形态分诊接线后，本分支从
    // 不可达防御变成可达路径；与 enter-ferry 冲突同语义：拒绝即答，调用方自行处置。
    if (this.state !== 'normal' || this.lifeline) {
      process.stderr.write(`[holder] enter-ferry rejected: state=${this.state}${this.lifeline ? ' + lifeline attached' : ''}\n`)
      return { ok: false, code: 'HOLDER_FERRY_REJECTED' }
    }
    this.ferry = { appVersion: frame.appVersion, expected: frame.expected }
    this.state = 'ferry'
    this.persist()
    return { ok: true, duplicate: false }
  }

  private invalidTransition(event: string): never {
    process.stderr.write(`[holder] invalid transition ${this.state} + ${event}\n`)
    this.beginShutdown(1)
    throw new Error(`invalid holder transition: ${this.state} + ${event}`)
  }

  /** 单向帧：runtime 侧 fire-and-forget、不等回执（HolderChildProcess.kill/stdin/relabel/resume
   *  与收到 frames 后回的 ack/checkpoint）。目标实例已退出（pi 退出 → onPiExit 从实例表删除）
   *  时这类帧是 no-op——回 error 帧会让 runtime 的 HolderSocket 把它当连接级 fatal（该帧无
   *  waiter 可配对），进而关掉整个 runtime：删除一个 pi 已退出、收尾 ack/checkpoint 仍在路上的
   *  会话即可触发（docs/todo/holder-orphan-error-frame-runtime-suicide.md，2026-12-14 实测
   *  create→立即 delete 一次就复现）。请求-应答帧（spawn/attach）保持 error 应答。 */
  private static readonly ONE_WAY_FRAME_TYPES = new Set<ClientFrame['type']>(['kill', 'stdin', 'relabel', 'resume', 'ack', 'checkpoint'])

  handle(connection: RuntimeConnection, frame: ClientFrame): void {
    if ('instanceId' in frame && HolderController.ONE_WAY_FRAME_TYPES.has(frame.type) && !this.instances.has(frame.instanceId)) {
      console.warn(`[holder] drop ${frame.type} for instance ${frame.instanceId}: already reclaimed (pi exited)`)
      return
    }
    switch (frame.type) {
      case 'hello': return this.handleHello(connection, frame)
      case 'spawn': return this.handleSpawn(connection, frame)
      case 'relabel': return this.handleRelabel(connection, frame)
      case 'resume': return this.handleResume(connection, frame)
      case 'ack': return this.handleAck(connection, frame)
      case 'checkpoint': return this.handleCheckpoint(connection, frame)
      case 'stdin': return this.handleStdin(connection, frame)
      case 'kill': return this.handleKill(connection, frame)
      case 'attach': {
        const reason = this.attachRejection(frame)
        if (reason) {
          connection.send({ type: 'attach-rejected', reason })
          // 两种语义必须分开（B-H24 vs G3-C8-4）：
          // ① 渡口状态下身份不符 = 异常渡口：本次升级无法安全接管，杀光 pi 后自退，
          //    由 main 记 COMPAT_FERRY_REJECTED 并向用户显式上报（B-H24 保护行）。
          // ② 非渡口状态收到 attach = 陌生连接在试探（同用户任意进程都能连 socket）：
          //    只拒绝这一条连接，绝不杀光——否则一帧 attach 就能杀掉全部 pi。
          if (this.state === 'ferry') this.beginShutdown(1)
          return
        }
        this.state = 'normal'
        this.lifeline = connection
        this.mainPid = frame.mainPid
        // 接管完成即清渡口残留：expected 是「下一个同用户进程伪造 attach」的全部材料
        // （P5 的 edit-echo 反例：接管后 pid 文件只应含新值）。
        this.ferry = undefined
        this.persist()
        connection.send({ type: 'attach-ok', instances: this.snapshots() })
        return
      }
    }
  }

  private handleHello(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'hello' }>): void {
    connection.runtimeId = frame.runtimeId
    this.runtimeConnections.add(connection)
    // holderAppVersion = 活进程自报宿主版本（api.md 挂点表）：版本门（isHolderAdoptable）
    // 的事实源，旧 holder 无此字段 = 不可接管。
    connection.send({ type: 'hello-ok', holderPid: this.options.holderPid, state: this.state, instances: this.snapshots(),
      holderAppVersion: this.options.appVersion })
  }

  private handleSpawn(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'spawn' }>): void {
    if (this.state === 'shutting-down') { this.error(connection, 'HOLDER_SHUTTING_DOWN'); return }
    const instanceId = this.nextInstanceId++
    const instance = new HolderInstance({ instanceId, request: frame, maxBufferedBytes: this.options.maxBufferedBytes,
      tree: this.options.tree, ownPid: this.options.holderPid,
      onExit: exited => this.onPiExit(exited),
      onOutput: output => this.pump(output),
      onPause: paused => this.broadcastExceptLifeline({ type: 'paused', instanceId: paused.instanceId, bufferedBytes: paused.head - paused.checkpointOffset }),
      onResume: resumed => this.broadcastExceptLifeline({ type: 'resumed', instanceId: resumed.instanceId }),
      onStderr: (output, text) => {
        process.stderr.write(text)
        output.attachedTo?.send({ type: 'stderr', instanceId: output.instanceId, text, truncated: false })
      },
    })
    this.instances.set(instanceId, instance)
    // spawn 的发起方即为该实例的自然消费者：派生后立即附着，否则它的第一帧 stdin /
    // ack / checkpoint 会被判 HOLDER_INSTANCE_BUSY（协议层要求消费前先 attach，而运行时
    // 侧的 spawnViaHolder 不会补发 resume——见 packages/runtime/src/infra/pi/holder-process.ts）。
    this.runtimeConnections.add(connection)
    instance.resume(connection)
    this.persist()
    connection.send({ type: 'spawned', instanceId, sessionId: instance.sessionId, pid: instance.pid })
  }

  private handleRelabel(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'relabel' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    // sessionLogPath 在场 = runtime 已按 SSOT 推导出真实 id 树新落点：实例键与 tee 树同步改
    //（迁移失败由 relocateSessionLogTree best-effort 留痕，不阻断 relabel 主路径）。
    instance.relabel(frame.sessionId, frame.sessionLogPath)
    this.persist()
  }

  private handleResume(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'resume' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    if (instance.attachedTo) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
    this.runtimeConnections.add(connection)
    instance.resume(connection)
    this.persist()
    this.pump(instance)
  }

  private handleAck(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'ack' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
    instance.acknowledge(frame.offset)
  }

  private handleCheckpoint(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'checkpoint' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
    instance.checkpoint(frame.offset)
    this.persist()
  }

  private handleStdin(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'stdin' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
    if (frame.end) instance.endStdin()
    else if (frame.data !== undefined) instance.writeStdin(frame.data)
  }

  private handleKill(connection: RuntimeConnection, frame: Extract<ClientFrame, { type: 'kill' }>): void {
    const instance = this.instances.get(frame.instanceId)
    if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
    instance.kill()
  }

  private attachRejection(frame: Extract<ClientFrame, { type: 'attach' }>): FerryRejectionReason | undefined {
    if (this.state !== 'ferry' || !this.ferry) return 'holder-state'
    if (frame.appVersion !== this.ferry.expected.toAppVersion) return 'version-mismatch'
    if (frame.piBinarySha256 !== this.ferry.expected.piBinarySha256) return 'sha-mismatch'
    return undefined
  }

  stdinEof(): void {
    if (this.state === 'ferry' && !this.lifeline) {
      this.beginShutdown(0)
      return
    }
    else if (this.state === 'ferry' && this.lifeline) this.state = 'normal'
    else if (this.state === 'normal' && !this.lifeline) this.beginShutdown(0)
    else if (this.state === 'normal' && this.lifeline) { /* 接管后的 EOF 来自旧生命线 */ }
    else this.invalidTransition('STDIN_EOF')
    this.persist()
  }

  /**
   * 外部终止信号（SIGTERM / SIGINT）→ 走与 EOF 相同的收尾序。
   *
   * 为什么必须处理：holder 常被两处“整群”信号裹住——dev 装配器的进程组转发
   * （dev-instance.mjs 对 -childPid 发 SIGTERM）、系统 shutdown / logout。
   * 不注册处理函数时 Node 默认处置直接杀进程：`onShutdownComplete` 不跑，
   * pid 文件与 socket 残留，下一个 main 看到的是“自称活着的 holder”残骸
   * （启动处置要多走一轮身份门 + kill 链），而契约要求 holder 自退前自行删除这两样。
   * 收尾动作归 `beginShutdown`（实例逐个 shutdown → 全部退出后 remove pid file +
   * 关 server + 删 socket），与 EOF 同一出口，无第二套收尾链。
   */
  shutdownBySignal(): void {
    if (this.state === 'shutting-down') return
    this.beginShutdown(0)
  }

  connectionClosed(connection: RuntimeConnection): void {
    const wasLifeline = this.lifeline === connection
    this.runtimeConnections.delete(connection)
    const detached: number[] = []
    for (const instance of this.instances.values()) {
      if (instance.attachedTo === connection) {
        instance.detach()
        detached.push(instance.instanceId)
      }
    }
    for (const instanceId of detached) this.broadcastExceptLifeline({ type: 'detached', instanceId })
    if (wasLifeline) this.beginShutdown(0)
    // 收尾已开始（或已完成）：不得再 persist。
    // 收尾事件链 = shutdown → pi exit → maybeFinish（删 pid 文件 + 关 server + 退出）。
    // runtime 连接的 'close' 与它同拍到达（main 先 stop runtime，runtime 的 socket 随后关闭），
    // 此时 persist() 会把已经删掉的 pid 文件重新写回——磁盘上于是留下一份「自称 normal、
    // 带 instances」的残骸，下一个 main 的启动处置多走一轮身份门 + kill 链（契约要求
    // holder 自退前自行删除 pid 文件与 socket）。
    else if (this.state !== 'shutting-down') this.persist()
  }

  private error(connection: FrameSink, code: string, instanceId?: number): void {
    connection.send({ type: 'error', code, message: code, instanceId })
  }

  private broadcastExceptLifeline(frame: ServerFrame): void {
    for (const connection of this.runtimeConnections) {
      if (connection !== this.lifeline) connection.send(frame)
    }
  }

  private pump(instance: HolderInstance): void {
    if (!instance.attachedTo) return
    const batch = instance.buffer.nextBatch()
    if (!batch) return
    instance.attachedTo.send({ type: 'frames', instanceId: instance.instanceId, from: batch.from, to: batch.to, lines: batch.lines, partial: batch.partial === true })
  }

  private onPiExit(instance: HolderInstance): void {
    const frame: ServerFrame = { type: 'exit', instanceId: instance.instanceId, code: instance.child.exitCode,
      signal: instance.child.signalCode, stderrTail: instance.stderrTail.toString() }
    instance.attachedTo?.send(frame)
    this.instances.delete(instance.instanceId)
    this.persist()
    this.maybeFinish()
  }

  private beginShutdown(exitCode: number): void {
    if (this.state === 'shutting-down') return
    this.state = 'shutting-down'
    process.exitCode = exitCode
    for (const instance of this.instances.values()) instance.shutdown()
    this.persist()
    // 收尾第一步就把运行态文件拿掉（不等到 pi 全部退完）。
    //
    // 原因：收尾链路是「holder SIGTERM pi → pi 的 handler 清 tracked 子进程 → pi exit
    // → maybeFinish」，而外部对整群发信号时（dev 装配器把 SIGTERM 转给 detached 进程组、
    // 系统 shutdown 的 SIGTERM→SIGKILL）留给 holder 的窗口只有百毫秒级：实测 200ms 已
    // 被 SIGKILL（/tmp 探针复现），此时如果还在等 pi，pid 文件与 socket 就会残留，
    // 下一个 main 看到“自称活着”的残骸。
    // 契约是「holder 自退前自行删除」（api.md 运行态文件节）：自退的第一个动作删除即可
    // 满足——文件本来只是新 main 的连接提示，不是真值源。
    this.options.pidFile.remove()
    this.maybeFinish()
  }

  private maybeFinish(): void {
    if (this.finished || this.state !== 'shutting-down' || this.instances.size > 0) return
    this.finished = true
    this.options.onShutdownComplete?.()
  }
}
