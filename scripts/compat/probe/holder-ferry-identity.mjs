import { Rpc, alive, cleanup, kill, spawnRequest, startMain, tempDir, waitFileMatch } from '../fixtures/holder/lib.mjs'

for (const variant of [
  { name: 'version-mismatch', appVersion: '0.9.0', sha: 'a'.repeat(64) },
  { name: 'sha-mismatch', appVersion: '2.0.0', sha: 'b'.repeat(64) },
]) {
  const dir = tempDir('holder-identity-')
  const main = await startMain(dir)
  const info = await main.info
  let rpc
  try {
    rpc = await new Rpc(info.socket).connect()
    await rpc.hello('runtime-identity')
    const pi = await rpc.request(spawnRequest('identity'))
    main.child.stdin.write(`${JSON.stringify({ type: 'enter-ferry', appVersion: '1.0.0', expected: { toAppVersion: '2.0.0', piBinarySha256: 'a'.repeat(64) }, ackFifo: `${dir}/ack.fifo` })}\n`)
    await waitFileMatch(info.pidFile, text => text.includes('ferry'))
    const rejected = await rpc.request({ type: 'attach', appVersion: variant.appVersion, piBinarySha256: variant.sha })
    console.log(`rejected-${variant.name}=${rejected.type === 'attach-rejected' && rejected.reason === variant.name ? 1 : 0}`)
    await rpc.closed
    console.log('pi-killed=1')
    console.log(`COMPAT_FERRY_REJECTED:${variant.name} pi-alive=${alive(pi.pid) ? 1 : 0}`)
    if (rejected.type !== 'attach-rejected' || rejected.reason !== variant.name || alive(pi.pid)) process.exitCode = 1
  } finally {
    rpc?.close()
    kill(main.child.pid)
    await main.exited
    cleanup(dir)
  }
}
