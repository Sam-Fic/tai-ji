export type CompatPlatform = 'darwin' | 'win32' | 'linux'

/** 升级换装与子进程继承所依赖的文件系统事实；每项均对应已登记的平台语义。 */
export interface FsSemantics { // oe-exempt:20261201:framework:跨进程文件系统事实契约，由三平台纯函数派生
  readonly bundleReplaceIsAtomic: boolean
  readonly runningBinarySurvivesRename: boolean
  readonly lazyReadResolvesNewContentAfterReplace: boolean
  readonly fileLockBlocksReplace: boolean
  readonly supportsFdInheritance: boolean
  readonly piOutsideBundle: boolean
  /**
   * 该平台的升级脚本是否携带渡口写端（fd 3）并在成功路径阻塞等 ack。
   * 这是「换装不影响 pi」之外的另一半事实：pi 要活过 main 退出，只能靠渡口把
   * holder 的生命线交给升级脚本。模板不带 fd 3 的平台无法进入渡口，能力位必须为否。
   */
  readonly updaterCarriesFerryFd: boolean
}

export const COMPAT_PLATFORMS = ['darwin', 'win32', 'linux'] as const satisfies readonly CompatPlatform[]

/** 纯函数，无 IO；未知平台不补默认值。 */
export function deriveFsSemantics(platform: CompatPlatform): FsSemantics {
  switch (platform) {
    case 'darwin':
      return {
        bundleReplaceIsAtomic: true,
        runningBinarySurvivesRename: true,
        lazyReadResolvesNewContentAfterReplace: true,
        fileLockBlocksReplace: false,
        supportsFdInheritance: true,
        piOutsideBundle: true,
        updaterCarriesFerryFd: true,
      }
    case 'win32':
      return {
        bundleReplaceIsAtomic: false,
        runningBinarySurvivesRename: false,
        lazyReadResolvesNewContentAfterReplace: false,
        fileLockBlocksReplace: true,
        supportsFdInheritance: false,
        piOutsideBundle: true,
        updaterCarriesFerryFd: false,
      }
    case 'linux':
      return {
        bundleReplaceIsAtomic: true,
        runningBinarySurvivesRename: false,
        lazyReadResolvesNewContentAfterReplace: false,
        fileLockBlocksReplace: false,
        supportsFdInheritance: true,
        piOutsideBundle: true,
        // linux 升级脚本模板只有 PID 等待 + 换装 + done，没有 fd 3 继承与 ack FIFO
        // （updater-script.ts LINUX_UPDATER_TEMPLATE）；能力位因此必须为否。
        updaterCarriesFerryFd: false,
      }
  }
}

export interface CompatRestartCapabilities { // oe-exempt:20261201:framework:能力契约跨 main/renderer 消费，唯一公式产出
  readonly keepsPiAlive: boolean
  /** 否决项按公式顺序。 */
  readonly blockingTerms: readonly string[]
}

/**
 * 分发解耦档案（pi 仍在 bundle 内，piOutsideBundle=false）的否决项顺序：
 * 文件锁排首位——Windows 运行中 exe 被锁使安装器换装直接失败（B-P6 首要否决项），
 * rename / 惰性读两个语义都以「换装能落地」为前提。
 */
const PI_IN_BUNDLE_TERMS: ReadonlyArray<readonly [string, (fs: FsSemantics) => boolean]> = [
  ['fileLockBlocksReplace', (fs) => !fs.fileLockBlocksReplace],
  ['runningBinarySurvivesRename', (fs) => fs.runningBinarySurvivesRename],
  ['lazyReadResolvesNewContentAfterReplace', (fs) => fs.lazyReadResolvesNewContentAfterReplace],
  ['supportsFdInheritance', (fs) => fs.supportsFdInheritance],
]

export function deriveCompatRestartCapabilities(fs: FsSemantics): CompatRestartCapabilities {
  // pi 在 bundle 外（分发解耦后）时换装与 pi 运行文件零接触，旧换装语义不再否决保活。
  // 但「换装不碰 pi」只是必要条件：pi 还要靠渡口活过 main 退出，而渡口的物理前提是
  // 升级脚本继承 holder stdin 写端（fd 3）。宿主没有 fd 继承（win32）或升级脚本不携带
  // 该 fd（linux 模板）时，渡口根本不会发生——此时承诺「不中断 pi」就是把用户的目标
  // 反着实现（目标攻击 Q1）。supportsFdInheritance 因此始终是合取项。
  if (fs.piOutsideBundle) {
    const blockingTerms = [
      ...(fs.supportsFdInheritance ? [] : ['supportsFdInheritance']),
      ...(fs.updaterCarriesFerryFd ? [] : ['updaterCarriesFerryFd']),
    ]
    return { keepsPiAlive: blockingTerms.length === 0, blockingTerms }
  }
  const blockingTerms = PI_IN_BUNDLE_TERMS
    .filter(([, passes]) => !passes(fs))
    .map(([name]) => name)
  return { keepsPiAlive: blockingTerms.length === 0, blockingTerms }
}

/** 能力表的唯一产出方：每个平台值都经 FsSemantics 与唯一公式派生。 */
export const COMPATIBLE_RESTART_CAPABILITIES = Object.fromEntries(
  COMPAT_PLATFORMS.map((platform) => [
    platform,
    deriveCompatRestartCapabilities(deriveFsSemantics(platform)).keepsPiAlive,
  ]),
) as Readonly<Record<CompatPlatform, boolean>>
