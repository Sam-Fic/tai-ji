export type CompatPlatform = 'darwin' | 'win32' | 'linux'

/** 升级换装与子进程继承所依赖的文件系统事实；每项均对应已登记的平台语义。 */
export interface FsSemantics { // oe-exempt:20261201:framework:跨进程文件系统事实契约，由三平台纯函数派生
  readonly bundleReplaceIsAtomic: boolean
  readonly runningBinarySurvivesRename: boolean
  readonly lazyReadResolvesNewContentAfterReplace: boolean
  readonly fileLockBlocksReplace: boolean
  readonly supportsFdInheritance: boolean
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
      }
    case 'win32':
      return {
        bundleReplaceIsAtomic: false,
        runningBinarySurvivesRename: false,
        lazyReadResolvesNewContentAfterReplace: false,
        fileLockBlocksReplace: true,
        supportsFdInheritance: false,
      }
    case 'linux':
      return {
        bundleReplaceIsAtomic: true,
        runningBinarySurvivesRename: false,
        lazyReadResolvesNewContentAfterReplace: false,
        fileLockBlocksReplace: false,
        supportsFdInheritance: true,
      }
  }
}

export interface CompatRestartCapabilities { // oe-exempt:20261201:framework:能力契约跨 main/renderer 消费，唯一公式产出
  readonly keepsPiAlive: boolean
  /** 否决项按公式顺序；fileLockBlocksReplace 以取反后的结果参与判定。 */
  readonly blockingTerms: readonly string[]
}

export function deriveCompatRestartCapabilities(fs: FsSemantics): CompatRestartCapabilities {
  const terms: Array<readonly [string, boolean]> = [
    ['runningBinarySurvivesRename', fs.runningBinarySurvivesRename],
    ['lazyReadResolvesNewContentAfterReplace', fs.lazyReadResolvesNewContentAfterReplace],
    ['fileLockBlocksReplace', !fs.fileLockBlocksReplace],
    ['supportsFdInheritance', fs.supportsFdInheritance],
  ]
  const blockingTerms = terms.filter(([, passes]) => !passes).map(([name]) => name)
  return { keepsPiAlive: blockingTerms.length === 0, blockingTerms }
}

/** 能力表的唯一产出方：每个平台值都经 FsSemantics 与唯一公式派生。 */
export const COMPATIBLE_RESTART_CAPABILITIES = Object.fromEntries(
  COMPAT_PLATFORMS.map((platform) => [
    platform,
    deriveCompatRestartCapabilities(deriveFsSemantics(platform)).keepsPiAlive,
  ]),
) as Readonly<Record<CompatPlatform, boolean>>
