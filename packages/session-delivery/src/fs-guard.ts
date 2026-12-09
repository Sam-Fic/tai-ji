/**
 * 非常规文件读防线单源（[C05-3]/[DR-2]/[DR-9]）：lstat 前置检查 + 文件形态可读名词。
 *
 * 语义（ADR-0190）：readFileSync 打开 FIFO/socket 会永久挂起且无墙钟可依——一切对
 * 磁盘投递记录 / sidecar 的打开前，先经本门判别「是否常规文件」。非常规文件不打开
 * （fail-visible 非阻塞降级，上报含形态与恢复动作），防线的完整性 = 所有读点共用
 * 单一实现（DR-2 的漏口即无单源的结果：第四读点自建时无人提醒补门）。
 *
 * 消费方：runtime（投递记录装配方 + sidecar 读点）与扩展宿主（subagent_manage close
 * 计数读点）经本包 import；subagent-core 受 D9 依赖闭包红线禁 import 本包
 *（scripts/check-subagent-core-closure.mjs BANNED_EXACT），其 sidecar 写点门为登记
 * 豁免的独立镜像（见 agent-binding-sidecar.ts 注释）。
 *
 * 本文件是内核包唯一的 node:fs 触点：lstatSync 只读文件元数据（不读内容、不写），
 * 读写本体仍走 disk-store 的 fs 注入纪律不变。
 */
import { lstatSync } from 'node:fs'

/**
 * 常规文件判别（打开前防线）：lstat 失败（不存在 / 权限）返回 false——不存在由调用方
 * 经 existsSync 分流为「合法空态」，本门只裁决「存在但非常规」的挂起面。
 */
export function isRegularFileSync(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/** 非常规文件形态的可读名词（上报含形态与恢复动作；全消费方同一词表）。 */
export function specialFileKindOf(path: string): string {
  try {
    const st = lstatSync(path)
    if (st.isFIFO()) return 'FIFO'
    if (st.isSocket()) return 'socket'
    if (st.isBlockDevice()) return 'block device'
    if (st.isCharacterDevice()) return 'character device'
    if (st.isDirectory()) return 'directory'
    return 'non-regular file'
  } catch {
    return 'non-regular file'
  }
}
