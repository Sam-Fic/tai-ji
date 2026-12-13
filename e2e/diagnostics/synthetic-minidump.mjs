/**
 * e2e/diagnostics/synthetic-minidump.mjs —— T17 合成 minidump 夹具生成（探针族共享）。
 *
 * 两种字节形态（对应 minidump-backfill.ts parseMinidumpAnnotations 的两条解析通道）：
 *  - 形态 A（主夹具，buildAlignedMinidump）：Crashpad SimpleStringDictionary 实布局——
 *    [u32 keyLen][key][\0][pad→4][u32 vLen][value][\0][pad→4]。keyLen/vLen 均不含 \0；
 *    vLen 前是 key 终止符补齐到 4 字节对齐的 padding（keyLen∉{3,7,11,15} 的键不做
 *    4 字节对齐就永远读不出：ptype(5) / v8-oom-*(12/15) 曾恒空）。20 份真实 dump 全为
 *    此形态——夹具必须覆盖它，否则只覆盖实现的文本回退通道，布局错配期间探针仍全绿
 *    （P-07-2）。
 *  - 形态 B（第二夹具，buildTextMinidump）：文本 k=v——行边界（文件头 / 控制字符）后
 *    `key=value`，值读到下一控制字符（Crashpad settings / 文本注解形态）。
 *
 * 构造代码与产品侧单测（apps/electron/main/diagnostics/__tests__/minidump-backfill.test.ts
 * 的 alignedKeyPart/alignedValuePart）同构，但本文件自包含零 import（探针在裸 node 下
 * 运行，不 import 产品测试代码）。
 *
 * 每个生成函数返回 { buffer, expect }：buffer 是合成 dump 字节；expect 是合成真值
 * （写入注解的原值 + 按回填模块推导规则的 journal 行字段期望），断言侧与回填行
 * minidumpSummary / layer / reason 逐字段比对——不只断「有回填」（P-07-2）。
 * layer 推导规则（minidump-backfill.ts，ptype 注解在场时）：ptype === 'browser' →
 * 'main'，否则 'renderer'，layerBasis 不写；reason：v8OomLocation 在场 → 'oom'。
 */

const U32_BYTES = 4

function u32le (n) {
  const b = Buffer.alloc(U32_BYTES)
  b.writeUInt32LE(n, 0)
  return b
}

/** 键段：[u32 keyLen][key][\0][pad→4 字节对齐]（keyLen 不含 \0；pad 字节值可控）。 */
function alignedKeyPart (key, padByte = 0) {
  const keyData = Buffer.concat([Buffer.from(key, 'utf8'), Buffer.from([0])])
  const pad = Buffer.alloc((U32_BYTES - (keyData.length % U32_BYTES)) % U32_BYTES, padByte)
  return Buffer.concat([u32le(Buffer.byteLength(key, 'utf8')), keyData, pad])
}

/** 值段：[u32 vLen][value][\0][pad→4 字节对齐]（与真实 dump 逐字节同形）。 */
function alignedValuePart (value, padByte = 0) {
  const valueData = Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])])
  const pad = Buffer.alloc((U32_BYTES - (valueData.length % U32_BYTES)) % U32_BYTES, padByte)
  return Buffer.concat([u32le(Buffer.byteLength(value, 'utf8')), valueData, pad])
}

/** 形态 A 注解条目（SimpleStringDictionary 布局；padByte 缺省 0 = 真实 dump 形态）。 */
function annotationEntry (key, value, padByte = 0) {
  return Buffer.concat([alignedKeyPart(key, padByte), alignedValuePart(value, padByte)])
}

/**
 * journal 行字段期望（回填模块的推导规则，与 minidump-backfill.ts 同步维护）：
 * layer 由 ptype 派生（'browser' → 'main'，其余 → 'renderer'）；reason 由
 * v8OomLocation 在场性派生（在场 → 'oom'，缺席 → 'minidump'）。
 */
function deriveExpect ({ ptype, pid, oomLocation, oomStack }) {
  return {
    event: 'crash',
    reason: oomLocation ? 'oom' : 'minidump',
    layer: ptype === 'browser' ? 'main' : 'renderer',
    summary: { ptype, pid, v8OomLocation: oomLocation, v8OomStackHead: oomStack },
  }
}

function requireArgs ({ ptype, pid, oomLocation, oomStack }) {
  if (!ptype || !Number.isInteger(pid) || pid <= 0 || !oomLocation || !oomStack) {
    throw new Error('合成 minidump 夹具需要 ptype / 正整数 pid / oomLocation / oomStack')
  }
}

/**
 * 形态 A 合成 dump（主夹具）。头部带 MDMP 惯例前缀（真实 dump 以 MDMP 起；解析器只读
 * 注解区不校验魔数，保留它让夹具与真实文件形态一致，也避免首键撞文件头边界）。
 * padByte 传非 0 可再验「对齐 padding 内容无关」。
 */
export function buildAlignedMinidump ({ ptype, pid, oomLocation, oomStack, padByte = 0 } = {}) {
  requireArgs({ ptype, pid, oomLocation, oomStack })
  const buffer = Buffer.concat([
    Buffer.from('MDMP', 'utf8'),
    annotationEntry('ptype', ptype, padByte),
    annotationEntry('pid', String(pid), padByte),
    annotationEntry('v8-oom-location', oomLocation, padByte),
    annotationEntry('v8-oom-stack', oomStack, padByte),
  ])
  return { buffer, expect: deriveExpect({ ptype, pid, oomLocation, oomStack }) }
}

/**
 * 形态 B 合成 dump（文本 k=v 第二夹具）。每个键起于行边界（前一字节 \n < 0x20 或文件头），
 * 值读到下一控制字符；注入值不含控制字符（journal 断言逐字往返的前提）。
 */
export function buildTextMinidump ({ ptype, pid, oomLocation, oomStack } = {}) {
  requireArgs({ ptype, pid, oomLocation, oomStack })
  const lines = [
    'MDMP', // 惯例魔数前缀（Crashpad 真文件以 MDMP 起；解析器只读注解区不校验魔数）
    `ptype=${ptype}`,
    `pid=${pid}`,
    `v8-oom-location=${oomLocation}`,
    `v8-oom-stack=${oomStack}`,
    '',
  ]
  return { buffer: Buffer.from(lines.join('\n'), 'utf8'), expect: deriveExpect({ ptype, pid, oomLocation, oomStack }) }
}
