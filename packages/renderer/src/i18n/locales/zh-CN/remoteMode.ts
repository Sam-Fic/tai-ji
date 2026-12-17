/**
 * 远程模式主机侧能力最小化处置文案（remote-host-parity F25–F32 / E20）。
 *
 * keyspace 与 renderer lib remote-mode-handling.ts 的 REMOTE_HANDLING_HINTS 登记表一一
 * 对应；ui 包组件（OAuthDialog / CodingPlanSection / SourceImportSection）经同一运行时
 * vue-i18n 实例消费本命名空间（ui 不 import renderer 模块，键解析由实例聚合保证）。
 */
export default {
  /** MS1（F25）：远程会话 JSONL 导出（侧栏导出入口） */
  exportLocalOnly: '仅本地会话可导出',
  /** MS2（F26）：远程 TTS 朗读（音频合成与缓存都在主机侧，local-file:// 客户端不可达） */
  speakDisabled: '远程模式下朗读不可用：音频生成与缓存都在主机侧，请在本机模式使用',
  /** MS3（F27）：远程附件/图片选择（引导既有粘贴/拖拽内容上传通道，不写客户端裸路径） */
  attachPickGuide: '请使用粘贴/拖拽添加附件（内容将上传到主机）',
  /** MS4（F28）：远程 extension 本地目录安装（目录 fs 校验执行体在主机，客户端路径必败） */
  extensionDirInstall: '本地目录安装需在主机侧操作（远程模式仅支持 npm / git 来源安装）',
  /** MS5（F29）：远程 callback 型 OAuth（回调 server 绑主机回环，客户端浏览器回跳不可达） */
  oauthCallback: '回调型登录暂不支持远程模式，请使用设备码型登录或在本机操作',
  /** MS6（F30）：远程 quota cookie 刷新（刷新写客户端 secrets，远程 fetcher 读不到） */
  quotaCookieRefresh: '请在主机侧刷新登录态',
  /** MS7（F31）：迁移导入扫描目标为主机（detectSources 在 runtime 进程 = 远端宿主扫描） */
  importScanHost: '将扫描主机 {hostname} 上的配置',
  /** MS7（F31）：迁移导入扫描目标为本机（本地模式文案） */
  importScanLocal: '将扫描本机配置',
  /** MS8（F32）：远程 reveal-in-folder（客户端 Finder 打不开主机路径，静默 no-op） */
  revealDisabled: '远程模式无法在客户端打开主机文件的所在目录',
}
