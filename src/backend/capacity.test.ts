import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createBackend } from './backend.ts'
import {
  BACKUP_RESERVE_BYTES,
  BACKUP_TOTAL_BUDGET_BYTES,
  STORAGE_KEY_LIMIT,
  STORAGE_TOTAL_LIMIT_BYTES,
  STORAGE_VALUE_LIMIT_BYTES,
  backupKeyFor,
  backupResourceKeysFromBatches,
  buildBackupManifest,
  planBackup,
  readBackup,
  serializedEntryBytes,
  serializedObjectBytes,
} from './backup-storage.ts'
import {
  createTempEnv,
  readBytes,
  snapshotTree,
  writeBot,
  type TempEnv,
} from './test-helpers.ts'

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

// Mirrors the JSON file plugin data store in Orca 1.4.310:
// a value's compact JSON must be <= 256 KiB, the pretty-printed storage
// object must be <= 5 MiB, and the object may hold at most 1024 keys.
class LimitedStorage {
  readonly map = new Map<string, unknown>()
  readonly sizes = new Map<string, number>()
  readonly valueLimit = STORAGE_VALUE_LIMIT_BYTES
  readonly totalLimit = STORAGE_TOTAL_LIMIT_BYTES
  readonly keyLimit = STORAGE_KEY_LIMIT
  maxValueBytes = 0
  maxTotalBytes = 0
  maxKeys = 0
  setCalls = 0
  overflowed = false
  failSetWhen?: (key: string, value: unknown) => boolean
  failDeleteWhen?: (key: string) => boolean

  totalBytes(): number {
    return serializedObjectBytes(this.sizes).bytes
  }

  actualTotalBytes(): number {
    return Buffer.byteLength(
      JSON.stringify(Object.fromEntries(this.map), null, 2),
      'utf8',
    )
  }

  async get(key: string): Promise<unknown> {
    if (this.totalBytes() > this.totalLimit) {
      this.overflowed = true
      return null
    }
    return this.map.has(key) ? cloneJson(this.map.get(key)) : null
  }

  async set(key: string, value: unknown): Promise<void> {
    const compact = JSON.stringify(value)
    if (compact === undefined) throw new Error('value is not JSON-serializable')
    const valueBytes = Buffer.byteLength(compact, 'utf8')
    this.maxValueBytes = Math.max(this.maxValueBytes, valueBytes)
    if (valueBytes > this.valueLimit) {
      throw new Error(`value exceeds ${this.valueLimit} bytes`)
    }
    if (!this.map.has(key) && this.map.size >= this.keyLimit) {
      throw new Error(`storage exceeds the ${this.keyLimit}-key limit`)
    }
    if (this.failSetWhen?.(key, value)) {
      throw new Error('simulated storage set failure')
    }
    const nextSizes = new Map(this.sizes)
    nextSizes.set(key, serializedEntryBytes(key, value))
    const nextTotal = serializedObjectBytes(nextSizes).bytes
    if (nextTotal > this.totalLimit) {
      throw new Error(`storage exceeds ${this.totalLimit} bytes`)
    }
    this.map.set(key, cloneJson(value))
    this.sizes.set(key, serializedEntryBytes(key, value))
    this.setCalls += 1
    this.maxTotalBytes = Math.max(this.maxTotalBytes, nextTotal)
    this.maxKeys = Math.max(this.maxKeys, this.map.size)
  }

  async delete(key: string): Promise<void> {
    if (this.failDeleteWhen?.(key)) {
      throw new Error('simulated storage delete failure')
    }
    this.map.delete(key)
    this.sizes.delete(key)
  }

  backupAndChunkSnapshot(): string {
    return JSON.stringify(
      [...this.map.entries()]
        .filter(
          ([key]) =>
            key.startsWith('botRules.backup.') ||
            key.startsWith('botRules.chunk.'),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    )
  }

  backupAndChunkKeys(): string[] {
    return [...this.map.keys()]
      .filter(
        (key) =>
          key.startsWith('botRules.backup.') ||
          key.startsWith('botRules.chunk.'),
      )
      .sort()
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000
  }
}

function randomBytesOf(size: number, seed: number): Uint8Array {
  const random = mulberry32(seed)
  const out = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) {
    out[index] = Math.floor(random() * 256)
  }
  return out
}

function cjkTextBytes(size: number, seed: number): Uint8Array {
  const random = mulberry32(seed)
  const parts: string[] = []
  let used = 0
  while (used + 3 <= size) {
    parts.push(String.fromCodePoint(0x4e00 + Math.floor(random() * 0x5200)))
    used += 3
  }
  if (used < size) parts.push('x'.repeat(size - used))
  const bytes = new TextEncoder().encode(parts.join(''))
  assert.equal(bytes.length, size)
  return bytes
}

function printableTextBytes(size: number, seed: number): Uint8Array {
  const random = mulberry32(seed)
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,;:!?-_ ()[]{}'
  const out = new Uint8Array(size)
  for (let index = 0; index < size; index += 1) {
    out[index] = alphabet.charCodeAt(Math.floor(random() * alphabet.length))
  }
  return out
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
}

function newBackend(
  env: TempEnv,
  storage: LimitedStorage,
  nowValue = 1_000_000,
) {
  return createBackend({
    botsRoot: env.botsRoot,
    roster: env.roster.source,
    storage,
    now: () => nowValue,
  })
}

async function saveOneRule(
  backend: ReturnType<typeof createBackend>,
  revision: string,
  body: string,
): Promise<{ revision: string }> {
  const saved = await backend.save({
    rules: [{ id: 'r1', title: '公共规则', body }],
    revision,
  })
  return { revision: saved.revision }
}

test('capacity accounting matches Orca pretty-printed JSON storage byte for byte', () => {
  const object: Record<string, unknown> = {
    'botRules.manuscript': {
      version: 1,
      rules: [{ id: 'r1', title: '标题', body: '正文\n第二行' }],
      revision: '2',
      revisionNumber: 2,
    },
    [backupKeyFor('batch-123', 0)]: {
      v: 2,
      chunks: [{ key: 'botRules.chunk.abc', hash: 'abc', length: 10 }],
      data: 'aGVsbG8=\n中文',
    },
    'botRules.chunk.abc': {
      v: 2,
      sha256: 'abc',
      enc: 'd',
      data: 'QUJDRA==',
    },
    'botRules.batches': { version: 1, batches: [] },
  }
  const entries = new Map<string, number>()
  for (const [key, value] of Object.entries(object)) {
    entries.set(key, serializedEntryBytes(key, value))
  }
  const calculated = serializedObjectBytes(entries)
  assert.equal(
    calculated.bytes,
    Buffer.byteLength(JSON.stringify(object, null, 2), 'utf8'),
  )
  assert.equal(calculated.keys, Object.keys(object).length)
})

test('limited storage mirrors real 256 KiB value, 5 MiB total and 1024 key limits', async () => {
  assert.equal(STORAGE_VALUE_LIMIT_BYTES, 256 * 1024)
  assert.equal(STORAGE_TOTAL_LIMIT_BYTES, 5 * 1024 * 1024)
  assert.equal(STORAGE_KEY_LIMIT, 1024)
  assert.equal(BACKUP_TOTAL_BUDGET_BYTES, 5 * 1024 * 1024 - BACKUP_RESERVE_BYTES)

  const storage = new LimitedStorage()
  const exactValue = (bytes: number): { d: string } => {
    const overhead = Buffer.byteLength(JSON.stringify({ d: '' }), 'utf8')
    return { d: 'a'.repeat(bytes - overhead) }
  }
  const atLimit = exactValue(STORAGE_VALUE_LIMIT_BYTES)
  assert.equal(
    Buffer.byteLength(JSON.stringify(atLimit), 'utf8'),
    STORAGE_VALUE_LIMIT_BYTES,
  )
  await storage.set('at-limit', atLimit)
  await assert.rejects(
    storage.set('over-limit', exactValue(STORAGE_VALUE_LIMIT_BYTES + 1)),
    /value exceeds 262144 bytes/,
  )

  const original200k = randomBytesOf(200 * 1024, 7)
  const legacyRecord = {
    version: 1,
    batchId: 'old',
    botId: 'bot-a',
    folder: 'alpha',
    botName: '甲',
    bytesBase64: Buffer.from(original200k).toString('base64'),
    sha256: '0'.repeat(64),
    createdAt: 1,
  }
  assert.ok(
    Buffer.byteLength(JSON.stringify(legacyRecord), 'utf8') >
      STORAGE_VALUE_LIMIT_BYTES,
  )
  await assert.rejects(
    storage.set('legacy-200k', legacyRecord),
    /value exceeds 262144 bytes/,
  )

  const filler = exactValue(240 * 1024)
  let fillCount = 0
  while (true) {
    try {
      await storage.set(`fill-${fillCount}`, filler)
      fillCount += 1
    } catch {
      break
    }
    assert.ok(fillCount <= 30)
  }
  assert.ok(storage.totalBytes() <= STORAGE_TOTAL_LIMIT_BYTES)
  const finalKey = 'final-fill'
  const sizesWithFinal = new Map(storage.sizes)
  sizesWithFinal.set(finalKey, serializedEntryBytes(finalKey, ''))
  const baseFinalTotal = serializedObjectBytes(sizesWithFinal).bytes
  const extraChars = STORAGE_TOTAL_LIMIT_BYTES - baseFinalTotal
  assert.ok(extraChars >= 0 && extraChars < 240 * 1024)
  await storage.set(finalKey, 'a'.repeat(extraChars))
  assert.equal(storage.totalBytes(), STORAGE_TOTAL_LIMIT_BYTES)
  assert.equal(storage.totalBytes(), storage.actualTotalBytes())
  const keysBeforeOverflow = storage.map.size
  await assert.rejects(
    storage.set('pushes-over-total', { tiny: true }),
    /storage exceeds 5242880 bytes/,
  )
  assert.equal(storage.map.size, keysBeforeOverflow)
  assert.equal(storage.map.has('pushes-over-total'), false)
  assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)

  const keyStorage = new LimitedStorage()
  for (let index = 0; index < 1024; index += 1) {
    await keyStorage.set(`k${index}`, index)
  }
  await assert.rejects(keyStorage.set('k1024', 1024), /1024-key limit/)
})

test('chunked compressed backup stays under per-value limit and dedups incompressible data', async () => {
  const storage = new LimitedStorage()
  const original = randomBytesOf(200 * 1024, 11)
  const plan = planBackup(original)
  assert.ok(plan.unique.length > 1)
  for (const chunk of plan.unique) {
    assert.ok(chunk.jsonBytes <= STORAGE_VALUE_LIMIT_BYTES)
    await storage.set(chunk.key, chunk.record)
  }
  const manifest = buildBackupManifest({
    batchId: 'b1',
    index: 0,
    botId: 'bot-a',
    folder: 'alpha',
    botName: '甲',
    createdAt: 1,
    plan,
  })
  assert.ok(manifest.jsonBytes <= STORAGE_VALUE_LIMIT_BYTES)
  await storage.set(manifest.key, manifest.record)
  const restored = await readBackup(storage, {
    backupKey: manifest.key,
    beforeHash: plan.hash,
    beforeSize: plan.length,
  })
  assert.equal(restored.ok, true)
  if (restored.ok) assert.deepEqual(Array.from(restored.bytes), Array.from(original))
  assert.ok(storage.maxValueBytes <= STORAGE_VALUE_LIMIT_BYTES)
  assert.ok(storage.totalBytes() <= STORAGE_TOTAL_LIMIT_BYTES)

  const shifted = new Uint8Array(original.length + 333)
  shifted.set(original.subarray(0, 30000), 0)
  shifted.set(randomBytesOf(333, 99), 30000)
  shifted.set(original.subarray(30000), 30333)
  const shiftedPlan = planBackup(shifted)
  const originalKeys = new Set(plan.unique.map((chunk) => chunk.key))
  let sharedRawBytes = 0
  for (const chunk of shiftedPlan.unique) {
    if (originalKeys.has(chunk.key)) sharedRawBytes += chunk.length
  }
  assert.ok(sharedRawBytes > original.length * 0.7)

  let variantNewBytes = 0
  for (let variantIndex = 0; variantIndex < 20; variantIndex += 1) {
    const variant = new Uint8Array(original)
    variant.set(randomBytesOf(256, 1000 + variantIndex), 31000)
    const variantPlan = planBackup(variant)
    for (const chunk of variantPlan.unique) {
      if (!originalKeys.has(chunk.key)) variantNewBytes += chunk.length
    }
  }
  assert.ok(variantNewBytes < original.length * 20 * 0.25)

  const emptyPlan = planBackup(new Uint8Array())
  assert.equal(emptyPlan.refs.length, 0)
  const emptyManifest = buildBackupManifest({
    batchId: 'b-empty',
    index: 0,
    botId: 'bot-empty',
    folder: 'empty',
    botName: '空',
    createdAt: 2,
    plan: emptyPlan,
  })
  await storage.set(emptyManifest.key, emptyManifest.record)
  const emptyRestored = await readBackup(storage, {
    backupKey: emptyManifest.key,
    beforeHash: emptyPlan.hash,
    beforeSize: 0,
  })
  assert.equal(emptyRestored.ok, true)
  if (emptyRestored.ok) assert.equal(emptyRestored.bytes.length, 0)
})

test('200KB SOUL.md previews writable, backs up in chunks, survives restart and restores exact bytes', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  try {
    const original = cjkTextBytes(200 * 1024, 21)
    const bot = await writeBot(env, {
      id: 'big-1',
      name: '大文件',
      folder: 'big',
      soul: original,
    })
    const before = await snapshotTree(env.root)
    let backend = newBackend(env, storage, 1_000_000)
    await backend.listBots({})
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['big-1'],
    })
    assert.equal(preview.rows[0].status, 'add')
    assert.ok(preview.previewId.length > 0)
    assert.deepEqual(await snapshotTree(env.root), before)

    const applied = await backend.apply({
      previewId: preview.previewId,
      acknowledged: true,
    })
    assert.equal(applied.rows[0].status, 'added')
    assert.equal(applied.canUndo, true)
    assert.ok(decode(await readBytes(bot.soulPath)).includes('回复先给结论'))
    assert.ok(storage.maxValueBytes <= STORAGE_VALUE_LIMIT_BYTES)
    assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
    assert.equal(storage.overflowed, false)
    assert.equal(storage.totalBytes(), storage.actualTotalBytes())
    const chunkKeys = [...storage.map.keys()].filter((key) =>
      key.startsWith('botRules.chunk.'),
    )
    assert.ok(chunkKeys.length > 1)
    const manifestKeys = [...storage.map.keys()].filter((key) =>
      key.startsWith('botRules.backup.'),
    )
    assert.equal(manifestKeys.length, 1)

    backend = newBackend(env, storage, 1_000_100)
    const reloaded = await backend.load({})
    assert.equal(reloaded.canUndo, true)
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.equal(undone.rows[0].status, 'restored')
    assert.deepEqual(
      Array.from(await readBytes(bot.soulPath)),
      Array.from(original),
    )
    assert.equal(storage.maxValueBytes <= STORAGE_VALUE_LIMIT_BYTES, true)
    assert.deepEqual(
      [...storage.map.keys()].filter(
        (key) =>
          key.startsWith('botRules.backup.') ||
          key.startsWith('botRules.chunk.'),
      ),
      [],
    )
  } finally {
    await env.cleanup()
  }
})

test('25 consecutive batches with 5 x 50KB bots never wedge, keep 20 batches, and undo exact bytes after restart', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  const botIds = ['bot-0', 'bot-1', 'bot-2', 'bot-3', 'bot-4']
  try {
    for (let index = 0; index < botIds.length; index += 1) {
      await writeBot(env, {
        id: botIds[index],
        name: `助手${index + 1}`,
        folder: `bot-${index}`,
        soul: printableTextBytes(50 * 1024, 100 + index),
      })
    }
    let backend = newBackend(env, storage, 2_000_000)
    await backend.listBots({})
    let loaded = await backend.load({})
    let revision = loaded.revision
    let beforeLast: Uint8Array[] = []
    for (let batchIndex = 0; batchIndex < 25; batchIndex += 1) {
      const body =
        `第 ${batchIndex + 1} 批：` +
        '公共规则内容'.repeat(20) +
        String(batchIndex + 1)
      revision = (await saveOneRule(backend, revision, body)).revision
      const preview = await backend.preview({
        revision,
        ruleIds: ['r1'],
        botIds,
      })
      assert.ok(preview.previewId.length > 0, `preview ${batchIndex + 1}`)
      assert.deepEqual(
        preview.rows.map((row) => row.status),
        batchIndex === 0
          ? ['add', 'add', 'add', 'add', 'add']
          : ['replace', 'replace', 'replace', 'replace', 'replace'],
      )
      if (batchIndex === 24) {
        beforeLast = []
        for (const botId of botIds) {
          beforeLast.push(
            await readBytes(join(env.botsRoot, botId, 'SOUL.md')),
          )
        }
      }
      const applied = await backend.apply({
        previewId: preview.previewId,
        acknowledged: true,
      })
      assert.equal(applied.canUndo, true)
      assert.deepEqual(
        applied.rows.map((row) => row.status),
        batchIndex === 0
          ? ['added', 'added', 'added', 'added', 'added']
          : ['replaced', 'replaced', 'replaced', 'replaced', 'replaced'],
      )
      assert.equal(storage.overflowed, false)
      assert.ok(storage.maxValueBytes <= STORAGE_VALUE_LIMIT_BYTES)
      assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
      const batchesRaw = storage.map.get('botRules.batches') as {
        batches: unknown[]
      }
      assert.ok(batchesRaw.batches.length <= 20)
    }

    const batchesRaw = storage.map.get('botRules.batches') as {
      batches: Array<Array<unknown>>
    }
    assert.equal(batchesRaw.batches.length, 20)
    const backupKeys = [...storage.map.keys()].filter((key) =>
      key.startsWith('botRules.backup.'),
    )
    assert.equal(backupKeys.length, 100)
    const expectedKeys = backupResourceKeysFromBatches(batchesRaw.batches)
    const actualBackupAndChunkKeys = storage.backupAndChunkKeys()
    assert.deepEqual(actualBackupAndChunkKeys, [...expectedKeys].sort())
    assert.ok(storage.maxKeys <= STORAGE_KEY_LIMIT)
    assert.equal(storage.totalBytes(), storage.actualTotalBytes())

    backend = newBackend(env, storage, 2_000_200)
    const reloaded = await backend.load({})
    assert.equal(reloaded.canUndo, true)
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.deepEqual(
      undone.rows.map((row) => row.status),
      ['restored', 'restored', 'restored', 'restored', 'restored'],
    )
    for (let index = 0; index < botIds.length; index += 1) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botIds[index], 'SOUL.md'))),
        Array.from(beforeLast[index]),
      )
    }
    const remainingBatchKeys = backupResourceKeysFromBatches(
      (storage.map.get('botRules.batches') as { batches: unknown[] }).batches,
    )
    assert.deepEqual(storage.backupAndChunkKeys(), [...remainingBatchKeys].sort())
    assert.equal(
      [...storage.map.keys()].filter((key) =>
        key.startsWith('botRules.backup.'),
      ).length,
      95,
    )
  } finally {
    await env.cleanup()
  }
})

test('preview blocks a backup that cannot fit without touching files or the last undoable backup', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  try {
    const originalByBot = new Map<string, Uint8Array>()
    for (let index = 0; index < 5; index += 1) {
      const bytes = printableTextBytes(900 * 1024, 300 + index)
      originalByBot.set(`huge-${index}`, bytes)
      await writeBot(env, {
        id: `huge-${index}`,
        name: `大助手${index + 1}`,
        folder: `huge-${index}`,
        soul: bytes,
      })
    }
    const backend = newBackend(env, storage, 3_000_000)
    await backend.listBots({})
    let loaded = await backend.load({})
    let revision = loaded.revision
    revision = (
      await saveOneRule(backend, revision, '第一批大文件规则')
    ).revision
    const firstPreview = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['huge-0', 'huge-1', 'huge-2', 'huge-3'],
    })
    assert.deepEqual(
      firstPreview.rows.map((row) => row.status),
      ['add', 'add', 'add', 'add'],
    )
    const firstApplied = await backend.apply({
      previewId: firstPreview.previewId,
      acknowledged: true,
    })
    assert.equal(firstApplied.canUndo, true)
    assert.deepEqual(
      firstApplied.rows.map((row) => row.status),
      ['added', 'added', 'added', 'added'],
    )
    assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
    assert.equal(storage.overflowed, false)
    const batchResourcesBefore = storage.backupAndChunkKeys()
    const filesBeforeBlockedAttempt = new Map<string, Uint8Array>()
    for (const botId of originalByBot.keys()) {
      filesBeforeBlockedAttempt.set(
        botId,
        await readBytes(join(env.botsRoot, botId, 'SOUL.md')),
      )
    }

    revision = (
      await saveOneRule(backend, revision, '第二批大文件规则')
    ).revision
    const blockedPreview = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['huge-4'],
    })
    assert.equal(blockedPreview.rows[0].status, 'skip')
    assert.match(blockedPreview.rows[0].reason ?? '', /空间|容量/)
    assert.match(blockedPreview.rows[0].reason ?? '', /备份/)
    assert.ok(blockedPreview.previewId.length > 0)
    const blockedApply = await backend.apply({
      previewId: blockedPreview.previewId,
      acknowledged: true,
    })
    assert.equal(blockedApply.rows[0].status, 'skip')
    assert.match(blockedApply.rows[0].reason ?? '', /空间|容量|备份/)
    assert.equal(blockedApply.canUndo, true)
    assert.deepEqual(storage.backupAndChunkKeys(), batchResourcesBefore)
    for (const botId of originalByBot.keys()) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(filesBeforeBlockedAttempt.get(botId)!),
      )
    }
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.deepEqual(
      undone.rows.map((row) => row.status),
      ['restored', 'restored', 'restored', 'restored'],
    )
    for (const [botId, original] of originalByBot) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(original),
      )
    }
    assert.deepEqual(storage.backupAndChunkKeys(), [])

    // After the capacity block and undo, a new write still works.
    revision = (
      await saveOneRule(backend, revision, '恢复后的较小批次')
    ).revision
    const recoveredPreview = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['huge-4'],
    })
    assert.equal(recoveredPreview.rows[0].status, 'add')
    const recoveredApply = await backend.apply({
      previewId: recoveredPreview.previewId,
      acknowledged: true,
    })
    assert.equal(recoveredApply.rows[0].status, 'added')
    assert.equal(recoveredApply.canUndo, true)
    const recoveredUndo = await backend.undo({})
    assert.equal(recoveredUndo.rows[0].status, 'restored')
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'huge-4', 'SOUL.md'))),
      Array.from(originalByBot.get('huge-4')!),
    )
  } finally {
    await env.cleanup()
  }
})

test('backup failure writes nothing, leaves no staged chunks, preserves last undo, and later writes recover', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  try {
    const originals = new Map<string, Uint8Array>()
    for (let index = 0; index < 2; index += 1) {
      const bytes = cjkTextBytes(30 * 1024, 500 + index)
      originals.set(`fail-${index}`, bytes)
      await writeBot(env, {
        id: `fail-${index}`,
        name: `失败测试${index + 1}`,
        folder: `fail-${index}`,
        soul: bytes,
      })
    }
    const backend = newBackend(env, storage, 4_000_000)
    await backend.listBots({})
    let loaded = await backend.load({})
    let revision = loaded.revision
    revision = (
      await saveOneRule(backend, revision, '第一批规则内容')
    ).revision
    const preview1 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['fail-0', 'fail-1'],
    })
    const applied1 = await backend.apply({
      previewId: preview1.previewId,
      acknowledged: true,
    })
    assert.equal(applied1.canUndo, true)
    assert.deepEqual(
      applied1.rows.map((row) => row.status),
      ['added', 'added'],
    )
    const afterFirst = new Map<string, Uint8Array>()
    for (const botId of originals.keys()) {
      afterFirst.set(botId, await readBytes(join(env.botsRoot, botId, 'SOUL.md')))
    }
    const resourcesBeforeFailure = storage.backupAndChunkSnapshot()

    revision = (
      await saveOneRule(backend, revision, '第二批规则内容')
    ).revision
    const preview2 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['fail-0', 'fail-1'],
    })
    storage.failSetWhen = (key) => key.startsWith('botRules.backup.')
    const applied2 = await backend.apply({
      previewId: preview2.previewId,
      acknowledged: true,
    })
    storage.failSetWhen = undefined
    assert.deepEqual(
      applied2.rows.map((row) => row.status),
      ['failed', 'failed'],
    )
    assert.ok(
      applied2.rows.every((row) => /备份失败/.test(row.reason ?? '')),
    )
    assert.equal(applied2.canUndo, true)
    assert.equal(storage.backupAndChunkSnapshot(), resourcesBeforeFailure)
    assert.equal(storage.totalBytes(), storage.actualTotalBytes())
    assert.equal(storage.overflowed, false)
    for (const botId of originals.keys()) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(afterFirst.get(botId)!),
      )
    }
    const undone1 = await backend.undo({})
    assert.equal(undone1.canUndo, false)
    assert.deepEqual(
      undone1.rows.map((row) => row.status),
      ['restored', 'restored'],
    )
    for (const [botId, original] of originals) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(original),
      )
    }
    assert.deepEqual(storage.backupAndChunkKeys(), [])

    revision = (
      await saveOneRule(backend, revision, '失败后的新规则')
    ).revision
    const preview3 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['fail-0', 'fail-1'],
    })
    const applied3 = await backend.apply({
      previewId: preview3.previewId,
      acknowledged: true,
    })
    assert.equal(applied3.canUndo, true)
    assert.deepEqual(
      applied3.rows.map((row) => row.status),
      ['added', 'added'],
    )
    const undone2 = await backend.undo({})
    assert.equal(undone2.canUndo, false)
    for (const [botId, original] of originals) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(original),
      )
    }
    assert.equal(storage.overflowed, false)
    assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
  } finally {
    await env.cleanup()
  }
})

test('capacity rotation drops the oldest batch but preserves the latest undoable backup', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  const botIds = ['rot-0', 'rot-1', 'rot-2', 'rot-3', 'rot-4']
  try {
    const originals = new Map<string, Uint8Array>()
    for (let index = 0; index < botIds.length; index += 1) {
      const bytes = printableTextBytes(900 * 1024, 700 + index)
      originals.set(botIds[index], bytes)
      await writeBot(env, {
        id: botIds[index],
        name: `轮换助手${index + 1}`,
        folder: botIds[index],
        soul: bytes,
      })
    }
    const backend = newBackend(env, storage, 5_000_000)
    await backend.listBots({})
    let loaded = await backend.load({})
    let revision = loaded.revision

    revision = (
      await saveOneRule(backend, revision, '轮换第一批')
    ).revision
    const preview1 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['rot-0', 'rot-1'],
    })
    const applied1 = await backend.apply({
      previewId: preview1.previewId,
      acknowledged: true,
    })
    assert.equal(applied1.canUndo, true)
    assert.deepEqual(
      applied1.rows.map((row) => row.status),
      ['added', 'added'],
    )

    revision = (
      await saveOneRule(backend, revision, '轮换第二批')
    ).revision
    const preview2 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['rot-2', 'rot-3'],
    })
    const applied2 = await backend.apply({
      previewId: preview2.previewId,
      acknowledged: true,
    })
    assert.equal(applied2.canUndo, true)
    assert.deepEqual(
      applied2.rows.map((row) => row.status),
      ['added', 'added'],
    )
    const batchesAfterTwo = (storage.map.get('botRules.batches') as {
      batches: Array<{ id: string; entries: unknown[] }> 
    }).batches
    assert.equal(batchesAfterTwo.length, 2)
    const batch1Id = batchesAfterTwo[0].id
    const batch2Id = batchesAfterTwo[1].id
    const batch1Keys = [
      ...backupResourceKeysFromBatches([batchesAfterTwo[0]]),
    ]
    const batch2Keys = [
      ...backupResourceKeysFromBatches([batchesAfterTwo[1]]),
    ]
    assert.ok(batch1Keys.length > 0)
    assert.ok(batch2Keys.length > 0)
    const filesAfterTwo = new Map<string, Uint8Array>()
    for (const botId of botIds.slice(0, 4)) {
      filesAfterTwo.set(
        botId,
        await readBytes(join(env.botsRoot, botId, 'SOUL.md')),
      )
    }

    revision = (
      await saveOneRule(backend, revision, '轮换第三批')
    ).revision
    const preview3 = await backend.preview({
      revision,
      ruleIds: ['r1'],
      botIds: ['rot-4'],
    })
    assert.equal(preview3.rows[0].status, 'add')
    const applied3 = await backend.apply({
      previewId: preview3.previewId,
      acknowledged: true,
    })
    assert.equal(applied3.canUndo, true)
    assert.equal(applied3.rows[0].status, 'added')
    assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
    assert.equal(storage.overflowed, false)
    const batchesAfterThree = (storage.map.get('botRules.batches') as {
      batches: Array<{ id: string; entries: unknown[]; undone?: boolean }>
    }).batches
    assert.equal(batchesAfterThree.length, 2)
    assert.equal(batchesAfterThree[0].id, batch2Id)
    assert.notEqual(batchesAfterThree[1].id, batch2Id)
    assert.notEqual(batchesAfterThree[0].id, batch1Id)
    for (const key of batch1Keys) {
      assert.equal(storage.map.has(key), false, `old resource removed: ${key}`)
    }
    for (const key of batch2Keys) {
      assert.equal(storage.map.has(key), true, `last backup kept: ${key}`)
    }
    for (const botId of botIds.slice(0, 4)) {
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, botId, 'SOUL.md'))),
        Array.from(filesAfterTwo.get(botId)!),
      )
    }
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.equal(undone.rows[0].status, 'restored')
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'rot-4', 'SOUL.md'))),
      Array.from(originals.get('rot-4')!),
    )
    for (const key of batch2Keys) {
      assert.equal(storage.map.has(key), true, `older kept backup: ${key}`)
    }
    assert.equal(storage.totalBytes(), storage.actualTotalBytes())
  } finally {
    await env.cleanup()
  }
})

test('chunk write failure cleans staged chunks and corrupt chunk fails undo safely', async () => {
  const env = await createTempEnv()
  const storage = new LimitedStorage()
  try {
    const original = cjkTextBytes(30 * 1024, 801)
    const bot = await writeBot(env, {
      id: 'chunk-fail',
      name: '分块测试',
      folder: 'chunk-fail',
      soul: original,
    })
    const backend = newBackend(env, storage, 6_000_000)
    await backend.listBots({})
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['chunk-fail'],
    })
    let chunkWrites = 0
    storage.failSetWhen = (key) => {
      if (!key.startsWith('botRules.chunk.')) return false
      chunkWrites += 1
      return chunkWrites === 2
    }
    const failed = await backend.apply({
      previewId: preview.previewId,
      acknowledged: true,
    })
    storage.failSetWhen = undefined
    assert.ok(chunkWrites >= 2)
    assert.equal(failed.rows[0].status, 'failed')
    assert.match(failed.rows[0].reason ?? '', /备份失败/)
    assert.equal(failed.canUndo, false)
    assert.deepEqual(
      Array.from(await readBytes(bot.soulPath)),
      Array.from(original),
    )
    assert.deepEqual(storage.backupAndChunkKeys(), [])
    assert.equal(storage.totalBytes(), storage.actualTotalBytes())

    const preview2 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['chunk-fail'],
    })
    const applied = await backend.apply({
      previewId: preview2.previewId,
      acknowledged: true,
    })
    assert.equal(applied.canUndo, true)
    const chunkKey = [...storage.map.keys()].find((key) =>
      key.startsWith('botRules.chunk.'),
    )
    assert.ok(chunkKey)
    const chunkRecord = storage.map.get(chunkKey!) as Record<string, unknown>
    const corrupted = { ...chunkRecord, data: 'AAAA' }
    storage.map.set(chunkKey!, corrupted)
    storage.sizes.set(chunkKey!, serializedEntryBytes(chunkKey!, corrupted))
    const modifiedBytes = await readBytes(bot.soulPath)
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.equal(undone.rows[0].status, 'failed')
    assert.match(undone.rows[0].reason ?? '', /备份/)
    assert.deepEqual(
      Array.from(await readBytes(bot.soulPath)),
      Array.from(modifiedBytes),
    )
  } finally {
    await env.cleanup()
  }
})
