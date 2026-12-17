import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { generateBlock } from '../core/block.ts'
import type { Rule } from '../core/types.ts'
import { createBackend, type BackendHandlers } from './backend.ts'
import {
  bytesOf,
  createFaultyFs,
  createMemoryStorage,
  createTempEnv,
  listFiles,
  readBytes,
  snapshotTree,
  writeBot,
  writeBytes,
  type MemoryStorage,
  type TempEnv,
} from './test-helpers.ts'

const C = '\u4e00-\u9fff'

async function expectChineseError(promise: Promise<unknown>, text?: string): Promise<Error> {
  try {
    await promise
    assert.fail('expected rejection')
  } catch (error) {
    assert.ok(error instanceof Error)
    assert.match(error.message, new RegExp(`[${C}]`), `message should be Chinese: ${error.message}`)
    if (text) assert.match(error.message, new RegExp(text))
    return error
  }
}

function blockOf(rules: Rule[]): string {
  return generateBlock(rules)
}

interface Setup {
  env: TempEnv
  storage: MemoryStorage
  backend: BackendHandlers
  clock: { now: number }
}

async function setup(options: { storage?: MemoryStorage; fs?: ReturnType<typeof createFaultyFs> } = {}): Promise<Setup> {
  const env = await createTempEnv()
  const storage = options.storage ?? createMemoryStorage()
  const clock = { now: 1_000_000 }
  const backend = createBackend({
    botsRoot: env.botsRoot,
    roster: env.roster.source,
    storage,
    fs: options.fs,
    now: () => clock.now,
  })
  return { env, storage, backend, clock }
}

async function saveRules(
  backend: BackendHandlers,
  rules: Rule[],
  revision: string,
): Promise<{ rules: Rule[]; revision: string }> {
  const saved = await backend.save({ rules, revision })
  return { rules: saved.rules, revision: saved.revision }
}

test('load returns three examples once, persists saves and never touches bots', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  const untouched: string[] = []
  const fsGuard = {
    lstat: async () => {
      untouched.push('lstat')
      throw new Error('bots must not be touched')
    },
    readFile: async () => {
      untouched.push('readFile')
      throw new Error('bots must not be touched')
    },
    readdir: async () => {
      untouched.push('readdir')
      throw new Error('bots must not be touched')
    },
    access: async () => {
      untouched.push('access')
      throw new Error('bots must not be touched')
    },
    writeFile: async () => {
      untouched.push('writeFile')
      throw new Error('bots must not be touched')
    },
    rename: async () => {
      untouched.push('rename')
      throw new Error('bots must not be touched')
    },
    unlink: async () => {
      untouched.push('unlink')
      throw new Error('bots must not be touched')
    },
  }
  try {
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      fs: fsGuard,
      now: () => 5000,
    })
    await writeBot(env, { id: 'bot-a', name: '甲', soul: '原有内容\n' })
    const before = await snapshotTree(env.root)

    const first = await backend.load({})
    assert.deepEqual(
      first.rules.map((rule) => rule.title),
      ['回复先给结论', '改动前先说明', '完成后说明结果'],
    )
    assert.equal(first.rules[0].body, '每次回复先给结论，再说明理由和下一步。')
    assert.equal(typeof first.revision, 'string')
    assert.deepEqual(first.warnings, [])
    assert.equal(first.canUndo, false)
    assert.deepEqual(untouched, [])

    const original = first.rules
    const copy: Rule = { id: 'copy-1', title: original[0].title, body: original[0].body }
    const ordered = [original[1], copy, original[0]]
    const saved = await backend.save({ rules: ordered, revision: first.revision })
    assert.notEqual(saved.revision, first.revision)
    assert.deepEqual(saved.rules, ordered)
    assert.equal(saved.warnings.some((w) => w.message.includes('重复')), true)
    assert.equal(saved.warnings.every((w) => w.blocking === false), true)
    assert.deepEqual(untouched, [])
    assert.deepEqual(await snapshotTree(env.root), before)

    const restored = await backend.load({})
    assert.deepEqual(restored.rules, ordered)
    assert.equal(restored.revision, saved.revision)

    const secondBackend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 5000,
    })
    const afterRestart = await secondBackend.load({})
    assert.deepEqual(afterRestart.rules, ordered)
    assert.equal(afterRestart.revision, saved.revision)

    const empty = await backend.save({ rules: [], revision: saved.revision })
    assert.deepEqual(empty.rules, [])
    const reloaded = await backend.load({})
    assert.deepEqual(reloaded.rules, [])
    const afterDeleteRestart = await createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 5000,
    }).load({})
    assert.deepEqual(afterDeleteRestart.rules, [])
    assert.deepEqual(untouched, [])
  } finally {
    await env.cleanup()
  }
})

test('save validates limits, marker text, ids and revision with Chinese errors', async () => {
  const { env, backend } = await setup()
  try {
    const loaded = await backend.load({})
    const base: Rule = loaded.rules[0]
    const cases: Rule[][] = [
      [{ ...base, title: '字'.repeat(61) }],
      [{ ...base, body: '字'.repeat(4001) }],
      [{ ...base, body: '正文 <!-- orca-bot-rules:begin -->' }],
      [{ ...base, title: '标题 orca-bot-rules:end' }],
      [{ id: '', title: '标题', body: '正文' }],
      [{ id: ' ', title: '标题', body: '正文' }],
      [
        { id: 'x', title: '标题一', body: '正文一' },
        { id: 'x', title: '标题二', body: '正文二' },
      ],
      [{ ...base, title: '   ' }],
      [{ ...base, body: '\n\t ' }],
    ]
    for (const rules of cases) {
      await expectChineseError(backend.save({ rules, revision: loaded.revision }))
    }
    await expectChineseError(backend.save({ rules: { not: 'array' }, revision: loaded.revision }))
    await expectChineseError(backend.save({ rules: [base], revision: 'stale-revision' }), '原稿')
    const still = await backend.load({})
    assert.equal(still.revision, loaded.revision)
    assert.deepEqual(still.rules, loaded.rules)
  } finally {
    await env.cleanup()
  }
})

test('listBots uses the roster only on request and marks missing or non-regular SOUL.md', async () => {
  const { env, backend, storage } = await setup()
  try {
    await writeBot(env, { id: 'bot-1', name: '甲', folder: 'alpha', soul: '正文一' })
    await writeBot(env, { id: 'bot-2', name: '乙', folder: 'beta', soul: null })
    await writeBot(env, { id: 'bot-3', name: '丙', folder: 'gamma' })
    await fs.rm(join(env.botsRoot, 'gamma', 'SOUL.md'), { force: true })
    await fs.mkdir(join(env.botsRoot, 'gamma', 'SOUL.md'))
    await writeBot(env, { id: '', name: '坏数据', folder: 'bad', register: false })
    await fs.mkdir(join(env.botsRoot, 'group-1'), { recursive: true })
    await fs.writeFile(join(env.botsRoot, 'group-1', 'notes.txt'), 'not a bot')
    await writeBot(env, { id: 'bot-1', name: '重复编号', folder: 'dup', register: false })

    const loaded = await backend.load({})
    assert.equal(storage.map.has('botRules.manuscript'), true)
    const result = await backend.listBots({})
    const byId = new Map(result.bots.map((bot) => [bot.id, bot]))
    assert.equal(byId.size, 3)
    assert.equal(byId.get('bot-1')?.name, '甲')
    assert.equal('disabledReason' in (byId.get('bot-1') ?? {}), false)
    assert.match(byId.get('bot-2')?.disabledReason ?? '', /不存在/)
    assert.match(byId.get('bot-3')?.disabledReason ?? '', /普通文件/)
    assert.equal(byId.has(''), false)

    await fs.writeFile(
      join(env.botsRoot, 'alpha', 'bot.json'),
      JSON.stringify({ id: 'bot-1', name: '甲旧文件名字', agent: 'claude' }),
    )
    const stillRosterName = await backend.listBots({})
    assert.equal(stillRosterName.bots.find((bot) => bot.id === 'bot-1')?.name, '甲')
    env.roster.update('bot-1', { name: '甲改名' })
    const renamed = await backend.listBots({})
    assert.equal(renamed.bots.find((bot) => bot.id === 'bot-1')?.name, '甲改名')
    assert.equal(loaded.rules.length, 3)
  } finally {
    await env.cleanup()
  }
})

test('listBots returns empty when bots root is missing and never reads SOUL.md contents', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, { id: 'bot-1', name: '甲', folder: 'alpha', soul: '正文' })
    const soulReads: string[] = []
    const baseFs = createFaultyFs()
    const spyFs = {
      ...baseFs,
      readFile: async (path: string) => {
        if (path.endsWith('SOUL.md')) soulReads.push(path)
        return baseFs.readFile(path)
      },
    }
    const backend = createBackend({
      botsRoot: join(env.root, 'missing-bots'),
      roster: async () => ({ bots: [] }),
      storage: createMemoryStorage(),
      fs: spyFs as typeof baseFs,
    })
    assert.deepEqual(await backend.listBots({}), { bots: [] })

    const backend2 = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(),
      fs: spyFs as typeof baseFs,
    })
    const listed = await backend2.listBots({})
    assert.equal(listed.bots.length, 1)
    assert.deepEqual(soulReads, [])
  } finally {
    await env.cleanup()
  }
})

test('preview reports add/replace/same/skip, writes nothing, and apply writes selected bots atomically', async () => {
  const { env, backend, clock } = await setup()
  try {
    const loaded = await backend.load({})
    const selected = [loaded.rules[0], loaded.rules[1]]
    const block = blockOf(selected)
    const oldBlock = blockOf([{ ...loaded.rules[0], body: '旧正文' }])
    const originalA = bytesOf('开头没有换行')
    const originalB = concatBytes(
      new Uint8Array([0xef, 0xbb, 0xbf]),
      bytesOf('前缀\r\n'),
      bytesOf(oldBlock),
      bytesOf('\r\n后缀  \r\n'),
    )
    const originalC = bytesOf(`前面\n${block}\n后面\n`)
    const originalD = bytesOf('<!-- orca-bot-rules:begin -->\n坏标记\n')
    const originalU = bytesOf('未选择的内容\r\n')

    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: originalA })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: originalB })
    await writeBot(env, { id: 'bot-c', name: '丙', folder: 'gamma', soul: originalC })
    await writeBot(env, { id: 'bot-d', name: '丁', folder: 'delta', soul: originalD })
    await writeBot(env, { id: 'bot-u', name: '未选', folder: 'unselected', soul: originalU })
    await backend.listBots({})
    const before = await snapshotTree(env.root)

    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: selected.map((rule) => rule.id),
      botIds: ['bot-a', 'bot-b', 'bot-c', 'bot-d', 'gone-bot'],
    })
    assert.ok(preview.previewId.length > 0)
    assert.equal(preview.expiresAt, clock.now + 10 * 60 * 1000)
    assert.equal(preview.block, block)
    assert.deepEqual(preview.warnings, [])
    const rowById = new Map(preview.rows.map((row) => [row.id, row]))
    assert.equal(rowById.get('bot-a')?.status, 'add')
    assert.equal(rowById.get('bot-b')?.status, 'replace')
    assert.equal(rowById.get('bot-c')?.status, 'same')
    assert.equal(rowById.get('bot-d')?.status, 'skip')
    assert.ok(rowById.get('bot-d')?.reason)
    assert.equal(rowById.get('gone-bot')?.status, 'skip')
    assert.match(rowById.get('gone-bot')?.reason ?? '', /名单/)
    assert.deepEqual(await snapshotTree(env.root), before)

    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: false })
    assert.equal(applied.canUndo, true)
    const appliedById = new Map(applied.rows.map((row) => [row.id, row]))
    assert.equal(appliedById.get('bot-a')?.status, 'added')
    assert.equal(appliedById.get('bot-b')?.status, 'replaced')
    assert.equal(appliedById.get('bot-c')?.status, 'same')
    assert.equal(appliedById.get('bot-d')?.status, 'skip')
    assert.equal(appliedById.get('gone-bot')?.status, 'skip')

    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))),
      Array.from(concatBytes(originalA, bytesOf('\n'), bytesOf(block))),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))),
      Array.from(
        concatBytes(
          new Uint8Array([0xef, 0xbb, 0xbf]),
          bytesOf('前缀\r\n'),
          bytesOf(block),
          bytesOf('\r\n后缀  \r\n'),
        ),
      ),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'gamma', 'SOUL.md'))),
      Array.from(originalC),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'delta', 'SOUL.md'))),
      Array.from(originalD),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'unselected', 'SOUL.md'))),
      Array.from(originalU),
    )

    const afterFirst = await snapshotTree(env.root)
    assert.deepEqual(afterFirst['workspace/notes.md'], before['workspace/notes.md'])
    assert.deepEqual(afterFirst['config/worker.json'], before['config/worker.json'])
    assert.deepEqual(
      afterFirst['bots/unselected/SOUL.md'],
      before['bots/unselected/SOUL.md'],
    )
    assert.deepEqual(
      (await listFiles(join(env.botsRoot, 'alpha'))).every((name) => !name.includes('.tmp')),
      true,
    )
    assert.deepEqual(
      (await listFiles(join(env.botsRoot, 'beta'))).every((name) => !name.includes('.tmp')),
      true,
    )

    const secondPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: selected.map((rule) => rule.id),
      botIds: ['bot-a', 'bot-b', 'bot-c', 'bot-d'],
    })
    assert.equal(secondPreview.previewId.length > 0, true)
    assert.equal(secondPreview.rows.find((row) => row.id === 'bot-a')?.status, 'same')
    assert.equal(secondPreview.rows.find((row) => row.id === 'bot-b')?.status, 'same')
    const secondApplied = await backend.apply({
      previewId: secondPreview.previewId,
      acknowledged: false,
    })
    assert.equal(secondApplied.rows.find((row) => row.id === 'bot-a')?.status, 'same')
    assert.equal(secondApplied.rows.find((row) => row.id === 'bot-b')?.status, 'same')
    assert.equal(secondApplied.canUndo, true)
    assert.deepEqual(await snapshotTree(env.root), afterFirst)
    const aText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
      await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md')),
    )
    assert.equal(aText.split('<!-- orca-bot-rules:begin -->').length - 1, 1)

    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.deepEqual(
      undone.rows.map((row) => [row.id, row.status]),
      [
        ['bot-a', 'restored'],
        ['bot-b', 'restored'],
      ],
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))),
      Array.from(originalA),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))),
      Array.from(originalB),
    )
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'gamma', 'SOUL.md'))),
      Array.from(originalC),
    )
    await expectChineseError(backend.undo({}), '没有可撤销')
    await expectChineseError(backend.apply({ previewId: preview.previewId, acknowledged: true }), '预览号')
    await expectChineseError(backend.apply({ previewId: secondPreview.previewId, acknowledged: true }), '预览号')
  } finally {
    await env.cleanup()
  }
})

test('preview blocks exact duplicates and overlength, hints conflicts, and checks acknowledgement', async () => {
  const { env, backend } = await setup()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原文' })
    await backend.listBots({})
    let loaded = await backend.load({})
    const base = loaded.rules[0]

    const duplicateRules: Rule[] = [
      { id: 'r1', title: '第一条', body: '提交前必须运行测试' },
      { id: 'r2', title: '第二条', body: '提交前必须\n运行测试' },
    ]
    const savedDup = await saveRules(backend, duplicateRules, loaded.revision)
    const blockedDup = await backend.preview({
      revision: savedDup.revision,
      ruleIds: ['r1', 'r2'],
      botIds: ['bot-a'],
    })
    assert.equal(blockedDup.previewId, '')
    assert.ok(blockedDup.warnings.some((w) => w.blocking && w.message.includes('第一条') && w.message.includes('第二条')))
    assert.ok(Array.isArray(blockedDup.rows))
    await expectChineseError(backend.apply({ previewId: '', acknowledged: true }), '预览号')
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原文')

    const conflictRules: Rule[] = [
      { id: 'c1', title: '测试一', body: '提交前必须运行测试' },
      { id: 'c2', title: '测试二', body: '提交前禁止运行测试' },
    ]
    const savedConflict = await saveRules(backend, conflictRules, savedDup.revision)
    const conflictPreview = await backend.preview({
      revision: savedConflict.revision,
      ruleIds: ['c1', 'c2'],
      botIds: ['bot-a'],
    })
    assert.ok(conflictPreview.previewId.length > 0)
    assert.ok(conflictPreview.warnings.some((w) => !w.blocking && w.message.includes('相反')))
    await expectChineseError(
      backend.apply({ previewId: conflictPreview.previewId, acknowledged: false }),
      '提示',
    )
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原文')
    const applied = await backend.apply({ previewId: conflictPreview.previewId, acknowledged: true })
    assert.equal(applied.rows[0].status, 'added')

    const manyRules: Rule[] = Array.from({ length: 11 }, (_, index) => ({
      id: `long-${index}`,
      title: `长规则${index}`,
      body: '字'.repeat(4000),
    }))
    const savedLong = await saveRules(backend, manyRules, savedConflict.revision)
    const blockedLong = await backend.preview({
      revision: savedLong.revision,
      ruleIds: manyRules.map((rule) => rule.id),
      botIds: ['bot-a'],
    })
    assert.equal(blockedLong.previewId, '')
    assert.ok(blockedLong.warnings.some((w) => w.blocking && w.message.includes('40000')))

    const savedOne = await saveRules(
      backend,
      [{ id: 'one', title: '唯一', body: '新原文' }],
      savedLong.revision,
    )
    await expectChineseError(
      backend.preview({ revision: loaded.revision, ruleIds: ['one'], botIds: ['bot-a'] }),
      '原稿',
    )
    await expectChineseError(
      backend.preview({ revision: savedOne.revision, ruleIds: [], botIds: ['bot-a'] }),
      '规则',
    )
    await expectChineseError(
      backend.preview({ revision: savedOne.revision, ruleIds: ['one'], botIds: [] }),
      'bot',
    )
    await expectChineseError(
      backend.preview({ revision: savedOne.revision, ruleIds: ['missing'], botIds: ['bot-a'] }),
      '规则',
    )
    loaded = await backend.load({})
    assert.equal(loaded.rules[0].id, 'one')
    assert.equal(base.id, 'example-conclusion')
  } finally {
    await env.cleanup()
  }
})

test('save after preview invalidates old preview and expiry is enforced', async () => {
  const { env, backend, clock } = await setup()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原文' })
    await backend.listBots({})
    const loaded = await backend.load({})
    const rule = loaded.rules[0]
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    const saved = await saveRules(backend, [rule], loaded.revision)
    await expectChineseError(
      backend.apply({ previewId: preview.previewId, acknowledged: true }),
      '原稿',
    )
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原文')

    const freshPreview = await backend.preview({
      revision: saved.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    clock.now += 10 * 60 * 1000
    await expectChineseError(
      backend.apply({ previewId: freshPreview.previewId, acknowledged: true }),
      '过期',
    )
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原文')
    assert.equal((await backend.load({})).canUndo, false)
  } finally {
    await env.cleanup()
  }
})

test('apply skips bots changed, removed or malformed after preview and keeps others safe', async () => {
  const { env, backend } = await setup()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '甲原文' })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: '乙原文' })
    await writeBot(env, { id: 'bot-c', name: '丙', folder: 'gamma', soul: '丙原文' })
    await backend.listBots({})
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b', 'bot-c'],
    })
    const changedB = bytesOf('预览后被改了')
    await fs.writeFile(join(env.botsRoot, 'beta', 'SOUL.md'), changedB)
    env.roster.remove('bot-c')
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    const byId = new Map(applied.rows.map((row) => [row.id, row]))
    assert.equal(byId.get('bot-a')?.status, 'added')
    assert.equal(byId.get('bot-b')?.status, 'skip')
    assert.match(byId.get('bot-b')?.reason ?? '', /修改/)
    assert.equal(byId.get('bot-c')?.status, 'skip')
    assert.match(byId.get('bot-c')?.reason ?? '', /名单/)
    assert.equal(applied.canUndo, true)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'gamma', 'SOUL.md'))), '丙原文')
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))),
      Array.from(changedB),
    )
    const undone = await backend.undo({})
    assert.deepEqual(
      undone.rows.map((row) => [row.id, row.status]),
      [['bot-a', 'restored']],
    )
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '甲原文')
    assert.deepEqual(
      Array.from(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))),
      Array.from(changedB),
    )
  } finally {
    await env.cleanup()
  }
})

test('backup failure or write failure leaves files untouched and cannot undo', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  const faultyFs = createFaultyFs()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原始甲' })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: '原始乙' })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      fs: faultyFs,
      now: () => 2000,
    })
    await backend.listBots({})
    const loaded = await backend.load({})

    storage.failSetWhen = (key) => key.startsWith('botRules.backup.')
    const preview1 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b'],
    })
    const applied1 = await backend.apply({ previewId: preview1.previewId, acknowledged: true })
    assert.deepEqual(
      applied1.rows.map((row) => row.status),
      ['failed', 'failed'],
    )
    assert.ok(applied1.rows.every((row) => /备份失败/.test(row.reason ?? '')))
    assert.equal(applied1.canUndo, false)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原始甲')
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))), '原始乙')
    assert.equal([...storage.map.keys()].some((key) => key.startsWith('botRules.backup.')), false)

    storage.failSetWhen = undefined
    const preview2 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b'],
    })
    faultyFs.failRenameWhen = (_from, to) => to.endsWith(join('beta', 'SOUL.md'))
    const applied2 = await backend.apply({ previewId: preview2.previewId, acknowledged: true })
    const byId = new Map(applied2.rows.map((row) => [row.id, row]))
    assert.equal(byId.get('bot-a')?.status, 'added')
    assert.equal(byId.get('bot-b')?.status, 'failed')
    assert.match(byId.get('bot-b')?.reason ?? '', /写入失败/)
    assert.equal(applied2.canUndo, true)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))), '原始乙')
    assert.deepEqual(
      (await listFiles(join(env.botsRoot, 'beta'))).every((name) => !name.includes('.tmp')),
      true,
    )
    const backups = [...storage.map.keys()].filter((key) => key.startsWith('botRules.backup.'))
    assert.equal(backups.length, 1)

    faultyFs.failRenameWhen = undefined
    const undone = await backend.undo({})
    assert.deepEqual(undone.rows.map((row) => [row.id, row.status]), [['bot-a', 'restored']])
    assert.equal(undone.canUndo, false)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原始甲')
  } finally {
    await env.cleanup()
  }
})

test('undo skips files changed after write and handles restore failure or corrupt backups', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  const faultyFs = createFaultyFs()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原始甲' })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: '原始乙' })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      fs: faultyFs,
      now: () => 3000,
    })
    await backend.listBots({})
    const loaded = await backend.load({})

    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b'],
    })
    await backend.apply({ previewId: preview.previewId, acknowledged: true })
    await fs.writeFile(join(env.botsRoot, 'beta', 'SOUL.md'), '用户后来修改')
    const undone = await backend.undo({})
    const byId = new Map(undone.rows.map((row) => [row.id, row]))
    assert.equal(byId.get('bot-a')?.status, 'restored')
    assert.equal(byId.get('bot-b')?.status, 'skip')
    assert.match(byId.get('bot-b')?.reason ?? '', /写入后/)
    assert.equal(undone.canUndo, false)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原始甲')
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))), '用户后来修改')

    const preview2 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })
    await backend.apply({ previewId: preview2.previewId, acknowledged: true })
    faultyFs.failRenameWhen = (_from, to) => to.endsWith(join('alpha', 'SOUL.md'))
    const failedUndo = await backend.undo({})
    assert.equal(failedUndo.rows[0].status, 'failed')
    assert.match(failedUndo.rows[0].reason ?? '', /恢复失败/)
    assert.equal(failedUndo.canUndo, false)
    assert.equal(
      new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))).includes(
        '回复先给结论',
      ),
      true,
    )
    faultyFs.failRenameWhen = undefined

    const preview3 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[1].id],
      botIds: ['bot-a'],
    })
    await backend.apply({ previewId: preview3.previewId, acknowledged: true })
    for (const key of [...storage.map.keys()]) {
      if (key.startsWith('botRules.backup.')) storage.map.delete(key)
    }
    const missingBackup = await backend.undo({})
    assert.equal(missingBackup.rows[0].status, 'failed')
    assert.match(missingBackup.rows[0].reason ?? '', /备份/)
    assert.equal(missingBackup.canUndo, false)
  } finally {
    await env.cleanup()
  }
})

test('previews are one-time, expired previews cannot be replayed, and operations queue serially', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原文' })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 4000,
    })
    await backend.listBots({})
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })
    const results = await Promise.allSettled([
      backend.apply({ previewId: preview.previewId, acknowledged: true }),
      backend.apply({ previewId: preview.previewId, acknowledged: true }),
    ])
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    const rejected = results.find((result) => result.status === 'rejected')
    assert.ok(rejected && rejected.status === 'rejected')
    assert.match(rejected.reason.message, new RegExp(`[${C}]`))

    await backend.undo({})
    const preview2 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })
    const applyPromise = backend.apply({ previewId: preview2.previewId, acknowledged: true })
    const undoPromise = backend.undo({})
    const [applied, undone] = await Promise.all([applyPromise, undoPromise])
    assert.equal(applied.rows[0].status, 'added')
    assert.equal(undone.rows[0].status, 'restored')
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原文')
    assert.equal(undone.canUndo, false)
  } finally {
    await env.cleanup()
  }
})

test('keeps only the latest 20 write batches and their backups', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '最初' })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 5000,
    })
    await backend.listBots({})
    let loaded = await backend.load({})
    const ruleId = loaded.rules[0].id
    const firstBatchBackupKeys: string[] = []
    for (let index = 0; index < 21; index += 1) {
      const saved = await backend.save({
        rules: [{ id: ruleId, title: '规则', body: `第 ${index + 1} 次内容` }],
        revision: loaded.revision,
      })
      loaded = { rules: saved.rules, revision: saved.revision, warnings: saved.warnings, canUndo: saved.canUndo }
      const preview = await backend.preview({
        revision: loaded.revision,
        ruleIds: [ruleId],
        botIds: ['bot-a'],
      })
      assert.ok(preview.previewId.length > 0)
      if (index === 0) {
        const backupKeysBefore = new Set(
          [...storage.map.keys()].filter((key) => key.startsWith('botRules.backup.')),
        )
        await backend.apply({ previewId: preview.previewId, acknowledged: true })
        for (const key of storage.map.keys()) {
          if (key.startsWith('botRules.backup.') && !backupKeysBefore.has(key)) {
            firstBatchBackupKeys.push(key)
          }
        }
      } else {
        const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
        assert.equal(applied.canUndo, true)
      }
    }
    const backupKeys = [...storage.map.keys()].filter((key) => key.startsWith('botRules.backup.'))
    assert.equal(backupKeys.length, 20)
    assert.equal(firstBatchBackupKeys.every((key) => !storage.map.has(key)), true)
    const batchesRaw = storage.map.get('botRules.batches') as { batches: unknown[] }
    assert.equal(batchesRaw.batches.length, 20)
    const current = new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md')))
    assert.equal(current.includes('第 21 次内容'), true)
    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.equal(undone.rows[0].status, 'restored')
    const restoredText = new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md')))
    assert.equal(restoredText.includes('第 20 次内容'), true)
  } finally {
    await env.cleanup()
  }
})

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
