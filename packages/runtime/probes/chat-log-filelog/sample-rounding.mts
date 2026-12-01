/** F-N1 采样分段舍入边界：1.783ms 与四段之和 1.785ms 必须通过。 */
import assert from 'node:assert/strict'
import {
  TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS,
  tailReadSampleSegmentsConsistent,
} from '../../../../e2e/chat-log/tail-read-sample.mjs'

const boundary = { ms: 1.783, statMs: 0.5, identityMs: 0.5, readMs: 0.5, parseMs: 0.285 }
const segmentedMs = boundary.statMs + boundary.identityMs + boundary.readMs + boundary.parseMs
assert.equal(segmentedMs, 1.785)
assert.ok(Math.abs(boundary.ms - segmentedMs) <= 0.002_000_001)
assert.equal(TAIL_READ_SAMPLE_ROUNDING_TOLERANCE_MS, 0.003)
assert.equal(tailReadSampleSegmentsConsistent(boundary), true)
assert.equal(tailReadSampleSegmentsConsistent({ ...boundary, ms: 1.781 }), false)
assert.equal(tailReadSampleSegmentsConsistent({ ...boundary, parseMs: undefined }), false)
console.log('SAMPLE_ROUNDING_OK tolerance=0.003 boundaryDiff=0.002')
