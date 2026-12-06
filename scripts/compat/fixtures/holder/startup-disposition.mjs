import { kill, readJson, Rpc } from './lib.mjs'

export async function disposeStale(info, reason = 'holder-state') {
  const rpc = await new Rpc(info.socket).connect()
  const hello = await rpc.hello('new-main-startup')
  rpc.close()
  if (hello.state !== 'ferry') {
    kill(hello.holderPid)
    return `stale-kill:${reason}`
  }
  return 'unexpected-live-ferry'
}

export function hasUpdateCredential(dir) {
  try { return readJson(`${dir}/update-result.json`).status === 'done' } catch { return false }
}
