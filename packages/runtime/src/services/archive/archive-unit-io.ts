/**
 * 归档单元文件搬移、簿记写入、校验解压与清理原语。
 *
 * 从 archive-service.ts 拆出以控制文件行数；所有直接 writeFileSync 写点仍留在
 * archive-service.ts（对齐 SINGLE_SINK_ROSTER 与 check_pi_direct_write 白名单）。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { basename, join } from 'node:path'
import { ensureDir } from '../../utils/fs-utils.js'
import type { ArchiveErrorCode, ArchiveLedger, ArchiveLedgerStaging } from '@taiji/shared'
import { extractSessionName } from '../../infra/pi/session-file-utils.js'
import { archiveEntryMachine } from './archive-entry-machine.js'
import {
  ASSET_DOMAINS,
  archiveAssetDomainDir,
  archiveLedgerPath,
  archivePlainMainPath,
  archiveRestoringPath,
  assetDomainSourceDir,
  existingSidecars,
  writeLedgerAtomic,
} from './archive-paths.js'

/** 归档域领域错误（code 词表 = shared ARCHIVE_ERROR_CODES；u-rpc-wiring 按 code 转 envelope）。 */
export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode
  constructor(code: ArchiveErrorCode, message: string) {
    super(message)
    this.name = 'ArchiveError'
    this.code = code
  }
}

/** 回滚事件名（D9 双回滚行：restoring → restore_rollback_to_staging | restore_rollback_to_archived）。 */
export function rollbackEventOf(
  state: 'staging' | 'archived',
): 'restore_rollback_to_staging' | 'restore_rollback_to_archived' {
  return state === 'staging' ? 'restore_rollback_to_staging' : 'restore_rollback_to_archived'
}

/**
 * cwd 符号链接归一（条目 27）：解析为内核真值路径；路径不存在时返回原串。
 */
export function realpathOrSelf(cwd: string): string {
  try {
    return realpathSync(cwd)
  } catch {
    return cwd
  }
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function toArchiveMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 搬移归档物到单元目录（顺序固定）：旁挂六类 → 主文件 → 附件三目录。
 */
export function moveAssetsToUnit(params: {
  sessionId: string
  sidecarBase: string
  mainPath: string | undefined
  unitDir: string
  originalFile: string
  dataDir: string | undefined
}): void {
  const { sessionId, sidecarBase, mainPath, unitDir, originalFile, dataDir } = params
  try {
    for (const sidecar of existingSidecars(sidecarBase)) {
      renameSync(sidecar, join(unitDir, basename(sidecar)))
    }
    if (mainPath !== undefined) {
      renameSync(mainPath, join(unitDir, originalFile))
    }
    for (const domain of ASSET_DOMAINS) {
      const source = assetDomainSourceDir(sessionId, domain, dataDir)
      if (!existsSync(source)) continue
      const dest = archiveAssetDomainDir(unitDir, sessionId, domain)
      ensureDir(dest)
      renameSync(source, dest)
    }
  } catch (e: unknown) {
    throw new ArchiveError('archive_io_error', `归档搬移失败 (sessionId=${sessionId}): ${toArchiveMessage(e)}`)
  }
}

/**
 * 写 staging 簿记骨架：读归档目录内明文提取名称 + 字节数 + 原子写入。
 */
export function writeStagingLedger(params: {
  sessionId: string
  unitDir: string
  originalFile: string
  cwd: string
}): ArchiveLedgerStaging {
  const { sessionId, unitDir, originalFile, cwd } = params
  const plainPath = archivePlainMainPath(unitDir, originalFile)
  const plainExists = existsSync(plainPath)
  const name = plainExists ? (extractSessionName(plainPath) ?? '') : sessionId
  const rawBytes = plainExists ? statSync(plainPath).size : 0
  const stagingLedger: ArchiveLedgerStaging = {
    sessionId,
    name,
    originalFile,
    cwd,
    archivedAt: new Date().toISOString(),
    rawBytes,
    status: 'staging',
    summary: null,
  }
  try {
    writeLedgerAtomic(archiveLedgerPath(unitDir, originalFile), stagingLedger)
  } catch (e: unknown) {
    throw new ArchiveError('archive_io_error', `归档簿记写入失败 (sessionId=${sessionId}): ${toArchiveMessage(e)}`)
  }
  return stagingLedger
}

/**
 * unarchive 步骤 4：archived 校验 sha256 并解压；staging 校验明文在场并读取。
 * 任一步失败先回滚簿记与状态机再抛 ArchiveError('archive_corrupted')。
 */
export function readVerifiedRestoreContent(params: {
  sessionId: string
  ledger: ArchiveLedger
  plainPath: string
  compressedPath: string
  rollback: () => void
}): Buffer {
  const { sessionId, ledger, plainPath, compressedPath, rollback } = params
  const failCorrupted = (message: string): never => {
    rollback()
    archiveEntryMachine.transition('restoring', rollbackEventOf(ledger.status))
    throw new ArchiveError('archive_corrupted', message)
  }
  if (ledger.status === 'archived') {
    let compressed: Buffer
    try {
      compressed = readFileSync(compressedPath)
    } catch (e: unknown) {
      return failCorrupted(`压缩体不可读 (sessionId=${sessionId}): ${toArchiveMessage(e)}`)
    }
    if (sha256Hex(compressed) !== ledger.sha256) {
      return failCorrupted(`归档数据校验失败（sha256 不匹配），原件保留 (sessionId=${sessionId})`)
    }
    return zstdDecompressSync(compressed)
  }
  try {
    return readFileSync(plainPath)
  } catch (e: unknown) {
    return failCorrupted(`staging 明文主文件缺失，归档单元损坏 (sessionId=${sessionId}): ${toArchiveMessage(e)}`)
  }
}

/**
 * 归档单元处置（unarchive 步骤 6 / purge 步骤 6 共用）：
 * 主文件先处置 → 旁挂与附件三目录删除 → 簿记最后删（幂等）。
 */
export async function disposeArchiveUnit(params: {
  unitDir: string
  ledger: ArchiveLedger
  trashMain: boolean
  mainCandidates: string[]
  trash: (path: string) => Promise<void>
}): Promise<void> {
  const { unitDir, ledger, trashMain, mainCandidates, trash } = params
  for (const mainPath of mainCandidates) {
    if (!existsSync(mainPath)) continue
    if (trashMain) {
      await trash(mainPath)
    } else {
      rmSync(mainPath, { force: true })
    }
  }
  const plainPath = archivePlainMainPath(unitDir, ledger.originalFile)
  for (const sidecar of existingSidecars(plainPath)) {
    try {
      unlinkSync(sidecar)
    } catch {
      void 0 // best-effort（重试幂等补删）
    }
  }
  for (const domain of ASSET_DOMAINS) {
    const dir = archiveAssetDomainDir(unitDir, ledger.sessionId, domain)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      void 0
    }
  }
  for (const ledgerFile of [
    archiveLedgerPath(unitDir, ledger.originalFile),
    archiveRestoringPath(unitDir, ledger.originalFile),
  ]) {
    try {
      unlinkSync(ledgerFile)
    } catch {
      void 0
    }
  }
}
