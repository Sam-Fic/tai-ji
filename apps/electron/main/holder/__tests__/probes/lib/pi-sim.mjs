/**
 * 探针自持 pi 模拟器（子进程入口，由 holder 经 spawn 帧拉起；scripts/ 禁改，故探针
 * 自带副本形态）。stdin 行协议：
 *   {type:'write-stderr', text}  → process.stderr.write(text)（T1：写已死管道的执行点）
 *   {type:'exit'}                → process.exit(0)
 * stdin EOF（ctrl 帧 end:true）→ readline close → 自然退出。
 */
import readline from 'node:readline'

const lines = readline.createInterface({ input: process.stdin })
lines.on('line', (line) => {
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request.type === 'write-stderr' && typeof request.text === 'string') {
    process.stderr.write(request.text)
    return
  }
  if (request.type === 'exit') process.exit(0)
})
lines.on('close', () => {})
