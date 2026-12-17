import { BLOCK_BEGIN, BLOCK_END, countMarkerLikeText } from './block.ts'

export const MAX_SOUL_BYTES = 1024 * 1024

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const BOM = new Uint8Array([0xef, 0xbb, 0xbf])
const BEGIN_BYTES = encoder.encode(BLOCK_BEGIN)
const END_BYTES = encoder.encode(BLOCK_END)
const BAD_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

export type SoulStatus = 'add' | 'replace' | 'same' | 'skip'

export interface SoulPlan {
  status: SoulStatus
  reason?: string
  nextBytes?: Uint8Array
}

export interface SoulTextResult {
  ok: boolean
  text?: string
  reason?: string
}

export function validateSoulBytes(bytes: Uint8Array): SoulTextResult {
  if (bytes.length > MAX_SOUL_BYTES) {
    return { ok: false, reason: 'SOUL.md 过大' }
  }
  for (const byte of bytes) {
    if (byte === 0) {
      return { ok: false, reason: 'SOUL.md 不是正常中文文本' }
    }
  }
  let text: string
  try {
    text = decoder.decode(bytes)
  } catch {
    return { ok: false, reason: 'SOUL.md 不是正常中文文本' }
  }
  if (BAD_CONTROL.test(text)) {
    return { ok: false, reason: 'SOUL.md 不是正常中文文本' }
  }
  return { ok: true, text }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sliceEquals(bytes: Uint8Array, start: number, expected: Uint8Array): boolean {
  if (start < 0 || start + expected.length > bytes.length) return false
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[start + i] !== expected[i]) return false
  }
  return true
}

function hasBom(bytes: Uint8Array): boolean {
  return bytes.length >= BOM.length && sliceEquals(bytes, 0, BOM)
}

interface LineSpan {
  start: number
  end: number
}

type MarkerInspection =
  | { kind: 'none' }
  | { kind: 'malformed'; reason: string }
  | {
      kind: 'paired'
      beginStart: number
      beginEnd: number
      endStart: number
      endEnd: number
    }

function inspectMarkers(bytes: Uint8Array, text: string): MarkerInspection {
  const beginLines: LineSpan[] = []
  const endLines: LineSpan[] = []
  const bom = hasBom(bytes)
  let position = 0
  let firstLine = true
  while (position <= bytes.length) {
    let lineEnd = position
    while (lineEnd < bytes.length && bytes[lineEnd] !== 0x0a) lineEnd += 1
    let contentStart = position
    if (firstLine && bom && contentStart === 0) contentStart = BOM.length
    let contentEnd = lineEnd
    if (contentEnd > contentStart && bytes[contentEnd - 1] === 0x0d) contentEnd -= 1
    const length = contentEnd - contentStart
    if (length === BEGIN_BYTES.length && sliceEquals(bytes, contentStart, BEGIN_BYTES)) {
      beginLines.push({ start: contentStart, end: contentEnd })
    } else if (length === END_BYTES.length && sliceEquals(bytes, contentStart, END_BYTES)) {
      endLines.push({ start: contentStart, end: contentEnd })
    }
    firstLine = false
    if (lineEnd >= bytes.length) break
    position = lineEnd + 1
    if (position > bytes.length) break
  }

  const approximateCount = countMarkerLikeText(text)
  const exactCount = beginLines.length + endLines.length

  if (approximateCount === 0 && exactCount === 0) {
    return { kind: 'none' }
  }
  if (approximateCount !== exactCount) {
    return {
      kind: 'malformed',
      reason: 'SOUL.md 中的标记写法不完整、近似或带有额外文字',
    }
  }
  if (exactCount === 0) {
    return { kind: 'none' }
  }
  if (beginLines.length > 1 || endLines.length > 1) {
    return { kind: 'malformed', reason: 'SOUL.md 中出现多对或重复的标记' }
  }
  if (beginLines.length !== endLines.length) {
    return { kind: 'malformed', reason: 'SOUL.md 中只有一半标记' }
  }
  const begin = beginLines[0]
  const end = endLines[0]
  if (begin.start > end.start) {
    return { kind: 'malformed', reason: 'SOUL.md 中的标记顺序颠倒' }
  }
  return {
    kind: 'paired',
    beginStart: begin.start,
    beginEnd: begin.end,
    endStart: end.start,
    endEnd: end.end,
  }
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const result = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

export function planSoulChange(bytes: Uint8Array, block: string): SoulPlan {
  const validation = validateSoulBytes(bytes)
  if (!validation.ok) {
    return { status: 'skip', reason: validation.reason }
  }
  const markers = inspectMarkers(bytes, validation.text ?? '')
  if (markers.kind === 'malformed') {
    return { status: 'skip', reason: markers.reason }
  }
  const blockBytes = encoder.encode(block)
  if (markers.kind === 'none') {
    if (bytes.length === 0 || (hasBom(bytes) && bytes.length === BOM.length)) {
      return { status: 'add', nextBytes: concatBytes(bytes, blockBytes) }
    }
    if (bytes[bytes.length - 1] === 0x0a) {
      return { status: 'add', nextBytes: concatBytes(bytes, blockBytes) }
    }
    return {
      status: 'add',
      nextBytes: concatBytes(bytes, new Uint8Array([0x0a]), blockBytes),
    }
  }
  const existing = bytes.subarray(markers.beginStart, markers.endEnd)
  if (bytesEqual(existing, blockBytes)) {
    return { status: 'same' }
  }
  return {
    status: 'replace',
    nextBytes: concatBytes(
      bytes.subarray(0, markers.beginStart),
      blockBytes,
      bytes.subarray(markers.endEnd),
    ),
  }
}
