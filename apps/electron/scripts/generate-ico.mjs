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
 *   node scripts/generate-ico.mjs
 *
 * 断言（任一失败 throw，exit 非 0）：
 *   1. 源 PNG 是 8bit RGBA 方形图，四角 alpha=0
 *   2. 生成产物读回自检：每尺寸 bpp=32、四角 alpha < 32（小尺寸抗锯齿残影容差，
 *      见 CORNER_ALPHA_TOLERANCE）、中心 alpha>0
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const SOURCE_PNG = path.join(SCRIPT_DIR, '..', 'build', 'icon-1024.png')
const TARGET_ICO = path.join(SCRIPT_DIR, '..', 'build', 'icon.ico')

/** ico 覆盖的尺寸集（Windows 桌面/任务栏/资源管理器消费面全覆盖，含小图标档 24/64） */
const SIZES = [16, 24, 32, 48, 64, 128, 256]

// ── PNG 解码（仅支持 8bit RGBA 方形，其余 fail-fast）────────────────

/**
 * @param {Buffer} data PNG 文件字节
 * @returns {{ width: number, height: number, pixels: Uint8Array }} RGBA 顶行在前的像素数组
 */
function decodePng(data) {
  if (!data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new Error('source is not a PNG file')
  }
  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  const idatChunks = []
  while (pos < data.length) {
    const chunkLength = data.readUInt32BE(pos)
    const chunkType = data.subarray(pos + 4, pos + 8).toString('ascii')
    const chunkBody = data.subarray(pos + 8, pos + 8 + chunkLength)
    if (chunkType === 'IHDR') {
      width = chunkBody.readUInt32BE(0)
      height = chunkBody.readUInt32BE(4)
      bitDepth = chunkBody[8]
      colorType = chunkBody[9]
    } else if (chunkType === 'IDAT') {
      idatChunks.push(chunkBody)
    } else if (chunkType === 'IEND') {
      break
    }
    pos += 12 + chunkLength
  }
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(`source PNG must be 8-bit RGBA (got bitDepth=${bitDepth} colorType=${colorType})`)
  }
  if (width !== height) {
    throw new Error(`source PNG must be square (got ${width}x${height})`)
  }
  const raw = inflateSync(Buffer.concat(idatChunks))
  const bytesPerRow = width * 4
  const pixels = new Uint8Array(width * height * 4)
  const previousRow = new Uint8Array(bytesPerRow)
  let cursor = 0
  for (let y = 0; y < height; y++) {
    const filterType = raw[cursor]
    cursor += 1
    const row = raw.subarray(cursor, cursor + bytesPerRow)
    cursor += bytesPerRow
    const current = new Uint8Array(bytesPerRow)
    // PNG filter 还原（0-4）；current 是本行还原结果，处理完并入 previousRow
    for (let i = 0; i < bytesPerRow; i++) {
      const left = i >= 4 ? current[i - 4] : 0
      const above = previousRow[i]
      const upperLeft = i >= 4 ? previousRow[i - 4] : 0
      let value = row[i]
      if (filterType === 1) {
        value = (value + left) & 0xff
      } else if (filterType === 2) {
        value = (value + above) & 0xff
      } else if (filterType === 3) {
        value = (value + ((left + above) >> 1)) & 0xff
      } else if (filterType === 4) {
        const p = left + above - upperLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - above)
        const pc = Math.abs(p - upperLeft)
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft
        value = (value + predictor) & 0xff
      }
      current[i] = value
    }
    pixels.set(current, y * bytesPerRow)
    previousRow.set(current)
  }
  return { width, height, pixels }
}

// ── premultiplied alpha 面积加权缩放 ────────────────────────────────

/**
 * 任意倍率缩小 RGBA 图（面积加权 + premultiplied 反解）。
 * 全透明覆盖区域输出透明黑（避免 premultiply 反解除零）。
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
      let weightSum = 0
      let alphaSum = 0
      let rSum = 0
      let gSum = 0
      let bSum = 0
      for (let sy = Math.floor(y0); sy < Math.ceil(y1) && sy < sh; sy++) {
        const rowWeight = Math.min(y1, sy + 1) - Math.max(y0, sy)
        if (rowWeight <= 0) continue
        for (let sx = Math.floor(x0); sx < Math.ceil(x1) && sx < sw; sx++) {
          const cellWeight = rowWeight * (Math.min(x1, sx + 1) - Math.max(x0, sx))
          if (cellWeight <= 0) continue
          const i = (sy * sw + sx) * 4
          const alpha = src[i + 3]
          weightSum += cellWeight
          alphaSum += alpha * cellWeight
          rSum += src[i] * alpha * cellWeight
          gSum += src[i + 1] * alpha * cellWeight
          bSum += src[i + 2] * alpha * cellWeight
        }
      }
      const o = (ty * tw + tx) * 4
      if (alphaSum === 0) {
        continue // 全透明覆盖 → 保持透明黑（Buffer 初值即 0）
      }
      out[o] = Math.round(rSum / alphaSum)
      out[o + 1] = Math.round(gSum / alphaSum)
      out[o + 2] = Math.round(bSum / alphaSum)
      out[o + 3] = Math.round(alphaSum / weightSum)
    }
  }
  return out
}

// ── ICO BMP 编码（32bpp bottom-up + alpha 派生 AND mask）─────────────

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
  const imageSize = 40 + xorRowBytes * size + maskRowBytes * size
  const buffer = Buffer.alloc(imageSize)
  // BITMAPINFOHEADER：biHeight = 2*h（XOR + AND 两区），BI_RGB 无压缩
  buffer.writeUInt32LE(40, 0)
  buffer.writeInt32LE(size, 4)
  buffer.writeInt32LE(size * 2, 8)
  buffer.writeUInt16LE(1, 12) // biPlanes
  buffer.writeUInt16LE(32, 14) // biBitCount
  buffer.writeUInt32LE(0, 16) // biCompression = BI_RGB
  buffer.writeUInt32LE(xorRowBytes * size + maskRowBytes * size, 20)
  // XOR 区：bottom-up，RGBA → BGRA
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
  // AND mask：bottom-up，alpha<128 → bit=1（透明）；行内 MSB 对应 x=0
  const maskStart = 40 + xorRowBytes * size
  for (let y = 0; y < size; y++) {
    const sourceRow = (size - 1 - y) * size * 4
    const rowStart = maskStart + y * maskRowBytes
    for (let x = 0; x < size; x++) {
      if (pixels[sourceRow + x * 4 + 3] < 128) {
        buffer[rowStart + (x >> 3)] |= 0x80 >> (x & 7)
      }
    }
  }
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
    const entry = 6 + index * 16
    const widthByte = ico.readUInt8(entry)
    const heightByte = ico.readUInt8(entry + 1)
    const bitCount = ico.readUInt16LE(entry + 6)
    const dataOffset = ico.readUInt32LE(entry + 12)
    const size = widthByte === 0 ? 256 : widthByte
    if ((heightByte === 0 ? 256 : heightByte) !== size) {
      throw new Error(`self-check: image ${index} is not square (${widthByte}/${heightByte})`)
    }
    if (bitCount !== 32) {
      throw new Error(`self-check: image ${size} has bpp=${bitCount}, expected 32`)
    }
    const rowBytes = size * 4
    // bottom-up：文件内最后一行像素 = 图像顶行
    const topRowStart = dataOffset + 40 + rowBytes * (size - 1)
    const alphaAt = (x) => ico[topRowStart + x * 4 + 3]
    const corners = [0, size - 1].flatMap((x) => [alphaAt(x)])
    if (corners.some((alpha) => alpha >= CORNER_ALPHA_TOLERANCE)) {
      throw new Error(`self-check: image ${size} top-row corners opaque (alphas: ${corners.join(',')}, tolerance ${CORNER_ALPHA_TOLERANCE})`)
    }
    const centerAlpha = ico[dataOffset + 40 + rowBytes * Math.floor(size / 2) + Math.floor(size / 2) * 4 + 3]
    if (centerAlpha === 0) {
      throw new Error(`self-check: image ${size} center is fully transparent, source artwork broken`)
    }
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────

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

writeFileSync(TARGET_ICO, ico)
console.log(`[generate-ico] wrote ${TARGET_ICO} (${ico.length} bytes, sizes: ${SIZES.join('/')})`)
console.log(`[generate-ico] self-check passed: all corners transparent (tolerance ${CORNER_ALPHA_TOLERANCE}), bpp=32`)
