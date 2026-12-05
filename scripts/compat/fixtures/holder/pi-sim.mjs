import { appendFileSync } from 'node:fs'
import readline from 'node:readline'

const marker = process.argv[2]
const eofMarker = process.env.HOLDER_PROBE_EOF_MARKER
const lines = readline.createInterface({ input: process.stdin })
lines.on('close', () => { if (eofMarker) appendFileSync(eofMarker, 'eof\n') })
process.on('exit', () => { if (eofMarker) appendFileSync(eofMarker, 'exit\n') })
lines.on('line', line => {
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request.type === 'echo') {
    process.stdout.write(`${JSON.stringify({ type: 'echo', value: request.value })}\n`)
    return
  }
  if (request.type === 'emit') {
    for (let seq = 1; seq <= request.count; seq++) {
      const bytes = Buffer.from(`${JSON.stringify({ type: 'frame', seq })}\n`)
      if (!process.stdout.write(bytes)) {
        // 单个同步大块写不等待 drain；随后 marker 只有在 write 返回后落盘，溢出探针据此判断背压。
      }
    }
    if (marker) appendFileSync(marker, 'write-complete\n')
    return
  }
  if (request.type === 'flood') {
    const head = '{"type":"flood","data":"'
    const tail = '"}\n'
    const payload = Buffer.from(`${head}${'x'.repeat(request.bytes - head.length - tail.length)}${tail}`)
    process.stdout.write(payload, () => {
      if (marker) appendFileSync(marker, 'write-complete\n')
    })
    return
  }
  if (request.type === 'marker' && marker) appendFileSync(marker, 'explicit-marker\n')
})
