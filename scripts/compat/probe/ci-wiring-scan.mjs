import { readFile } from 'node:fs/promises'

import { assert } from './probe-lib.mjs'

const ci = await readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8')
const release = await readFile(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')
const lines = ci.split('\n')
const judgeIndex = lines.findIndex((line) => line.includes('scripts/compat/judge.mjs judge --pr'))
assert(judgeIndex >= 0, 'PR compat judge step missing')
let jobStart = judgeIndex
while (jobStart >= 0 && !/^  [A-Za-z0-9_-]+:$/.test(lines[jobStart])) jobStart -= 1
assert(jobStart >= 0, 'PR compat judge job missing')
let jobEnd = judgeIndex + 1
while (jobEnd < lines.length && !/^  [A-Za-z0-9_-]+:$/.test(lines[jobEnd])) jobEnd += 1
const job = lines.slice(jobStart, jobEnd).join('\n')
assert(job.includes('actions/checkout@v4'), 'PR job checkout missing')
assert(/fetch-depth:\s*0/.test(job), 'PR job must use full history')
assert(job.includes('github.event.pull_request.base.sha'), 'PR job must pass explicit base sha')
assert(job.includes("if: github.event_name == 'pull_request'"), 'judge must be PR-only')

const mergeIndex = release.indexOf('- name: Merge platform manifests')
const compatIndex = release.indexOf('- name: Verify and write compat manifest')
const createIndex = release.indexOf('- name: Create GitHub Release')
assert(mergeIndex >= 0 && compatIndex > mergeIndex && createIndex > compatIndex, 'release compat gate order invalid')
assert(release.includes('--manifest release-artifacts/manifest.json'), 'release must judge merged manifest')
assert(release.includes('--to "v${VERSION}"'), 'release must judge release tag')
console.log('pr-job-runs-judge')
console.log('pr-job-fetch-depth-0')
console.log('release-job-runs-manifest')
