#!/usr/bin/env node
/**
 * icon.ico 生成器：从 build/icon-1024.png（RGBA 源）生成 build/icon.ico。
 *
 * 为什么存在：2026-11-28 诊断发现存量 icon.ico 四角像素是白色不透明（alpha=255），
 * Windows 桌面/任务栏图标四角显示白底；而 PNG/icns/SVG 源全部透明。根因 = 旧 ico
 * 由外部工具手工转换时把透明底栅格化到了白底上。本脚本把生成收敛为单一数据源
 * （icon-1024.png）+ 机器断言（四角 alpha=0），防同类回归。
 *
 * 编码格式：
 *   - 尺寸 16/24/32/48/64/128/256，全部 32bpp BMP（BITMAPINFOHEADER + bottom-up
 *     BGRA XOR 区 + 按 alpha 派生的 AND mask：alpha<128 → bit=1（透明），不支持
 *     alpha 的旧渲染器也能正确显示圆角外的透明区域）
 *   - 缩放 = premultiplied alpha 面积加权平均（整数倍/非整数倍统一处理，暗色
 *     圆角矩形边缘无白边 halo）
 *
 * 用法（apps/electron 目录下执行）：
 *   pnpm generate:ico   （= node scripts/generate-ico.mjs，生成并写盘）
 *   node scripts/generate-ico.mjs --check
 *     （不写盘：从 icon-1024.png 重算期望产物，与仓库 icon.ico 字节比对，
 *     不一致 exit 非 0；scripts/postbuild-validate.sh 以此作派生一致性闸门，
 *     防「改了源图忘重新生成」的产物静默漂移）
 *
 * 断言（任一失败 throw，exit 非 0）：
 *   1. 源 PNG 是 8bit RGBA 非隔行（Adam7 拒绝）方形图，四角 alpha=0
 *   2. 生成产物读回自检：每尺寸 bpp=32、四角 alpha < 32（小尺寸抗锯齿残影容差，
 *      见 CORNER_ALPHA_TOLERANCE）、中心 alpha>0
 *
 * 函数粒度约定：本脚本生成入口纯手动维护（不在任何测试管线内，fallow 按零覆盖
 * 估算 CRAP = comp² + comp），每个函数保持 ≤4 个分支点，复杂逻辑全部下沉为
 * 表驱动 / 单职责小函数。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const SOURCE_PNG = path.join(SCRIPT_DIR, '..', 'build', 'icon-1024.png')
const TARGET_ICO = path.join(SCRIPT_DIR, '..', 'build', 'icon.ico')
/** --check：不落盘，只校验仓库 icon.ico 与源图重算结果字节一致（派生一致性闸门） */
const CHECK_MODE = process.argv.includes('--check')

/** ico 覆盖的尺寸集（Windows 桌面/任务栏/资源管理器消费面全覆盖，含小图标档 24/64） */
const SIZES = [16, 24, 32, 48, 64, 128, 256]

// ── PNG 解码（仅支持 8bit RGBA 方形，其余 fail-fast）────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function assertPngSignature(data) {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('source is not a PNG file')
  }
}

/** 逐个产出 PNG chunk（type + body），遍历到文件尾为止 */
function* iterPngChunks(data) {
  let pos = 8
  while (pos < data.length) {
    const chunkLength = data.readUInt32BE(pos)
    yield {
      type: data.subarray(pos + 4, pos + 8).toString('ascii'),
      body: data.subarray(pos + 8, pos + 8 + chunkLength),
    }
    pos += 12 + chunkLength
  }
}

/**
 * 收集 PNG 元信息与压缩像素流。
 *
 * @param {Buffer} data PNG 文件字节
 * @returns {{ width: number, height: number, bitDepth: number, colorType: number, interlace: number, idat: Buffer }}
 */
function parsePngChunks(data) {
  const header = { width: 0, height: 0, bitDepth: 0, colorType: -1, interlace: -1 }
  const idatChunks = []
  const chunkHandlers = {
    IHDR: (body) => Object.assign(header, {
      width: body.readUInt32BE(0),
      height: body.readUInt32BE(4),
      bitDepth: body[8],
      colorType: body[9],
      interlace: body[12],
    }),
    IDAT: (body) => idatChunks.push(body),
  }
  for (const chunk of iterPngChunks(data)) {
    if (chunk.type === 'IEND') break
    chunkHandlers[chunk.type]?.(chunk.body)
  }
  return { ...header, idat: Buffer.concat(idatChunks) }
}

/** 源图格式门禁：8bit RGBA 方形且非隔行，其余输入一律拒绝（防错图静默产出坏 ico） */
function assertPngFormat(header) {
  if (header.bitDepth !== 8 || header.colorType !== 6) {
    throw new Error(`source PNG must be 8-bit RGBA (got bitDepth=${header.bitDepth} colorType=${header.colorType})`)
  }
  if (header.interlace !== 0) {
    throw new Error(`source PNG must not be interlaced (got interlace=${header.interlace}; Adam7 interleave breaks sequential row decoding and would corrupt every pixel silently)`)
  }
  if (header.width !== header.height) {
    throw new Error(`source PNG must be square (got ${header.width}x${header.height})`)
  }
}

/** Paeth 预测器（PNG filter 4）：取与 p 距离最近的邻像素 */
function paethPredictor(left, above, upperLeft) {
  const p = left + above - upperLeft
  const pa = Math.abs(p - left)
  const pb = Math.abs(p - above)
  const pc = Math.abs(p - upperLeft)
  if (pa <= pb && pa <= pc) return left
  if (pb <= pc) return above
  return upperLeft
}

/**
 * PNG filter 还原算子表（0-4）。签名统一为 (value, left, above, upperLeft)，
 * filter 0 = 无滤波直通；表外 filterType 由 unfilterRow fail-fast（错表还原 =
 * 像素静默错乱，宁可拒绝不可猜）。
 */
const PNG_FILTERS = {
  0: (value) => value,
  1: (value, left) => (value + left) & 0xff,
  2: (value, _left, above) => (value + above) & 0xff,
  3: (value, left, above) => (value + ((left + above) >> 1)) & 0xff,
  4: (value, left, above, upperLeft) => (value + paethPredictor(left, above, upperLeft)) & 0xff,
}

/** 取「左侧 4 字节」像素分量；行首（i<4）左邻不存在取 0 */
const leftAt = (row, i) => (i >= 4 ? row[i - 4] : 0)

/**
 * 单行 filter 还原（原地）：current 是本行还原结果，处理完充当下一行的 previousRow。
 *
 * @param {Uint8Array} row 本行压缩字节（原地改写为还原结果）
 * @param {Uint8Array} previousRow 上一行还原结果
 * @param {number} filterType PNG filter 类型（0-4）
 * @returns {Uint8Array} row 本身
 */
function unfilterRow(row, previousRow, filterType) {
  const restore = PNG_FILTERS[filterType]
  if (restore === undefined) {
    throw new Error(`unsupported PNG filter type ${filterType} (valid: 0-4)`)
  }
  for (let i = 0; i < row.length; i++) {
    row[i] = restore(row[i], leftAt(row, i), previousRow[i], leftAt(previousRow, i))
  }
  return row
}

/**
 * 全图 filter 还原（PNG 逐行依赖：每行还原依赖上一行）。
 *
 * @returns {Uint8Array} RGBA 像素（顶行在前）
 */
function unfilterRows(raw, width, height) {
  const bytesPerRow = width * 4
  const pixels = new Uint8Array(width * height * 4)
  let previousRow = new Uint8Array(bytesPerRow)
  let cursor = 0
  for (let y = 0; y < height; y++) {
    const filterType = raw[cursor]
    cursor += 1
    const current = unfilterRow(raw.subarray(cursor, cursor + bytesPerRow), previousRow, filterType)
    cursor += bytesPerRow
    pixels.set(current, y * bytesPerRow)
    previousRow = current
  }
  return pixels
}

/**
 * @param {Buffer} data PNG 文件字节
 * @returns {{ width: number, height: number, pixels: Uint8Array }} RGBA 顶行在前的像素数组
 */
function decodePng(data) {
  assertPngSignature(data)
  const header = parsePngChunks(data)
  assertPngFormat(header)
  return {
    width: header.width,
    height: header.height,
    pixels: unfilterRows(inflateSync(header.idat), header.width, header.height),
  }
}

// ── premultiplied alpha 面积加权缩放 ────────────────────────────────

/** 单个源像素按权重累入加权桶（premultiplied：RGB 先乘 alpha 再加权） */
function accumulateCell(src, sw, sy, sx, cellWeight, acc) {
  const i = (sy * sw + sx) * 4
  const alpha = src[i + 3]
  acc.weight += cellWeight
  acc.alpha += alpha * cellWeight
  acc.r += src[i] * alpha * cellWeight
  acc.g += src[i + 1] * alpha * cellWeight
  acc.b += src[i + 2] * alpha * cellWeight
}

/** 目标像素覆盖到的源图单行：对每个源像素按列权重累加 */
function accumulateRow(src, sw, sy, x0, x1, y0, y1, rowWeight, acc) {
  const xEnd = Math.min(Math.ceil(x1), sw)
  for (let sx = Math.floor(x0); sx < xEnd; sx++) {
    accumulateCell(src, sw, sy, sx, rowWeight * (Math.min(x1, sx + 1) - Math.max(x0, sx)), acc)
  }
}

/**
 * 目标像素对应的源图覆盖区域的加权累计。
 * 循环边界内 cellWeight 恒 > 0（sy < ceil(y1) 保证 sy < y1，floor(y0) 行覆盖
 * [y0, sy+1) 非空），无需零权重剪枝。
 */
function sampleArea(src, sw, sh, x0, x1, y0, y1) {
  const acc = { weight: 0, alpha: 0, r: 0, g: 0, b: 0 }
  const yEnd = Math.min(Math.ceil(y1), sh)
  for (let sy = Math.floor(y0); sy < yEnd; sy++) {
    const rowWeight = Math.min(y1, sy + 1) - Math.max(y0, sy)
    accumulateRow(src, sw, sy, x0, x1, y0, y1, rowWeight, acc)
  }
  return acc
}

/** 加权结果写回目标像素；全透明覆盖保持透明黑（避免 premultiply 反解除零，Buffer 初值即 0） */
function writeAveragedPixel(out, offset, acc) {
  if (acc.alpha === 0) return
  out[offset] = Math.round(acc.r / acc.alpha)
  out[offset + 1] = Math.round(acc.g / acc.alpha)
  out[offset + 2] = Math.round(acc.b / acc.alpha)
  out[offset + 3] = Math.round(acc.alpha / acc.weight)
}

/**
 * 任意倍率缩小 RGBA 图（面积加权 + premultiplied 反解）。
 * 全透明覆盖区域输出透明黑。
 *
 * @param {Uint8Array} src 源像素（RGBA）
 * @param {number} sw 源宽
 * @param {number} sh 源高
 * @param {number} tw 目标宽
 * @param {number} th 目标高
 * @returns {Uint8Array} 目标像素（RGBA）
 */
function resizeRgba(src, sw, sh, tw, th) {
  const out = new Uint8Array(tw * th * 4)
  for (let ty = 0; ty < th; ty++) {
    const y0 = (ty * sh) / th
    const y1 = ((ty + 1) * sh) / th
    for (let tx = 0; tx < tw; tx++) {
      const x0 = (tx * sw) / tw
      const x1 = ((tx + 1) * sw) / tw
      writeAveragedPixel(out, (ty * tw + tx) * 4, sampleArea(src, sw, sh, x0, x1, y0, y1))
    }
  }
  return out
}

// ── ICO BMP 编码（32bpp bottom-up + alpha 派生 AND mask）─────────────

/** BITMAPINFOHEADER：biHeight = 2*h（XOR + AND 两区），BI_RGB 无压缩 */
function writeBitmapInfoHeader(buffer, size, pixelDataBytes) {
  buffer.writeUInt32LE(40, 0)
  buffer.writeInt32LE(size, 4)
  buffer.writeInt32LE(size * 2, 8)
  buffer.writeUInt16LE(1, 12) // biPlanes
  buffer.writeUInt16LE(32, 14) // biBitCount
  buffer.writeUInt32LE(0, 16) // biCompression = BI_RGB
  buffer.writeUInt32LE(pixelDataBytes, 20)
}

/** XOR 区：bottom-up，RGBA → BGRA */
function writeXorPixels(buffer, pixels, size, xorRowBytes) {
  for (let y = 0; y < size; y++) {
    const sourceRow = (size - 1 - y) * size * 4
    const targetRow = 40 + y * xorRowBytes
    for (let x = 0; x < size; x++) {
      const s = sourceRow + x * 4
      const t = targetRow + x * 4
      buffer[t] = pixels[s + 2]
      buffer[t + 1] = pixels[s + 1]
      buffer[t + 2] = pixels[s]
      buffer[t + 3] = pixels[s + 3]
    }
  }
}

/** AND mask：bottom-up，alpha<128 → bit=1（透明）；行内 MSB 对应 x=0 */
function writeAndMask(buffer, pixels, size, maskRowBytes, maskStart) {
  for (let y = 0; y < size; y++) {
    const sourceRow = (size - 1 - y) * size * 4
    const rowStart = maskStart + y * maskRowBytes
    for (let x = 0; x < size; x++) {
      if (pixels[sourceRow + x * 4 + 3] < 128) {
        buffer[rowStart + (x >> 3)] |= 0x80 >> (x & 7)
      }
    }
  }
}

/**
 * 单尺寸编码为 ICO 内嵌 BMP（BITMAPINFOHEADER + XOR 区 + AND mask）。
 *
 * @param {Uint8Array} pixels RGBA 像素（顶行在前）
 * @param {number} size 边长（正方形）
 * @returns {Buffer}
 */
function encodeIcoImage(pixels, size) {
  const xorRowBytes = size * 4
  const maskRowBytes = ((size + 31) >> 5) << 2
  const maskAndXorBytes = xorRowBytes * size + maskRowBytes * size
  const buffer = Buffer.alloc(40 + maskAndXorBytes)
  writeBitmapInfoHeader(buffer, size, maskAndXorBytes)
  writeXorPixels(buffer, pixels, size, xorRowBytes)
  writeAndMask(buffer, pixels, size, maskRowBytes, 40 + xorRowBytes * size)
  return buffer
}

/** 组装完整 ico 文件字节 */
function buildIco(images) {
  const headerSize = 6 + images.length * 16
  const totalSize = headerSize + images.reduce((sum, img) => sum + img.data.length, 0)
  const buffer = Buffer.alloc(totalSize)
  buffer.writeUInt16LE(0, 0)
  buffer.writeUInt16LE(1, 2) // type = icon
  buffer.writeUInt16LE(images.length, 4)
  let offset = headerSize
  images.forEach((img, index) => {
    const entry = 6 + index * 16
    buffer.writeUInt8(img.size >= 256 ? 0 : img.size, entry) // 256 按规范写 0
    buffer.writeUInt8(img.size >= 256 ? 0 : img.size, entry + 1)
    buffer.writeUInt16LE(1, entry + 4) // planes
    buffer.writeUInt16LE(32, entry + 6) // bitCount
    buffer.writeUInt32LE(img.data.length, entry + 8)
    buffer.writeUInt32LE(offset, entry + 12)
    img.data.copy(buffer, offset)
    offset += img.data.length
  })
  return buffer
}

// ── 产物读回自检 ────────────────────────────────────────────────────

/**
 * 角落透明断言容差：小尺寸（16px）下面积缩放会把圆角抗锯齿像素混入角落
 * （实测 alpha≈10，4% 不透明度，视觉不可见），不是白底栅格化形态（alpha=255
 * 全底不透明）。阈值 32（12.5%）只拦事故形态，不误伤物理缩放残影。
 */
const CORNER_ALPHA_TOLERANCE = 32

/** 目录项边长：256 按规范写 0（读回对称还原）；宽高不一致 = 非方形，fail-fast */
function icoEntrySize(widthByte, heightByte, index) {
  const size = widthByte === 0 ? 256 : widthByte
  if ((heightByte === 0 ? 256 : heightByte) !== size) {
    throw new Error(`self-check: image ${index} is not square (${widthByte}/${heightByte})`)
  }
  return size
}

/** 图像四角（bottom-up 布局：文件内最后一行像素 = 顶行，第一行像素 = 底行）透明断言 */
function assertAllCornersTransparent(ico, size, dataOffset, rowBytes) {
  const topRowStart = dataOffset + 40 + rowBytes * (size - 1)
  const bottomRowStart = dataOffset + 40
  const corners = [0, size - 1].flatMap((x) => [
    ico[topRowStart + x * 4 + 3],
    ico[bottomRowStart + x * 4 + 3],
  ])
  if (corners.some((alpha) => alpha >= CORNER_ALPHA_TOLERANCE)) {
    throw new Error(`self-check: image ${size} corners opaque (alphas: ${corners.join(',')}, tolerance ${CORNER_ALPHA_TOLERANCE})`)
  }
}

/** 中心可见断言：全透明中心 = 源图损坏（角落断言拦不住的错图兜底） */
function assertIcoCenterVisible(ico, dataOffset, rowBytes, size) {
  const centerAlpha = ico[dataOffset + 40 + rowBytes * Math.floor(size / 2) + Math.floor(size / 2) * 4 + 3]
  if (centerAlpha === 0) {
    throw new Error(`self-check: image ${size} center is fully transparent, source artwork broken`)
  }
}

/** 单尺寸读回断言：bpp=32 + 四角透明 + 中心可见 */
function assertIcoImageSelfCheck(ico, index) {
  const entry = 6 + index * 16
  const size = icoEntrySize(ico.readUInt8(entry), ico.readUInt8(entry + 1), index)
  const bitCount = ico.readUInt16LE(entry + 6)
  if (bitCount !== 32) {
    throw new Error(`self-check: image ${size} has bpp=${bitCount}, expected 32`)
  }
  const dataOffset = ico.readUInt32LE(entry + 12)
  const rowBytes = size * 4
  assertAllCornersTransparent(ico, size, dataOffset, rowBytes)
  assertIcoCenterVisible(ico, dataOffset, rowBytes, size)
}

/**
 * 解析 ico 产物并断言：每尺寸 bpp=32、四角 alpha < {@link CORNER_ALPHA_TOLERANCE}、
 * 中心 alpha>0。
 *
 * @param {Buffer} ico ico 文件字节
 * @param {number[]} expectedSizes 期望覆盖的尺寸集
 */
function assertIcoCornersTransparent(ico, expectedSizes) {
  const count = ico.readUInt16LE(4)
  if (count !== expectedSizes.length) {
    throw new Error(`self-check: image count ${count} != expected ${expectedSizes.length}`)
  }
  for (let index = 0; index < count; index++) {
    assertIcoImageSelfCheck(ico, index)
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────

/**
 * --check 模式收尾：与仓库已提交 icon.ico 字节比对，不一致 / 缺失 exit 非 0，
 * 全程不写盘（闸门只判定，不修复——修复动作是重跑生成并提交产物）。
 *
 * @param {Buffer} expected 从当前源图重算的期望 ico 字节
 */
function checkCommittedIco(expected) {
  let committed
  try {
    committed = readFileSync(TARGET_ICO)
  } catch {
    console.error(`[generate-ico] --check failed: ${TARGET_ICO} missing (run "pnpm generate:ico" and commit the artifact)`)
    process.exit(1)
  }
  if (!committed.equals(expected)) {
    console.error(`[generate-ico] --check failed: committed icon.ico (${committed.length} bytes) differs from rebuilt expectation (${expected.length} bytes)`)
    console.error('[generate-ico] icon-1024.png changed without regenerating icon.ico — run "pnpm generate:ico" and commit both files')
    process.exit(1)
  }
  console.log(`[generate-ico] --check passed: icon.ico in sync with icon-1024.png (${expected.length} bytes)`)
}

const source = decodePng(readFileSync(SOURCE_PNG))

function alphaAtRoot(x, y) {
  return source.pixels[(y * source.width + x) * 4 + 3]
}
const sourceCorners = [alphaAtRoot(0, 0), alphaAtRoot(source.width - 1, 0), alphaAtRoot(0, source.height - 1), alphaAtRoot(source.width - 1, source.height - 1)]
if (sourceCorners.some((alpha) => alpha !== 0)) {
  throw new Error(`source PNG corners not transparent (alphas: ${sourceCorners.join(', ')}) — wrong artwork?`)
}

const images = SIZES.map((size) => {
  const resized = resizeRgba(source.pixels, source.width, source.height, size, size)
  return { size, data: encodeIcoImage(resized, size) }
})
const ico = buildIco(images)

// 断言在写盘前执行：产物不合格不落盘，旧文件保持原样
assertIcoCornersTransparent(ico, SIZES)

if (CHECK_MODE) {
  checkCommittedIco(ico)
  process.exit(0)
}

writeFileSync(TARGET_ICO, ico)
console.log(`[generate-ico] wrote ${TARGET_ICO} (${ico.length} bytes, sizes: ${SIZES.join('/')})`)
console.log(`[generate-ico] self-check passed: all corners transparent (tolerance ${CORNER_ALPHA_TOLERANCE}), bpp=32`)
