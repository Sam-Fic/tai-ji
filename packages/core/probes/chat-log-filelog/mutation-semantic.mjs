import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const runnerPath = fileURLToPath(new URL('./mutation-runner.mts', import.meta.url))
const result = spawnSync(process.execPath, ['--import', 'tsx', runnerPath, ...process.argv.slice(2)], { stdio: 'inherit' })
if (result.error !== undefined) {
  console.error(result.error)
  process.exit(1)
}
if (result.status === 0) {
  console.log('MUTATION_ALL_KILLED')
  process.exit(0)
}
process.exit(result.status ?? 1)
