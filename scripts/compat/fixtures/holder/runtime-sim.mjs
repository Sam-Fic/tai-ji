import net from 'node:net'
import readline from 'node:readline'

const [socket, runtimeId = 'runtime-sim'] = process.argv.slice(2)
const conn = net.connect(socket)
let buf = ''
conn.on('connect', () => conn.write(`${JSON.stringify({ type: 'hello', runtimeId })}\n`))
conn.on('data', chunk => {
  buf += chunk.toString()
  let index = buf.indexOf('\n')
  while (index >= 0) {
    const frame = JSON.parse(buf.slice(0, index))
    buf = buf.slice(index + 1)
    if (frame.type === 'hello-ok') process.stdout.write(`runtime-ready ${runtimeId}\n`)
    else process.stdout.write(`frame ${JSON.stringify(frame)}\n`)
    index = buf.indexOf('\n')
  }
})
readline.createInterface({ input: process.stdin }).on('line', line => conn.write(`${line}\n`))
conn.on('error', error => {
  process.stdout.write(`HOLDER_SOCKET_UNAVAILABLE ${error.code}\n`)
  process.exit(1)
})
conn.on('close', () => {
  process.stdout.write('runtime-socket-closed\n')
  process.exit(1)
})
