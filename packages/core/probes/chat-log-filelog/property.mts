/** F-C4：固定种子 2000 步性质测试，序列与种子落 .run。 */
import { runFileLogProperty } from './property-model.mts'

const seed = 0x5eed_c0de
const steps = 2000
const artifactDir = new URL('../../../../.run/chat-log-filelog-probes/property/', import.meta.url)

try {
  const result = runFileLogProperty({ seed, steps, artifactDir })
  console.log(`PROPERTY_OK steps=${result.steps} seed=${result.seed}`)
  console.log(`COVERAGE stale=${result.counts.staleSnapshot} duplicate=${result.counts.duplicateConfirmation} dropped=${result.counts.droppedNotice} backfill=${result.counts.lowOrdinalBackfill} outside=${result.counts.outsideWindowConfirm} prefix=${result.counts.prefixPages}`)
} catch (error) {
  console.error(error)
  process.exit(1)
}
