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
  private ferry: { appVersion: string; expected: { toAppVersion: string; piBinarySha256: string }; ackFifo: string } | undefined
  private finished = false
  private mainPid: number | undefined

  constructor(private readonly options: HolderControllerOptions) {
    this.mainPid = options.mainPid
  }

  get currentState(): HolderState { return this.state }

  snapshots(): InstanceSnapshot[] { return [...this.instances.values()].map(i => i.snapshot()) }

  initialize(): void { this.persist() }

  private persist(): void {
    if (this.options.persist) {
      this.options.persist()
      return
    }
    this.options.pidFile.write({ holderPid: this.options.holderPid, socketPath: this.options.socketPath,
      mode: stateToMode(this.state), appVersion: this.options.appVersion,
      piBinarySha256: this.options.piBinarySha256, mainPid: this.mainPid, expected: this.ferry?.expected,
      ackFifo: this.ferry?.ackFifo,
      instances: this.snapshots().map(i => ({ instanceId: i.instanceId, sessionId: i.sessionId, pid: i.pid, attached: i.attached })) })
  }

  enterFerry(frame: EnterFerry): void {
    if (this.state !== 'normal' || this.lifeline) this.invalidTransition('ENTER_FERRY')
    this.ferry = { appVersion: frame.appVersion, expected: frame.expected, ackFifo: frame.ackFifo }
    this.state = 'ferry'
    this.persist()
  }

  private invalidTransition(event: string): never {
    process.stderr.write(`[holder] invalid transition ${this.state} + ${event}\n`)
    this.beginShutdown(1)
    throw new Error(`invalid holder transition: ${this.state} + ${event}`)
  }

  handle(connection: RuntimeConnection, frame: ClientFrame): void {
    switch (frame.type) {
      case 'hello':
        connection.runtimeId = frame.runtimeId
        this.runtimeConnections.add(connection)
        connection.send({ type: 'hello-ok', holderPid: this.options.holderPid, state: this.state, instances: this.snapshots() })
        return
      case 'spawn': {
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
        this.persist()
        connection.send({ type: 'spawned', instanceId, sessionId: instance.sessionId, pid: instance.pid })
        return
      }
      case 'resume': {
        const instance = this.instances.get(frame.instanceId)
        if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
        if (instance.attachedTo) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
        this.runtimeConnections.add(connection)
        instance.resume(connection)
        this.persist()
        this.pump(instance)
        return
      }
      case 'ack': {
        const instance = this.instances.get(frame.instanceId)
        if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
        if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
        instance.acknowledge(frame.offset)
        return
      }
      case 'checkpoint': {
        const instance = this.instances.get(frame.instanceId)
        if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
        if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
        instance.checkpoint(frame.offset)
        this.persist()
        return
      }
      case 'stdin': {
        const instance = this.instances.get(frame.instanceId)
        if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
        if (instance.attachedTo !== connection) { this.error(connection, 'HOLDER_INSTANCE_BUSY', frame.instanceId); return }
        if (frame.end) instance.endStdin()
        else if (frame.data !== undefined) instance.writeStdin(frame.data)
        return
      }
      case 'kill': {
        const instance = this.instances.get(frame.instanceId)
        if (!instance) { this.error(connection, 'HOLDER_INSTANCE_NOT_FOUND', frame.instanceId); return }
        instance.kill()
        return
      }
      case 'attach': {
        const reason = this.attachRejection(frame)
        if (reason) {
          connection.send({ type: 'attach-rejected', reason })
          this.beginShutdown(1)
          return
        }
        this.state = 'normal'
        this.lifeline = connection
        this.mainPid = frame.mainPid
        this.persist()
        connection.send({ type: 'attach-ok', instances: this.snapshots() })
        return
      }
    }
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
    else this.persist()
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
    instance.attachedTo.send({ type: 'frames', instanceId: instance.instanceId, from: batch.from, to: batch.to, lines: batch.lines })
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
    this.maybeFinish()
  }

  private maybeFinish(): void {
    if (this.finished || this.state !== 'shutting-down' || this.instances.size > 0) return
    this.finished = true
    this.options.pidFile.remove()
    this.options.onShutdownComplete?.()
  }
}
