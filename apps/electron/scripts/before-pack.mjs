/** electron-builder 26.x 拒绝加载 workspace root（apps/electron）外的相对路径 hook 模块，
 * 仓库级实现在 scripts/pi-dist/，此处以 projectDir 内薄壳 re-export 满足路径约束。 */
export { default, preparePiInstaller } from '../../../scripts/pi-dist/electron-before-pack.mjs'
