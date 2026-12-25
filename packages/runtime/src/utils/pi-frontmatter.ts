/**
 * pi stripFrontmatter 镜像（锚点 @earendil-works/pi-coding-agent 1.0.0
 * dist/utils/frontmatter.js + dist/utils/text.js，逐字对齐）。
 *
 * 为什么不直接 import pi 包根导出（设计 D5 原意）：pi 包 exports 白名单仅 "." / "./rpc-entry" /
 * "./client" 三口子，dist/utils/frontmatter.js 深路径被 exports 拦截；包根 import 的静态依赖图
 * 经 index.js → main.js → TUI 组件 → @silvia-odwyer/photon-node（WASM 图像库）全量拖进 tsup
 * bundle，违反 noExternal 既有判据（tsup.config.ts「纯 JS 包、无 native addon、体积合理」）。
 * 漂移防线等价迁移：u6 探针（check-pi-semantics 场景 8）对「pi 展开输出 vs 本展开器输出」做
 * golden diff——stripFrontmatter 行为漂移必然变红，与 import 实现的防漂移效果等价。
 *
 * yaml throw 分支不镜像：frontmatter 非法的 SKILL.md 在 pi loadSkills 阶段已被过滤
 *（skills.js loadSkillFromFile 的 parseFrontmatter catch → skill:null，不进扫描集），
 * 展开阶段不可达，故镜像无需 yaml 依赖（解析成功性由 pi 侧保证，本函数只做文本剥离）。
 *
 * 落位 utils（而非 services/infra 任一侧）：两个消费方横跨 services（skill-injector）与
 * infra（infra/pi/prompt-template），services↔infra 双向 value import 均被依赖门禁拦截
 *（check_services_infra_import / check_infra_services_import），共享纯字符串原语驻 utils 双侧可引。
 */

/** stripBom 镜像（dist/utils/text.js splitBom/stripBom）：剥前导 U+FEFF。 */
function stripBomPi(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content
}

/** frontmatter 开界符长度（`---`，起点偏移与开界判定共用）。 */
const FRONTMATTER_DELIM_LEN = 3
/** 行首闭界符长度（`\n---`，slice 越过闭界的偏移）。 */
const FRONTMATTER_CLOSED_DELIM_LEN = 4

/**
 * stripFrontmatter 镜像：BOM 剥除 → 换行归一 → frontmatter 边界剥离（extractFrontmatter）。
 * 无 frontmatter / 封闭缺失时原文返回；有 frontmatter 时 body 已 trim（对齐实装，pi 展开处
 * 再 trim 一次属幂等，保留同款双 trim 形态以求逐字）。
 *
 * 消费方：skill-injector（SKILL.md 展开）与 infra/pi/prompt-template（提示模板展开）——
 * 两个 pi 展开面共用同一 stripFrontmatter 镜像，防双处镜像各自漂移。
 */
export function stripFrontmatterPi(content: string): string {
  const normalized = stripBomPi(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!normalized.startsWith('---')) return normalized
  const endIndex = normalized.indexOf('\n---', FRONTMATTER_DELIM_LEN)
  if (endIndex === -1) return normalized
  return normalized.slice(endIndex + FRONTMATTER_CLOSED_DELIM_LEN).trim()
}
