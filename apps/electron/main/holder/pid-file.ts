import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FerryExpected, HolderState } from './protocol.js'

const FILE_MODE = 0o600

export interface HolderPidFile { // oe-exempt:20261201:framework:holder 运行态文件契约，单实现为当前原子写者
  holderPid: number
  socketPath: string
  mode: 'normal' | 'ferry'
  appVersion: string
  piBinarySha256: string
  mainPid?: number
  /**
   * attach 的认证材料（expected / ackFifo）不在此文件：它们只在 holder 内存里，
   * 新 main 自算 pi 二进制 sha256 + 读 update-result 完成凭据来证明身份（G3-C8-1）。
   * 字段保留为旧版本文件读取兼容，写侧不再产出。
   */
  expected?: FerryExpected
  ackFifo?: string
  instances: Array<{ instanceId: number; sessionId: string; pid: number }>
  updatedAt: number
}

/** holder 是唯一写者；同目录固定 tmp 名 + rename，读方看不到半份 JSON。 */
export class PidFileWriter {
  private readonly tmpPath: string

  constructor(readonly path: string) {
    this.tmpPath = `${path}.${process.pid}.tmp`
  }

  write(value: Omit<HolderPidFile, 'updatedAt'>): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const fd = openSync(this.tmpPath, 'w', FILE_MODE)
    try {
      writeFileSync(fd, `${JSON.stringify({ ...value, updatedAt: Date.now() })}\n`, 'utf8')
    } finally {
      closeSync(fd)
    }
    renameSync(this.tmpPath, this.path)
  }

  remove(): void {
    try { rmSync(this.path, { force: true }) } catch (error) { process.stderr.write(`[holder] pid file cleanup failed: ${String(error)}\n`) }
  }
}

export function stateToMode(state: HolderState): 'normal' | 'ferry' {
  return state === 'ferry' ? 'ferry' : 'normal'
}
