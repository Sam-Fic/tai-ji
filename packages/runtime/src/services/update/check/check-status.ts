import type { UpdateStatusSnapshotBase } from '@taiji/shared'
import { readPreloadedUpdateRaw } from '../preloaded/preloaded-update.js'
import type { ReleaseChecker } from './release-checker.js'

export async function checkUpdateStatus(
  checker: ReleaseChecker,
  currentVersion: string,
  opts?: { force?: boolean; updateDir?: string },
): Promise<UpdateStatusSnapshotBase> {
  const latestRelease = await checker.checkForLatestRelease(currentVersion, { force: opts?.force })
  const rateLimited = !latestRelease && checker.getRateLimitedUntil() > Date.now()
  const preloaded = await readPreloadedUpdateRaw(currentVersion, opts?.updateDir)
  return {
    currentVersion,
    latestRelease,
    preloadedVersion: preloaded ? preloaded.release.version : null,
    rateLimited,
  }
}
