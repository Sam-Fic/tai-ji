/**
 * 非常规文件读防线单源（[C05-3]/[DR-2]/[DR-9]/[DR2-6]）：lstat 前置检查 + 文件形态可读名词。
 *
 * 语义（ADR-0190）：readFileSync 打开 FIFO/socket 会永久挂起且无墙钟可依——一切对
 * 磁盘投递记录 / sidecar 的打开前，先经本门判别「是否常规文件」。非常规文件不打开
 * （fail-visible 非阻塞降级，上报含形态与恢复动作），防线的完整性 = 所有读点共用
 * 单一实现（DR-2 的漏口即无单源的结果：第四读点自建时无人提醒补门）。
 *
 * 落点（[DR2-6]）：本防线原在 @zhushanwen/session-delivery（投递内核包），把
 * node:fs 引入内核包与「内核包零 pi 依赖零 fs 知识」登记纪律矛盾（docs/domain-model.md
 * 消息投递域机制纪律行 + 包内 disk-store/types 的零 fs 声明）；消费方 = runtime 与
 * 扩展宿主双方，跨层契约单源收在本包（双方既有依赖，且本包已有 node 内建触点的
 * 子出口先例）。内核包迁出后回到零 node:fs，上述登记恢复为真。
 *
 * 经 `./fs-guard` 独立子出口暴露、不进 index 桶出口——node 内建依赖纪律与
 * background-task / scheduler-store 同款（浏览器消费方结构性不触达 node 内建）。
 * 消费方：runtime（投递记录装配方 + sidecar 读点）与扩展宿主（subagent_manage close
 * 计数读点）经本子出口 import；subagent-core 受 D9 依赖闭包红线禁 import 投递内核
 *（scripts/check-subagent-core-closure.mjs BANNED_EXACT），其 sidecar 写点门为登记
 * 豁免的独立镜像（见 agent-binding-sidecar.ts 注释）。
 */
import { lstatSync, statSync, type Stats } from 'node:fs'

/**
 * 常规文件判别（打开前防线）：lstat 失败（不存在 / 权限）返回 false——不存在由调用方
 * 经 existsSync 分流为「合法空态」，本门只裁决「存在但非常规」的挂起面。布尔视图与
 * 门本体同源派生（symlink 跟随等门语义变更自动同步，无双轨）。
 */
export function isRegularFileSync(path: string): boolean {
  return regularFileGate(path).kind === 'regular'
}

/** 三态读前门结果：missing = 不存在；special = 存在但非常规（不打开）；error = stat 失败。 */
export type RegularFileGateRead =
  | { kind: 'regular' }
  | { kind: 'missing' }
  | { kind: 'special'; /** 非常规形态可读名词（上报含形态；全消费方同一词表） */ noun: string }
  | { kind: 'error'; /** stat 失败原因（权限等——存在性未知不得静默当 missing） */ reason: string }

/**
 * 三态读前门（lstat 前置，消灭 existsSync→readFileSync 二段窗口的挂起面；末级
 * symlink 跟随裁决）：missing = 不存在（调用方分流为合法空态）；special = 存在但
 * 非常规文件（FIFO/socket/设备/目录——一律不打开，readFileSync 打开 FIFO 会永久
 * 挂起且无墙钟可依，ADR-0190）；error = stat 本身失败（权限等，原因可见）。
 *
 * 末级 symlink 跟随（R1-N5）：lstat 见 symlink 不即拒——dotfiles 管理形态（如
 * config/model-tiers.json → 仓库实文件）修复前经 existsSync+readFileSync 跟随可读，
 * lstat 前置门不得收紧该形态。statSync 跟随目标裁决：目标常规文件放行；目标
 * FIFO/socket/设备仍 special 拒开（挂起面在目标本体，跟随不改变判据）；stat 失败
 * （悬空链接/权限）归 error（存在性未知不得静默当 missing/special）。
 *
 * 需要区分「不存在 / 形态异常 / stat 失败」三态的读点（档位表读侧等）用本门；只需
 * 布尔裁决的既有消费方用 isRegularFileSync（本门的单布尔视图）。
 */
export function regularFileGate(path: string): RegularFileGateRead {
  let st: Stats
  try {
    st = lstatSync(path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', reason: err instanceof Error ? err.message : String(err) }
  }
  if (st.isFile()) return { kind: 'regular' }
  if (st.isSymbolicLink()) {
    let followed: Stats
    try {
      followed = statSync(path)
    } catch (err) {
      return { kind: 'error', reason: err instanceof Error ? err.message : String(err) }
    }
    if (followed.isFile()) return { kind: 'regular' }
    return { kind: 'special', noun: specialFileKindFromStat(followed) }
  }
  return { kind: 'special', noun: specialFileKindFromStat(st) }
}

/** 非常规文件形态的可读名词（上报含形态与恢复动作；全消费方同一词表）。 */
export function specialFileKindOf(path: string): string {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) {
      // 与 regularFileGate 同语义（末级 symlink 跟随）：名词报告目标本体形态，与门
      // 分类一致（symlink→FIFO 报 FIFO 而非笼统 non-regular file）；跟随失败（悬空）
      // 仍归笼统名词。
      try {
        return specialFileKindFromStat(statSync(path))
      } catch {
        return 'non-regular file'
      }
    }
    return specialFileKindFromStat(st)
  } catch {
    return 'non-regular file'
  }
}

/** 名词映射本体（specialFileKindOf 与 regularFileGate 共用——词表单一来源）。 */
function specialFileKindFromStat(st: Stats): string {
  if (st.isFIFO()) return 'FIFO'
  if (st.isSocket()) return 'socket'
  if (st.isBlockDevice()) return 'block device'
  if (st.isCharacterDevice()) return 'character device'
  if (st.isDirectory()) return 'directory'
  return 'non-regular file'
}
