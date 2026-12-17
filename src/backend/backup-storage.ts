import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

// Limits enforced by Orca's own plugin storage (plugin data store, JSON file):
// one value (JSON.stringify(value)) may be at most 256 KiB and the whole
// pretty-printed storage file may be at most 5 MiB, with at most 1024 keys.
export const STORAGE_VALUE_LIMIT_BYTES = 256 * 1024
export const STORAGE_TOTAL_LIMIT_BYTES = 5 * 1024 * 1024
export const STORAGE_KEY_LIMIT = 1024

// Keep room for the manuscript, current preview and future batch metadata so
// backup bookkeeping never prevents ordinary plugin operations.
export const BACKUP_RESERVE_BYTES = 512 * 1024
export const BACKUP_TOTAL_BUDGET_BYTES =
  STORAGE_TOTAL_LIMIT_BYTES - BACKUP_RESERVE_BYTES
export const BACKUP_KEY_BUDGET = STORAGE_KEY_LIMIT - 16

// Content-defined chunking keeps boundaries stable when a rule block inside a
// large SOUL.md changes length. 8 KiB minimum means a full 5 MiB store always
// stays well below the 1024-key limit even for incompressible data.
export const CHUNK_MIN_BYTES = 8 * 1024
export const CHUNK_MAX_BYTES = 24 * 1024
const CHUNK_BOUNDARY_MASK = 0xfff

const GEAR = new Uint32Array(256)
{
  let seed = 0x9e3779b9
  for (let index = 0; index < GEAR.length; index += 1) {
    seed = (Math.imul(seed, 0x85ebca6b) + 0x165667b1) >>> 0
    GEAR[index] = seed
  }
}

export const BACKUP_KEY_PREFIX = 'botRules.backup.'
export const CHUNK_KEY_PREFIX = 'botRules.chunk.'

export interface BackupStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export interface BackupChunkRef {
  key: string
  hash: string
  length: number
}

export interface BackupChunkResource {
  key: string
  size: number
}

export interface BackupDescriptor {
  v: 2
  chunks: BackupChunkResource[]
}

export interface ChunkRecord {
  v: 2
  sha256: string
  enc: 'r' | 'd'
  data: string
}

export interface BackupManifest {
  v: 2
  batchId: string
  botId: string
  folder: string
  botName: string
  createdAt: number
  sha256: string
  length: number
  chunks: BackupChunkRef[]
}

export interface PlannedChunk {
  key: string
  hash: string
  length: number
  record: ChunkRecord
  jsonBytes: number
  entryBytes: number
}

export interface BackupPlan {
  hash: string
  length: number
  refs: BackupChunkRef[]
  unique: PlannedChunk[]
}

export interface BuiltManifest {
  key: string
  record: BackupManifest
  jsonBytes: number
  entryBytes: number
}

export interface BackupCapacityResult {
  fits: boolean
  totalBytes: number
  keyCount: number
  totalBudget: number
  keyBudget: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex')
}

export function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value)
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8')
}

export function prettyDepthOneByteLength(value: unknown): number {
  const serialized = JSON.stringify(value, null, 2)
  if (serialized === undefined) return 4
  return Buffer.byteLength(serialized.replace(/\n/g, '\n  '), 'utf8')
}

// Exact size of one top-level entry in JSON.stringify(object, null, 2),
// including its two-space indentation, key, colon and nested indentation.
export function serializedEntryBytes(key: string, value: unknown): number {
  return (
    2 +
    Buffer.byteLength(JSON.stringify(key), 'utf8') +
    2 +
    prettyDepthOneByteLength(value)
  )
}

// For n entries at the top level, JSON.stringify(object, null, 2) is
// sum(entry bytes) + 2*n + 2 bytes (including braces and newlines).
export function serializedObjectBytes(
  entries: ReadonlyMap<string, number>,
): { bytes: number; keys: number } {
  let bytes = 2
  for (const size of entries.values()) bytes += size
  bytes += entries.size * 2
  return { bytes, keys: entries.size }
}

export function chunkKeyFor(hash: string): string {
  return `${CHUNK_KEY_PREFIX}${hash}`
}

export function backupKeyFor(batchId: string, index: number): string {
  return `${BACKUP_KEY_PREFIX}${batchId}.${index}`
}

export function splitBackupChunks(bytes: Uint8Array): Uint8Array[] {
  if (bytes.length === 0) return []
  const chunks: Uint8Array[] = []
  let start = 0
  while (start < bytes.length) {
    let end = Math.min(bytes.length, start + CHUNK_MAX_BYTES)
    if (end - start > CHUNK_MIN_BYTES) {
      let hash = 0
      let cut = -1
      for (let index = start; index < end; index += 1) {
        hash = ((hash << 1) + GEAR[bytes[index]]) >>> 0
        if (
          index - start + 1 >= CHUNK_MIN_BYTES &&
          (hash & CHUNK_BOUNDARY_MASK) === 0
        ) {
          cut = index + 1
          break
        }
      }
      if (cut > start) end = cut
    }
    chunks.push(bytes.subarray(start, end))
    start = end
  }
  return chunks
}

export function encodeChunkRecord(raw: Uint8Array): {
  record: ChunkRecord
  jsonBytes: number
  entryBytes: number
  hash: string
  key: string
} {
  const hash = sha256Hex(raw)
  const key = chunkKeyFor(hash)
  const deflated = deflateRawSync(Buffer.from(raw))
  const useDeflate = deflated.length < raw.length
  const data = (useDeflate ? deflated : Buffer.from(raw)).toString('base64')
  const record: ChunkRecord = {
    v: 2,
    sha256: hash,
    enc: useDeflate ? 'd' : 'r',
    data,
  }
  return {
    record,
    jsonBytes: jsonByteLength(record),
    entryBytes: serializedEntryBytes(key, record),
    hash,
    key,
  }
}

export function planBackup(bytes: Uint8Array): BackupPlan {
  const hash = sha256Hex(bytes)
  const rawChunks = splitBackupChunks(bytes)
  const refs: BackupChunkRef[] = []
  const unique = new Map<string, PlannedChunk>()
  for (const raw of rawChunks) {
    const encoded = encodeChunkRecord(raw)
    refs.push({
      key: encoded.key,
      hash: encoded.hash,
      length: raw.length,
    })
    if (!unique.has(encoded.key)) {
      unique.set(encoded.key, {
        key: encoded.key,
        hash: encoded.hash,
        length: raw.length,
        record: encoded.record,
        jsonBytes: encoded.jsonBytes,
        entryBytes: encoded.entryBytes,
      })
    }
  }
  return {
    hash,
    length: bytes.length,
    refs,
    unique: [...unique.values()],
  }
}

export function backupDescriptorOf(plan: BackupPlan): BackupDescriptor {
  return {
    v: 2,
    chunks: plan.unique.map((chunk) => ({
      key: chunk.key,
      size: chunk.entryBytes,
    })),
  }
}

export function buildBackupManifest(input: {
  batchId: string
  index: number
  botId: string
  folder: string
  botName: string
  createdAt: number
  plan: BackupPlan
}): BuiltManifest {
  const key = backupKeyFor(input.batchId, input.index)
  const record: BackupManifest = {
    v: 2,
    batchId: input.batchId,
    botId: input.botId,
    folder: input.folder,
    botName: input.botName,
    createdAt: input.createdAt,
    sha256: input.plan.hash,
    length: input.plan.length,
    chunks: input.plan.refs,
  }
  return {
    key,
    record,
    jsonBytes: jsonByteLength(record),
    entryBytes: serializedEntryBytes(key, record),
  }
}

export function backupValueFitsLimits(value: {
  jsonBytes: number
}): boolean {
  return value.jsonBytes <= STORAGE_VALUE_LIMIT_BYTES
}

export async function readBackup(
  storage: Pick<BackupStorage, 'get'>,
  entry: { backupKey: string; beforeHash: string; beforeSize: number },
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: 'read' | 'corrupt' }
> {
  let raw: unknown
  try {
    raw = await storage.get(entry.backupKey)
  } catch {
    return { ok: false, kind: 'read' }
  }
  if (!isRecord(raw)) return { ok: false, kind: 'corrupt' }

  if (typeof raw.bytesBase64 === 'string' && typeof raw.sha256 === 'string') {
    try {
      const bytes = new Uint8Array(Buffer.from(raw.bytesBase64, 'base64'))
      if (
        raw.sha256 !== entry.beforeHash ||
        sha256Hex(bytes) !== entry.beforeHash
      ) {
        return { ok: false, kind: 'corrupt' }
      }
      return { ok: true, bytes }
    } catch {
      return { ok: false, kind: 'corrupt' }
    }
  }

  if (
    raw.v !== 2 ||
    raw.sha256 !== entry.beforeHash ||
    raw.length !== entry.beforeSize ||
    !Array.isArray(raw.chunks)
  ) {
    return { ok: false, kind: 'corrupt' }
  }

  const parts: Uint8Array[] = []
  for (const ref of raw.chunks) {
    if (
      !isRecord(ref) ||
      typeof ref.key !== 'string' ||
      typeof ref.hash !== 'string' ||
      typeof ref.length !== 'number' ||
      !Number.isInteger(ref.length) ||
      ref.length < 0 ||
      ref.key !== chunkKeyFor(ref.hash)
    ) {
      return { ok: false, kind: 'corrupt' }
    }
    let chunkRaw: unknown
    try {
      chunkRaw = await storage.get(ref.key)
    } catch {
      return { ok: false, kind: 'read' }
    }
    if (
      !isRecord(chunkRaw) ||
      chunkRaw.v !== 2 ||
      chunkRaw.sha256 !== ref.hash ||
      (chunkRaw.enc !== 'r' && chunkRaw.enc !== 'd') ||
      typeof chunkRaw.data !== 'string'
    ) {
      return { ok: false, kind: 'corrupt' }
    }
    let bytes: Uint8Array
    try {
      const stored = Buffer.from(chunkRaw.data, 'base64')
      if (chunkRaw.enc === 'd') {
        bytes = new Uint8Array(inflateRawSync(stored))
      } else {
        bytes = new Uint8Array(stored)
      }
    } catch {
      return { ok: false, kind: 'corrupt' }
    }
    if (bytes.length !== ref.length || sha256Hex(bytes) !== ref.hash) {
      return { ok: false, kind: 'corrupt' }
    }
    parts.push(bytes)
  }

  let total = 0
  for (const part of parts) total += part.length
  if (total !== raw.length) return { ok: false, kind: 'corrupt' }
  const all = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    all.set(part, offset)
    offset += part.length
  }
  if (sha256Hex(all) !== raw.sha256) return { ok: false, kind: 'corrupt' }
  return { ok: true, bytes: all }
}

export function backupResourceKeysFromEntries(
  entries: readonly unknown[],
): Set<string> {
  const keys = new Set<string>()
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (typeof entry.backupKey === 'string') keys.add(entry.backupKey)
    if (isRecord(entry.backup) && Array.isArray(entry.backup.chunks)) {
      for (const chunk of entry.backup.chunks) {
        if (isRecord(chunk) && typeof chunk.key === 'string') {
          keys.add(chunk.key)
        }
      }
    }
  }
  return keys
}

export function backupResourceKeysFromBatches(
  batches: readonly unknown[],
): Set<string> {
  const entries: unknown[] = []
  for (const batch of batches) {
    if (!isRecord(batch) || batch.undone === true) continue
    if (!Array.isArray(batch.entries)) continue
    for (const entry of batch.entries) entries.push(entry)
  }
  return backupResourceKeysFromEntries(entries)
}

export async function collectBackupResources(
  storage: Pick<BackupStorage, 'get'>,
  batches: readonly unknown[],
): Promise<Map<string, number>> {
  const resources = new Map<string, number>()
  for (const batch of batches) {
    if (!isRecord(batch) || batch.undone === true) continue
    if (!Array.isArray(batch.entries)) continue
    for (const entry of batch.entries) {
      if (!isRecord(entry)) continue
      if (typeof entry.backupKey === 'string') {
        let size: number | undefined
        if (
          typeof entry.backupSize === 'number' &&
          Number.isFinite(entry.backupSize) &&
          entry.backupSize >= 0
        ) {
          size = entry.backupSize
        } else {
          let raw: unknown
          try {
            raw = await storage.get(entry.backupKey)
          } catch {
            raw = null
          }
          if (raw !== null && raw !== undefined) {
            try {
              size = serializedEntryBytes(entry.backupKey, raw)
            } catch {
              size = undefined
            }
          }
          if (
            size === undefined &&
            typeof entry.beforeSize === 'number' &&
            Number.isFinite(entry.beforeSize) &&
            entry.beforeSize >= 0
          ) {
            const base64Length = Math.ceil(entry.beforeSize / 3) * 4
            size =
              serializedEntryBytes(entry.backupKey, {
                bytesBase64: 'A'.repeat(base64Length),
                sha256: '0'.repeat(64),
              }) + 512
          }
        }
        if (size !== undefined) resources.set(entry.backupKey, size)
      }
      if (isRecord(entry.backup) && Array.isArray(entry.backup.chunks)) {
        for (const chunk of entry.backup.chunks) {
          if (
            isRecord(chunk) &&
            typeof chunk.key === 'string' &&
            typeof chunk.size === 'number' &&
            Number.isFinite(chunk.size) &&
            chunk.size >= 0
          ) {
            const previous = resources.get(chunk.key)
            if (previous === undefined || chunk.size > previous) {
              resources.set(chunk.key, chunk.size)
            }
          }
        }
      }
    }
  }
  return resources
}

export async function backupCapacity(
  storage: Pick<BackupStorage, 'get'>,
  manuscriptValue: unknown,
  batches: readonly unknown[],
  keys: { manuscript: string; batches: string },
): Promise<BackupCapacityResult> {
  const resources = await collectBackupResources(storage, batches)
  resources.set(
    keys.manuscript,
    serializedEntryBytes(keys.manuscript, manuscriptValue),
  )
  resources.set(
    keys.batches,
    serializedEntryBytes(keys.batches, { version: 1, batches }),
  )
  const { bytes, keys: keyCount } = serializedObjectBytes(resources)
  return {
    fits:
      bytes <= BACKUP_TOTAL_BUDGET_BYTES && keyCount <= BACKUP_KEY_BUDGET,
    totalBytes: bytes,
    keyCount,
    totalBudget: BACKUP_TOTAL_BUDGET_BYTES,
    keyBudget: BACKUP_KEY_BUDGET,
  }
}
