import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const protocol = await readFile(join(root, 'packages/runtime/src/infra/pi/pi-protocol.ts'), 'utf8')
const section = protocol.match(/export const PI_EVENT_NAMES = \[([\s\S]*?)\] as const/)?.[1] ?? ''
const names = [...section.matchAll(/'([^']+)'/g)].map((match) => match[1])
async function files(directory) {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await files(path))
    else if (entry.name.endsWith('.mjs')) result.push(path)
  }
  return result
}
let vocabulary = true
let wallclock = true
for (const path of await files(join(root, 'scripts/compat'))) {
  const source = await readFile(path, 'utf8')
  if (names.some((name) => source.includes(`'${name}'`) || source.includes(`"${name}"`))) vocabulary = false
  if (/\b(?:setTimeout|setInterval|Date\.now)\s*\(/.test(source)) wallclock = false
}
if (!vocabulary) throw new Error('pi vocabulary leaked into compat scripts')
if (!wallclock) throw new Error('wallclock decision leaked into compat scripts')
console.log('no-pi-vocabulary')
console.log('no-wallclock-timeout')
