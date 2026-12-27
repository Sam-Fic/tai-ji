/**
 * 引擎中立跨进程目录锁（workflow-redesign trunk，E8）。
 *
 * 算法移植自 extensions/shared/ext-kit/src/file-lock/lock-core.ts（零依赖目录锁；属主死亡经
 * 确定性事实接管，无时间窗）。移植 = 逐段同构镜像，镜像漂移属缺陷。
 *
 * 为什么下沉到本包而非 import @zhushanwen/pi-ext-kit/file-lock：
 * scripts/check-subagent-core-closure.mjs:62 将该包列入 BANNED_EXACT（依赖闭包红线）。
 * 本文件只用 node:fs / node:path / node:child_process / node:crypto 内置调用，
 * 天然免疫模块系统包装，且规避 proper-lockfile 的「stale 钳位 2s 时间夺锁」违规
 * （ADR-0190：属主死亡经确定性事实接管，无时间窗）。
 *
 * 不变式（一句话）：**锁目录存在 ⇔ 目录内属主记录已就位**。
 * 建立只有一条路径——先在锁路径之外的暂存目录里写好完整 owner.json，再用一次
 * `renameSync(暂存目录 → 锁目录)` 发布；因此不存在「已上锁但还没写属主」的可见窗口
 * （旧协议 `mkdir` + 后写 owner.json 的两步建立，会让并发方把活属主的锁判成 ownerless
 * 残锁接管 → 双持 → 同一 seq 两条事件撕裂运行日志）。
 *
 * 磁盘协议：
 *   - 锁 = path.resolve(目标) + '.lock' 目录；目录内恰一份 owner.json
 *     {"pid","pidStartTimeSec"?,"token"}：token 是本次获取的唯一标识，发布后二次校验与
 *     释放守卫都靠它区分「我的记录」与「同 pid 但不同次获取的记录」。
 *   - 发布 = rename(暂存目录 → 锁目录)：目标不存在或为空目录时原子成功（空目录替换 =
 *     「结构不完整且 CAS 唯一胜者」：旧协议 mkdir 窗口残锁 / 接管中途崩溃的残锁在这里
 *     被单胜者接管）；目标非空即已被持有（ENOTEMPTY/EEXIST）→ 冲突。锁路径出现的那
 *     一刻属主记录必然已在目录内。
 *   - 冲突分诊（全部确定性事实，无超时无重试）：
 *     ① 属主记录可读且属主已死（kill(pid,0) ESRCH 或 start time 不匹配 = pid 复用）
 *        → 身份绑定 CAS：把「刚才判死的那份记录」rename 到唯一回收名（同一源文件
 *        rename 只成功一次 → 并发接管恰一胜者），二次校验回收记录同一性，不符则原样
 *        搬回并落败（宁不夺勿双持）；胜者删除回收记录让目录回空，再由发布 rename
 *        决出唯一持有者。
 *     ② 目录里没有属主记录（旧协议 mkdir→写记录窗口的残锁 / 接管中途崩溃）→ 无人可
 *        证明持有 → 先清「属主已死」的接管回收残留，再发布；目录仍非空（未知内容）则
 *        保守 ELOCKED。
 *     ③ 记录损坏 / 属主活着 / 锁路径不是目录（别的锁实现）→ 保守 ELOCKED 不动。
 *   - 发布后二次校验：读回锁目录属主记录的 token，必须等于本次获取的 token。不符
 *     （目录被第三方替换 / 记录被并发改写）→ 视为未持有，且不删他人目录。
 *     边界：旧协议进程若正卡在自己的 mkdir→写记录窗口里，它的后续写入会落进本协议
 *     刚发布好的目录（跨版本混跑不在契约内——同一数据目录同时跑新旧两份锁实现的唯一
 *     确定事实是双方各自以为持有）。本协议能保证的是新协议一方不在此基础上删人目录。
 *   - 释放 = 只对「记录 token 仍是本次获取」的锁目录整体 rename 离开锁路径，再删走
 *     独占回收名；被接管/替换则留手。整个生命周期内锁路径只有两种可见形态：不存在，
 *     或完整锁目录（含 owner.json）——不存在第三种。
 *   - 旁侧目录残留（暂存 `.stage-*` / 释放 `.released-*`）：名字携带属主 pid + start
 *     time，永不占据锁路径（不阻塞获取）；属主已死的残留由下一次获取扫除（确定性判据），
 *     活属主的暂存目录可能是正在发布途中，忽略。
 *   - graceful exit 兜底：process.on('exit') 走同一套 token 守卫释放；SIGKILL 残留由
 *     下一次 acquire 按属主死亡事实自动恢复。
 *   - 权限：锁目录 / 暂存目录 0o700，owner.json 0o600（会话树内容不跟 umask 放宽）。
 */

import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

import { GLOBAL_SLOT_KEYS } from "./global-slots.ts";

/** async release 函数：释放锁目录（幂等；锁已不属于本次获取时留手）。 */
export type LockRelease = () => Promise<void>;

// ──────────────────── 协议原语 ────────────────────

/** realpath:false 分支：仅字符串绝对化，不解析 symlink。 */
function resolveTarget(filePath: string): string {
  return resolve(filePath);
}

/** 锁目录路径：`<file>.lock`。 */
function lockPathOf(target: string): string {
  return `${target}.lock`;
}

/** Node fs 错误 code 收窄（in 收窄，禁 as 断言）。 */
function errCode(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** 协议诊断落盘（stderr：接管/清残留失败只降级诊断，不改变获取结果语义）。 */
function logProtocol(what: string, detail: unknown): void {
  process.stderr.write(`[file-lock] ${what}: ${detail instanceof Error ? (errCode(detail) ?? detail.message) : String(detail)}\n`);
}

/** ELOCKED 错误（code 供调用方按冲突分诊；无自动重试——重试编排属消费方）。
 *
 * 文案必须可操作：带锁目录路径与属主判活结果。只给「已被持有」时拿不到锁目录位置，
 * 就无法人工判定是「别的进程在跑」还是「残锁没人清」。
 */
function elocked(target: string, lockfilePath: string, state: string): Error {
  return Object.assign(
    new Error(
      `Lock file is already being held: ${lockfilePath} (${state}). ` +
				`This acquire did not take the lock. Recovery: wait for the owning process to release the lock; ` +
				`if you know no process holds it, remove that directory by hand — recovery is not time-based.`,
    ),
    { code: "ELOCKED", file: target, lockPath: lockfilePath },
  );
}

// ── 属主记录（残锁恢复判据载体）────────────────────

/** 锁目录内属主记录文件名。 */
const OWNER_FILE_NAME = "owner.json";
/** 暂存目录名标记（`<lock>.stage-<pid>-<start>-XXXXXX`，mkdtemp 原子唯一）。 */
const STAGE_MARKER = ".stage-";
/** 释放目录名标记（`<lock>.released-<pid>-<start>-<rand>`：释放=整体 rename 离开锁路径）。 */
const RELEASE_MARKER = ".released-";
/** 锁路径的旁侧目录标记族（都带属主身份，都不占据锁路径；已死属主的由下一次获取扫除）。 */
const SIDE_DIR_MARKERS = [STAGE_MARKER, RELEASE_MARKER] as const;
/** 接管回收名标记（`owner.json.reclaimed-<pid>-<start>-<rand>`，名字带被搬走的属主身份）。 */
const RECLAIM_MARKER = `${OWNER_FILE_NAME}.reclaimed-`;
/** 名字里编码的「start time 未知」占位（读不到 start time 时判活降级为仅 kill(pid,0)）。 */
const START_UNKNOWN = "x";
/** 随机段字节数（接管回收名 6 字节 = 48 bit；获取 token 8 字节 = 64 bit）。 */
const RECLAIM_RANDOM_BYTES = 6;
const TOKEN_RANDOM_BYTES = 8;
/** 毫秒 → 秒换算除数。 */
const MS_PER_SECOND = 1_000;
/** 锁目录 / 属主记录权限（会话树内内容不跟 umask 放宽）。 */
const LOCK_DIR_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;

/** 属主身份（pid 必填；start time 读不到时省略——判活降级为仅 kill(pid,0)）。 */
type LockOwner = {
	pid: number;
	pidStartTimeSec?: number;
};

/** 属主记录 = 身份 + 本次获取 token（token 只在发布后校验与释放守卫里用）。 */
type LockOwnerInfo = LockOwner & {
	token?: string;
};

/**
 * pid 判活（ESRCH = 已死，EPERM = 存在但属其他用户仍视为活）。
 * 导出给运行日志归属宿主判活消费（engine interruptRun 磁盘分支）——pid 存活判定
 * 全仓单源本实现（确定性事实判定，非时间窗）。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === "EPERM";
  }
}

/** 读进程 start time（epoch 秒；undefined = 进程不存在 / ps 不可用 / 输出不可解析）。 */
export function readPidStartTimeSec(pid: number): number | undefined {
  let result;
  try {
    result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  } catch {
    return undefined;
  }
  if (result.error || result.status !== 0 || !result.stdout) return undefined;
  const ms = Date.parse(result.stdout.trim());
  return Number.isNaN(ms) ? undefined : Math.floor(ms / MS_PER_SECOND);
}

/**
 * 属主进程死亡判定（确定性事实，非时间窗）：kill(pid,0) ESRCH → 死；活着但 start
 * time 与记录值不匹配 → 原 pid 已死且被复用（同样判死）。start time 缺失时只按
 * 判活结果（保守：不确定死就不清理）。
 */
function ownerIsDead(owner: LockOwner): boolean {
  if (!isPidAlive(owner.pid)) return true;
  if (owner.pidStartTimeSec === undefined) return false;
  const actual = readPidStartTimeSec(owner.pid);
  return actual !== undefined && actual !== owner.pidStartTimeSec;
}

/** 读单个属主记录文件（接管回收名复用同一解析/校验面）。 */
function readOwnerInfoAt(ownerFilePath: string): LockOwnerInfo | undefined {
  let raw: string;
  try {
    raw = readFileSync(ownerFilePath, "utf8").trim();
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { pid, pidStartTimeSec, token } = parsed as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
    return {
      pid,
      ...(typeof pidStartTimeSec === "number" && Number.isFinite(pidStartTimeSec)
        ? { pidStartTimeSec: Math.floor(pidStartTimeSec) }
        : {}),
      ...(typeof token === "string" && token !== "" ? { token } : {}),
    };
  } catch {
    return undefined;
  }
}

/** 读锁目录内属主记录；缺失/损坏/字段非法 → undefined（调用方保守不动）。 */
function readOwnerInfo(lockfilePath: string): LockOwnerInfo | undefined {
  return readOwnerInfoAt(join(lockfilePath, OWNER_FILE_NAME));
}

/** 写属主记录到暂存目录（发布前完成；写失败必须放弃本次获取，见 acquireLockDir）。 */
function writeOwnerRecord(stageDir: string, owner: LockOwnerInfo): void {
  writeFileSync(join(stageDir, OWNER_FILE_NAME), `${JSON.stringify(owner)}\n`, {
    encoding: "utf8",
    mode: OWNER_FILE_MODE,
  });
}

/** 锁目录内属主记录的状态（区分「缺失」与「损坏」：两者按可接管性分开处置）。 */
type OwnerRecordState = "missing" | "corrupt" | "present";

/** 属主记录状态（missing = 从未写成功 → 可接管；corrupt = 写了但读不懂 → 保守不动）。 */
function ownerRecordState(lockfilePath: string): OwnerRecordState {
  try {
    readFileSync(join(lockfilePath, OWNER_FILE_NAME), "utf8");
  } catch (err) {
    return errCode(err) === "ENOENT" ? "missing" : "corrupt";
  }
  return readOwnerInfo(lockfilePath) !== undefined ? "present" : "corrupt";
}

/** 锁路径形态：absent / directory / foreign（非目录 = 别的锁实现的产物，本协议不动）。 */
function lockPathKind(lockfilePath: string): "absent" | "directory" | "foreign" {
  try {
    return lstatSync(lockfilePath).isDirectory() ? "directory" : "foreign";
  } catch (err) {
    return errCode(err) === "ENOENT" ? "absent" : "foreign";
  }
}

/** ELOCKED 文案里的现状描述（可操作：区分活着 / 损坏 / 外部锁实现 / 竞态消失）。 */
function describeLockState(lockfilePath: string, kind: "absent" | "directory" | "foreign"): string {
  if (kind === "foreign") return "path exists but is not a lock directory (foreign lock implementation); manual inspection required";
  if (kind === "absent") return "the lock path disappeared during this acquire (concurrent release); retry the operation";
  const state = ownerRecordState(lockfilePath);
  if (state === "present") {
    const owner = readOwnerInfo(lockfilePath);
    if (owner !== undefined) return `owner pid ${owner.pid} is alive`;
  }
  if (state === "corrupt") return "owner record is unreadable (corrupt); manual inspection required";
  return "no owner record and the directory holds content this protocol cannot prove dead; manual inspection required";
}

// ── 暂存目录（发布前的完整锁目录）────────────────────

/** 暂存目录名解析：名字里编码的属主身份（清扫判据，无需读目录内容）。 */
function sideDirOwnerFromName(lockfilePath: string, entryName: string): LockOwner | undefined {
  const base = basename(lockfilePath);
  for (const marker of SIDE_DIR_MARKERS) {
    const prefix = `${base}${marker}`;
    if (!entryName.startsWith(prefix)) continue;
    const match = /^(\d+)-([\dx]+)-/u.exec(entryName.slice(prefix.length));
    if (match === null) return undefined;
    const pid = Number(match[1]);
    const startRaw = match[2];
    return { pid, ...(startRaw !== START_UNKNOWN ? { pidStartTimeSec: Number(startRaw) } : {}) };
  }
  return undefined;
}

/** 接管回收名解析：名字里编码的是被搬走的属主身份。 */
function reclaimOwnerFromName(entryName: string): LockOwner | undefined {
  if (!entryName.startsWith(RECLAIM_MARKER)) return undefined;
  const match = /^(\d+)-([\dx]+)-/u.exec(entryName.slice(RECLAIM_MARKER.length));
  if (match === null) return undefined;
  const pid = Number(match[1]);
  const startRaw = match[2];
  return { pid, ...(startRaw !== START_UNKNOWN ? { pidStartTimeSec: Number(startRaw) } : {}) };
}

/**
 * 建暂存目录（锁路径之外）：名字编码属主 pid + start time，mkdtemp 保证原子唯一。
 * 名字编码是给崩溃残留留判据——清扫只看名字即可判「属主已死」，不必依赖目录内容。
 */
function createStagingDir(lockfilePath: string, pidStartTimeSec: number | undefined): string {
  return mkdtempSync(`${lockfilePath}${STAGE_MARKER}${process.pid}-${pidStartTimeSec ?? START_UNKNOWN}-`);
}

/** 扫除属主已死的旁侧目录残留（暂存 / 释放；活属主的暂存目录可能正在发布途中，忽略）。 */
function sweepDeadSideDirs(lockfilePath: string): void {
  const parent = dirname(lockfilePath);
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch (err) {
    if (errCode(err) !== "ENOENT") logProtocol(`side-dir sweep unreadable ${parent}`, err);
    return;
  }
  for (const entry of entries) {
    const owner = sideDirOwnerFromName(lockfilePath, entry);
    if (owner === undefined || !ownerIsDead(owner)) continue;
    try {
      rmSync(join(parent, entry), { recursive: true, force: true });
    } catch (err) {
      logProtocol(`dead side-dir cleanup failed for ${entry}`, err);
    }
  }
}

/** 扫除锁目录内「属主已死」的接管回收残留（名字里的身份已死 = 崩溃接管的死记录）。 */
function sweepDeadReclaimArtifacts(lockfilePath: string): void {
  let entries: string[];
  try {
    entries = readdirSync(lockfilePath);
  } catch (err) {
    if (errCode(err) !== "ENOENT") logProtocol(`reclaim sweep unreadable ${lockfilePath}`, err);
    return;
  }
  for (const entry of entries) {
    const owner = reclaimOwnerFromName(entry);
    if (owner === undefined || !ownerIsDead(owner)) continue;
    try {
      unlinkSync(join(lockfilePath, entry));
    } catch (err) {
      if (errCode(err) !== "ENOENT") logProtocol(`dead reclaim cleanup failed for ${entry}`, err);
    }
  }
}

/**
 * 发布暂存目录（锁路径的唯一建立点）：目标不存在或为空目录时原子成功；
 * 目标非空 = 已被持有（ENOTEMPTY / EEXIST，POSIX 允许两种上报）。
 */
function publishStagingDir(stageDir: string, lockfilePath: string): boolean {
  try {
    renameSync(stageDir, lockfilePath);
    return true;
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") return false;
    throw err;
  }
}

// ── 残锁接管（身份绑定 CAS）────────────────────────

/** 接管回收名：名字编码被搬走的属主身份（清扫判据同源）。 */
function reclaimPathOf(lockfilePath: string, observed: LockOwner): string {
  const start = observed.pidStartTimeSec ?? START_UNKNOWN;
  const rand = randomBytes(RECLAIM_RANDOM_BYTES).toString("hex");
  return join(lockfilePath, `${RECLAIM_MARKER}${observed.pid}-${start}-${rand}`);
}

/** 两条属主记录的同一性（pid + start time；token 不参与——接管只认判死时看到的那份身份）。 */
function isSameOwner(a: LockOwner, b: LockOwner): boolean {
  return a.pid === b.pid && a.pidStartTimeSec === b.pidStartTimeSec;
}

/**
 * 属主死亡接管：把「刚才判死的那份记录」rename 到唯一回收名作为身份绑定 CAS。
 *
 * 为什么 CAS 落在记录上而非整个目录：读记录与接管之间目录可能被并发接管者换过，
 * 整目录 CAS 会搬走别人的锁；记录 CAS 搬走的必须是判死时看到的那份身份，二次校验
 * 不符就原样搬回并落败（宁不夺勿双持）。同时不把持锁目录搬离锁路径，回滚没有路径竞争。
 *
 * 胜者删除回收记录让目录回空，由发布 rename（空目录原子替换）决出唯一持有者。
 */
function tryTakeOverDeadOwner(lockfilePath: string, observed: LockOwnerInfo): boolean {
  const ownerFile = join(lockfilePath, OWNER_FILE_NAME);
  const reclaimFile = reclaimPathOf(lockfilePath, observed);
  try {
    renameSync(ownerFile, reclaimFile);
  } catch (err) {
    // ENOENT = 另一接管者已赢得 CAS / 属主已优雅释放 → 本进程落败（不等待，交调用方报冲突）
    if (errCode(err) !== "ENOENT") logProtocol(`dead-owner takeover failed for ${lockfilePath}`, err);
    return false;
  }
  const reclaimed = readOwnerInfoAt(reclaimFile);
  if (reclaimed === undefined || !isSameOwner(reclaimed, observed)) {
    try {
      renameSync(reclaimFile, ownerFile);
    } catch (err) {
      logProtocol(`takeover rollback failed for ${lockfilePath}`, err);
    }
    return false;
  }
  try {
    unlinkSync(reclaimFile);
  } catch (err) {
    if (errCode(err) !== "ENOENT") logProtocol(`takeover reclaim cleanup failed for ${lockfilePath}`, err);
  }
  sweepDeadReclaimArtifacts(lockfilePath);
  return true;
}

/** 发布后归属校验：锁目录里的记录 token 必须仍是本次获取（防跨版本补写 / 目录被替换）。 */
function ownsPublishedLock(lockfilePath: string, token: string): boolean {
  const owner = readOwnerInfo(lockfilePath);
  return owner !== undefined && owner.token === token;
}

// ── graceful exit 兜底 ────────────────────────────

/** 进程内文件锁状态槽（globalThis 持有：跨 dist 主/子入口 bundle 同一份活跃锁表与退出钩）。 */
type FileLockProcessSlot = { activeLocks: Map<string, string>; exitHookInstalled: boolean };
const FILE_LOCK_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.fileLockProcessState);

function getFileLockSlot(): FileLockProcessSlot {
  let slot = Reflect.get(globalThis, FILE_LOCK_SLOT_KEY) as FileLockProcessSlot | undefined;
  if (!slot) {
    slot = { activeLocks: new Map<string, string>(), exitHookInstalled: false };
    Reflect.set(globalThis, FILE_LOCK_SLOT_KEY, slot);
  }
  return slot;
}

/** 进程退出点配对清理（进程级注册一次；单把失败不阻断其余——残留由属主死亡事实恢复）。 */
function installExitHook(): void {
  const slot = getFileLockSlot();
  if (slot.exitHookInstalled) return;
  slot.exitHookInstalled = true;
  process.on("exit", () => {
    for (const [lockfilePath, token] of slot.activeLocks) {
      try {
        releaseOwnedLock(lockfilePath, token);
      } catch (err) {
        logProtocol(`exit-hook cleanup failed for ${lockfilePath}`, err);
      }
    }
    slot.activeLocks.clear();
  });
}

/**
 * 释放一把本进程获取的锁：校验属主记录 token 后，把整个锁目录 rename 离开锁路径。
 *
 * 为什么是 rename 而不是删目录内容：锁路径上的目录要么不存在、要么是完整锁目录（含
 * owner.json）——这是本协议的不变式。先删 owner.json 再 rmdir 会在两者之间让锁路径以
 * 「无属主目录」形态对外可见（并发获取会把它当不完整残锁接管）；整目录 rename 只有一个
 * 原子跳变：锁路径直接消失，新持有者可以立即发布自己的完整目录，两边互不干涉。
 *
 * 为什么需要 token 守卫：目录可能已被接管者替换成别人的锁，盲搬会把新持有者踢出临界区。
 * 搬走后的回收目录是独占路径，删除不会与任何人竞争。
 */
function releaseOwnedLock(lockfilePath: string, token: string): void {
  getFileLockSlot().activeLocks.delete(lockfilePath);
  const owner = readOwnerInfo(lockfilePath);
  if (owner === undefined || owner.token !== token) return;
  const start = owner.pidStartTimeSec ?? START_UNKNOWN;
  const releasedDir = `${lockfilePath}${RELEASE_MARKER}${owner.pid}-${start}-${randomBytes(RECLAIM_RANDOM_BYTES).toString("hex")}`;
  try {
    renameSync(lockfilePath, releasedDir);
  } catch (err) {
    // ENOENT = 已被接管者搬走 / 已释放 → 无手可留
    if (errCode(err) === "ENOENT") return;
    throw err;
  }
  try {
    rmSync(releasedDir, { recursive: true, force: true });
  } catch (err) {
    logProtocol(`released dir cleanup failed for ${releasedDir}`, err);
  }
}

// ── 获取 ─────────────────────────────────────────

/**
 * 获取锁目录（同步原语；async 版只是同一路径的 Promise 壳）。
 *
 * 失败一律 ELOCKED（单次冲突即败，无时间夺锁、无重试编排）。崩溃残留按确定性事实
 * 接管：属主已死 → 身份绑定 CAS；结构不完整（无属主记录）→ 清已死属主的回收残留后
 * 由发布 CAS 决出唯一胜者。
 */
function acquireLockDir(target: string): { lockfilePath: string; token: string } {
  const lockfilePath = lockPathOf(target);
  mkdirSync(dirname(target), { recursive: true, mode: LOCK_DIR_MODE });
  installExitHook();
  const pidStartTimeSec = readPidStartTimeSec(process.pid);
  sweepDeadSideDirs(lockfilePath);

  const token = randomBytes(TOKEN_RANDOM_BYTES).toString("hex");
  const stageDir = createStagingDir(lockfilePath, pidStartTimeSec);
  try {
    writeOwnerRecord(stageDir, {
      pid: process.pid,
      ...(pidStartTimeSec !== undefined ? { pidStartTimeSec } : {}),
      token,
    });
  } catch (err) {
    // 记录写不进暂存目录就绝不发布：带空记录的锁目录正是 card-03-A4 的不可接管残锁。
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }

  let held = publishStagingDir(stageDir, lockfilePath);
  if (!held) {
    const kind = lockPathKind(lockfilePath);
    if (kind === "directory") {
      const state = ownerRecordState(lockfilePath);
      if (state === "present") {
        const observed = readOwnerInfo(lockfilePath);
        if (observed !== undefined && ownerIsDead(observed) && tryTakeOverDeadOwner(lockfilePath, observed)) {
          held = publishStagingDir(stageDir, lockfilePath);
        }
      } else if (state === "missing") {
        // 旧协议 mkdir→写记录窗口的残锁 / 接管中途崩溃：无人可证明持有，清死属主残留后发布
        sweepDeadReclaimArtifacts(lockfilePath);
        held = publishStagingDir(stageDir, lockfilePath);
      }
    }
  }
  if (held && !ownsPublishedLock(lockfilePath, token)) held = false;
  if (!held) {
    rmSync(stageDir, { recursive: true, force: true });
    throw elocked(target, lockfilePath, describeLockState(lockfilePath, lockPathKind(lockfilePath)));
  }
  getFileLockSlot().activeLocks.set(lockfilePath, token);
  return { lockfilePath, token };
}

/**
 * 单次获取跨进程锁（同步版；语义同 async 版，无事件循环依赖）。
 *
 * 成功返回 release（幂等）；锁被活着的属主持有时抛 code:"ELOCKED"。
 */
export function acquireLockSync(filePath: string): () => void {
  const { lockfilePath, token } = acquireLockDir(resolveTarget(filePath));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseOwnedLock(lockfilePath, token);
  };
}

/** 单次获取跨进程锁（async 版）：成功返回 release（幂等）；ELOCKED 冲突即抛。 */
export async function acquireLock(filePath: string): Promise<LockRelease> {
  const { lockfilePath, token } = acquireLockDir(resolveTarget(filePath));
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    releaseOwnedLock(lockfilePath, token);
  };
}
