import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

import { canonicalJson } from './canonical.mjs'
import { CompatError, git, resolveCommit } from './faces.mjs'

const tagPattern = /^v(\d+)\.(\d+)\.(\d+)$/

export function compareVersions(left, right) {
  const a = left.match(tagPattern)
  const b = right.match(tagPattern)
  if (a === null || b === null) return left.localeCompare(right)
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index])
    if (difference !== 0) return difference
  }
  return 0
}

export function versionOf(tag) {
  return tag.replace(/^v/, '')
}

export function reportHash(report) {
  return createHash('sha256').update(canonicalJson(report)).digest('hex')
}

async function releaseDirectories(explicit) {
  if (explicit) return [explicit]
  const entries = await readdir(process.cwd(), { withFileTypes: true })
  return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith('releases')).map((entry) => entry.name).sort()
}

export async function releaseTags(to, releasesDir) {
  const tags = new Set(git(['tag', '--list']).split('\n').filter((tag) => tagPattern.test(tag)))
  tags.add(to)
  for (const directory of await releaseDirectories(releasesDir)) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && tagPattern.test(entry.name)) tags.add(entry.name)
    }
  }
  return [...tags].sort(compareVersions)
}

async function remoteAnchor(tag) {
  let remote
  try {
    remote = git(['remote', 'get-url', 'github'])
  } catch {
    return undefined
  }
  const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)
  if (!match) return undefined
  const response = await fetch(`https://github.com/${match[1]}/releases/download/${encodeURIComponent(tag)}/manifest.json`, { signal: AbortSignal.timeout(15000) })
  if (response.status === 404) return undefined
  if (!response.ok) throw new CompatError('COMPAT_ANCHOR_UNREADABLE', 3, [`${tag}: HTTP ${response.status}`])
  return response.json()
}

export async function readAnchor(releasesDir, tag) {
  const directories = await releaseDirectories(releasesDir)
  let manifest
  for (const directory of directories) {
    const path = resolve(directory, tag, 'manifest.json')
    if (!existsSync(path)) continue
    try {
      manifest = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      throw new CompatError('COMPAT_ANCHOR_MISMATCH', 1, [tag])
    }
    break
  }
  if (manifest === undefined && releasesDir === undefined && directories.length === 0) {
    try {
      manifest = await remoteAnchor(tag)
    } catch (error) {
      if (error instanceof CompatError) throw error
      throw new CompatError('COMPAT_ANCHOR_UNREADABLE', 3, [tag])
    }
  }
  if (manifest === undefined) return { tag, status: 'anchor-missing' }
  if (typeof manifest.commit !== 'string' || manifest.commit.length === 0) return { tag, status: 'anchor-missing' }
  let commit
  try {
    commit = resolveCommit(tag)
  } catch {
    throw new CompatError('COMPAT_CHAIN_LINK_MISSING', 1, [`chain.link-tag-missing:${tag}`])
  }
  if (manifest.commit !== commit) throw new CompatError('COMPAT_ANCHOR_MISMATCH', 1, [tag])
  return { tag, status: 'matched', commit }
}

export async function verifyAnchorFile(path, expectedSha256) {
  if (expectedSha256 === undefined) return
  let actual
  try {
    actual = createHash('sha256').update(await readFile(path)).digest('hex')
  } catch {
    throw new CompatError('COMPAT_ANCHOR_MISMATCH', 1, [path])
  }
  if (actual !== expectedSha256) throw new CompatError('COMPAT_ANCHOR_MISMATCH', 1, [path])
}
