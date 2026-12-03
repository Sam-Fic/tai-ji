/**
 * scripts/provider-instances/lib/pi-files-hygiene-scan.mjs 的类型声明（供 packages/runtime 的单测 import）。
 *
 * 脚本本身是纯 ESM 工具、无构建步骤；这里只声明单测实际消费的导出，避免测试文件里挂
 * 类型豁免标记。脚本新增导出而单测需要消费时，同步补这里。
 */

export type PiFilesCheck = 'models' | 'auth'

export interface SourceFileInput {
  rel: string
  text: string
}

export interface PiFileWriteViolation {
  file: string
  sink: string
  line: number
  column: number
  unit: string
  evidence: string[]
  /** 经本文件函数调用到达写入入口时为该函数名；直接调用为 null */
  via: string | null
}

export interface PiFileWriteScanStats {
  fileCount: number
  unitCount: number
  instanceUnitCount: number
  sinkHits: Record<string, number>
  evidenceHits: Record<string, number>
}

export interface ParseProblem {
  file: string
  line: number
  message: string
}

export interface PiFileWriteScanResult {
  check: PiFilesCheck
  label: string
  sentinel: string
  violations: PiFileWriteViolation[]
  /** 语法错误且原文含本检查符号的文件（解析不完整，调用方按扫描器自身故障处理） */
  parseProblems: ParseProblem[]
  stats: PiFileWriteScanStats
}

export type PathRole = 'definition' | 'writer' | 'composition' | 'reader'

export interface PathRoleEntry {
  readonly role: PathRole
}

export type PathRoleRegistry = Readonly<Record<string, PathRoleEntry>>

export interface SingleWriterViolation {
  rule: string
  file: string
  detail: string
  line?: number
  column?: number
}

export interface SingleWriterScanResult {
  violations: SingleWriterViolation[]
  /** 语法错误的非模板文件（解析不完整，调用方按扫描器自身故障处理） */
  parseProblems: ParseProblem[]
  references: Array<{ rel: string; count: number }>
}

export interface CliIo {
  out(line: string): void
  err(line: string): void
}

export function isSourceFile(rel: string): boolean
export function isTestFile(rel: string): boolean
export function isProductionSource(rel: string): boolean
export function isTemplateFile(rel: string): boolean
export function listProductionSourceFiles(absRoot: string, repoRoot: string): string[]
export function readSourceSet(repoRoot: string, rels: string[]): SourceFileInput[]

export const PI_FILE_WRITE_ENTRIES: Readonly<Record<PiFilesCheck, {
  readonly label: string
  readonly sentinel: string
  readonly names: readonly string[]
  readonly receiverGated: readonly { readonly name: string; readonly receiver: string }[]
}>>

export function scanPiFileWrites(files: SourceFileInput[], check: PiFilesCheck): PiFileWriteScanResult
export function detectorDrift(result: PiFileWriteScanResult): string[]
export function piFileWriteCanaryProblems(check: PiFilesCheck): string[]

export const INSTANCES_PATH_SYMBOLS: {
  readonly functionNames: readonly string[]
  readonly constantNames: readonly string[]
  readonly fileName: string
}
export function isPathLiteral(text: string): boolean
export function countTextPathReferences(text: string): number
export const PATH_ROLE_REGISTRY: PathRoleRegistry
export const WRITER_CLASS_NAME: string
export const EXTENSION_FEED_PACKAGE_PREFIX: string
export function scanSingleWriter(files: SourceFileInput[], registry?: PathRoleRegistry): SingleWriterScanResult
export function singleWriterCanaryProblems(): string[]

export const REPO_ROOT: string
export const PI_FILES_SCAN_REL: string
export const SINGLE_WRITER_SCAN_ROOTS: readonly string[]
export function listSingleWriterScanFiles(): string[]

export function runPiFilesCleanCli(
  args: string[],
  deps?: { io?: CliIo; files?: SourceFileInput[] },
): number
export function runSingleWriterCli(
  args: string[],
  deps?: { io?: CliIo; files?: SourceFileInput[]; registry?: PathRoleRegistry },
): number
