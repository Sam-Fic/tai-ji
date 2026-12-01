import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const judgePath = fileURLToPath(new URL('../judge.mjs', import.meta.url))

export function runJudge(args, cwd) {
  const result = spawnSync(process.execPath, [judgePath, ...args], { cwd, encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

export function assert(condition, message) {
  if (!condition) throw new Error(message)
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}
