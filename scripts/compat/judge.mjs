#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { CANONICAL_VERSION, canonicalJson } from './canonical.mjs'
import { assertNoUnregisteredFaces, CompatError, faceTable, loadTree } from './faces.mjs'
import { validateManifest } from './manifest.mjs'
import { subsume } from './subsume.mjs'

function parseArgs(args) {
  const options = { json: false }
  const positional = []
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--json') options.json = true
    else if (argument.startsWith('--')) {
      const key = argument.slice(2)
      if (!['from', 'to', 'tree', 'manifest', 'out'].includes(key) || options[key] !== undefined || args[index + 1] === undefined) {
        throw new CompatError('COMPAT_USAGE', 2)
      }
      options[key] = args[++index]
    } else positional.push(argument)
  }
  options.command = positional[0]
  options.args = positional.slice(1)
  return options
}

function requireOption(options, key) {
  if (options[key] === undefined) throw new CompatError('COMPAT_USAGE', 2)
  return options[key]
}

async function judge(from, to) {
  const [producer, consumer] = await Promise.all([loadTree(from), loadTree(to)])
  await assertNoUnregisteredFaces(consumer.tree)
  const consumed = new Map(consumer.faces.map((face) => [face.id, face]))
  const reasons = []
  const faces = []
  for (const producedFace of producer.faces) {
    const consumedFace = consumed.get(producedFace.id)
    if (consumedFace === undefined) {
      reasons.push(`face-removed:${producedFace.id}`)
      faces.push({ id: producedFace.id, decision: 'incompatible', fastPath: false })
      continue
    }
    const fastPath = producedFace.sha1 === consumedFace.sha1
    let faceReasons = []
    if (!fastPath) {
      try {
        faceReasons = subsume(producedFace, consumedFace, consumedFace.stripUnknown)
      } catch (error) {
        if (error?.message?.startsWith('undecidable-keyword:')) {
          throw new CompatError('COMPAT_UNDECIDABLE', 3, [error.message])
        }
        throw error
      }
    }
    reasons.push(...faceReasons)
    faces.push({
      id: producedFace.id,
      decision: faceReasons.length === 0 ? 'compatible' : 'incompatible',
      fastPath,
    })
  }
  const report = {
    decision: reasons.length === 0 ? 'compatible' : 'incompatible',
    fastPath: faces.length > 0 && faces.every((face) => face.fastPath),
    reasons,
    faces,
    canonicalVersion: CANONICAL_VERSION,
  }
  report.reportHash = createHash('sha256').update(canonicalJson(report)).digest('hex')
  return report
}

function emit(value, options) {
  if (options.json) console.log(JSON.stringify(value))
  else if (value.error) {
    console.log(value.error)
    for (const detail of value.details ?? []) console.log(detail)
  } else if (value.decision) {
    console.log(`${value.decision}${value.fastPath ? ' (fast path)' : ''}`)
    for (const reason of value.reasons) console.log(reason)
    for (const face of value.faces) console.log(`${face.id}: ${face.decision}${face.fastPath ? ' (fast path)' : ''}`)
    console.log(`reportHash=${value.reportHash}`)
  } else console.log(JSON.stringify(value, null, 2))
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  let result
  switch (options.command) {
    case 'judge':
      if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
      result = await judge(requireOption(options, 'from'), requireOption(options, 'to'))
      if (options.out !== undefined) {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(resolve(options.out), `${JSON.stringify(result)}\n`)
      }
      break
    case 'faces': {
      if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
      const tree = await loadTree(requireOption(options, 'tree'))
      result = faceTable(tree)
      break
    }
    case 'manifest-validate': {
      if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
      let manifest
      try {
        manifest = JSON.parse(await readFile(requireOption(options, 'manifest'), 'utf8'))
      } catch (error) {
        throw new CompatError('COMPAT_MANIFEST_INVALID', 1, [error instanceof Error ? error.message : String(error)])
      }
      const validation = validateManifest(manifest)
      if (!validation.ok) throw new CompatError(validation.error, 1)
      result = { status: 'manifest-valid' }
      break
    }
    default:
      throw new CompatError('COMPAT_USAGE', 2)
  }
  emit(result, options)
}

main().catch((error) => {
  const failure = error instanceof CompatError
    ? error
    : error instanceof SyntaxError
      ? new CompatError('COMPAT_INPUT_INVALID', 3, [error.message])
      : new CompatError('COMPAT_INPUT_INVALID', 3, [error instanceof Error ? error.message : String(error)])
  emit({ error: failure.code, details: failure.details }, { json: true })
  process.exitCode = failure.exitCode
})
