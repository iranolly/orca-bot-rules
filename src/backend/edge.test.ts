import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { BLOCK_BEGIN, BLOCK_END, generateBlock } from '../core/block.ts'
import { MAX_SOUL_BYTES } from '../core/soul.ts'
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
  type TempEnv,
} from './test-helpers.ts'

const C = '\u4e00-\u9fff'

async function expectChineseError(promise: Promise<unknown>, text?: string): Promise<void> {
  try {
    await promise
    assert.fail('expected rejection')
  } catch (error) {
    assert.ok(error instanceof Error)
    assert.match(error.message, new RegExp(`[${C}]`))
    if (text) assert.match(error.message, new RegExp(text))
  }
}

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

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
}

test('covers empty, newline, CRLF, BOM, multiline and malformed SOUL.md cases with exact bytes', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 6000,
    })
    const loaded = await backend.load({})
    const rule = loaded.rules[0]
    const block = generateBlock([rule])
    const blockBytes = bytesOf(block)
    const bom = new Uint8Array([0xef, 0xbb, 0xbf])

    const expected = new Map<string, Uint8Array>()
    const fixtures: {
      id: string
      name: string
      folder: string
      soul?: Uint8Array | null
      expectedStatus: string
      expectedBytes?: Uint8Array
      reasonText?: RegExp
      directorySoul?: boolean
    }[] = [
      {
        id: 'empty',
        name: '空文件',
        folder: 'empty',
        soul: new Uint8Array(),
        expectedStatus: 'add',
        expectedBytes: blockBytes,
      },
      {
        id: 'nonewline',
        name: '无末尾换行',
        folder: 'nonewline',
        soul: bytesOf('中文第一段\n中文第二段'),
        expectedStatus: 'add',
        expectedBytes: concatBytes(bytesOf('中文第一段\n中文第二段'), bytesOf('\n'), blockBytes),
      },
      {
        id: 'crlf',
        name: 'Windows换行',
        folder: 'crlf',
        soul: bytesOf('第一行\r\n第二行\r\n'),
        expectedStatus: 'add',
        expectedBytes: concatBytes(bytesOf('第一行\r\n第二行\r\n'), blockBytes),
      },
      {
        id: 'bom',
        name: '带编码标记',
        folder: 'bom',
        soul: concatBytes(bom, bytesOf('你好\r\n')),
        expectedStatus: 'add',
        expectedBytes: concatBytes(bom, bytesOf('你好\r\n'), blockBytes),
      },
      {
        id: 'bomonly',
        name: '只有编码标记',
        folder: 'bomonly',
        soul: bom,
        expectedStatus: 'add',
        expectedBytes: concatBytes(bom, blockBytes),
      },
      {
        id: 'multi',
        name: '多段中文',
        folder: 'multi',
        soul: bytesOf('第一段\n\n第二段\n'),
        expectedStatus: 'add',
        expectedBytes: concatBytes(bytesOf('第一段\n\n第二段\n'), blockBytes),
      },
      {
        id: 'same',
        name: '已是最新',
        folder: 'same',
        soul: bytesOf(`前\n${block}\n后`),
        expectedStatus: 'same',
        expectedBytes: bytesOf(`前\n${block}\n后`),
      },
      {
        id: 'replace',
        name: '替换块',
        folder: 'replace',
        soul: concatBytes(
          bom,
          bytesOf('前\r\n'),
          bytesOf(BLOCK_BEGIN),
          bytesOf('\r\n旧正文\r\n'),
          bytesOf(BLOCK_END),
          bytesOf('\r\n后\r\n'),
        ),
        expectedStatus: 'replace',
        expectedBytes: concatBytes(
          bom,
          bytesOf('前\r\n'),
          blockBytes,
          bytesOf('\r\n后\r\n'),
        ),
      },
      {
        id: 'missing',
        name: '缺文件',
        folder: 'missing',
        soul: null,
        expectedStatus: 'skip',
        reasonText: /不存在/,
      },
      {
        id: 'dir',
        name: '非普通文件',
        folder: 'dir',
        soul: null,
        directorySoul: true,
        expectedStatus: 'skip',
        reasonText: /普通文件/,
      },
      {
        id: 'binary',
        name: '非文本',
        folder: 'binary',
        soul: new Uint8Array([0xff, 0xfe, 0x61]),
        expectedStatus: 'skip',
        reasonText: /正常中文文本/,
      },
      {
        id: 'nul',
        name: '含零字节',
        folder: 'nul',
        soul: new Uint8Array([0x61, 0, 0x62]),
        expectedStatus: 'skip',
        reasonText: /正常中文文本/,
      },
      {
        id: 'control',
        name: '含控制字符',
        folder: 'control',
        soul: new Uint8Array([0x61, 0x01, 0x62]),
        expectedStatus: 'skip',
        reasonText: /正常中文文本/,
      },
      {
        id: 'huge',
        name: '超大文件',
        folder: 'huge',
        soul: new Uint8Array(MAX_SOUL_BYTES + 1).fill(0x61),
        expectedStatus: 'skip',
        reasonText: /过大/,
      },
      {
        id: 'half-begin',
        name: '只有开始标记',
        folder: 'half-begin',
        soul: bytesOf(`${BLOCK_BEGIN}\n正文\n`),
        expectedStatus: 'skip',
        reasonText: /一半/,
      },
      {
        id: 'half-end',
        name: '只有结束标记',
        folder: 'half-end',
        soul: bytesOf(`正文\n${BLOCK_END}\n`),
        expectedStatus: 'skip',
        reasonText: /一半/,
      },
      {
        id: 'reversed',
        name: '顺序颠倒',
        folder: 'reversed',
        soul: bytesOf(`${BLOCK_END}\n正文\n${BLOCK_BEGIN}\n`),
        expectedStatus: 'skip',
        reasonText: /顺序/,
      },
      {
        id: 'multi-pair',
        name: '多对标记',
        folder: 'multi-pair',
        soul: bytesOf(`${BLOCK_BEGIN}\n一\n${BLOCK_END}\n${BLOCK_BEGIN}\n二\n${BLOCK_END}\n`),
        expectedStatus: 'skip',
        reasonText: /多对/,
      },
      {
        id: 'extra-text',
        name: '标记行带多余文字',
        folder: 'extra-text',
        soul: bytesOf(`前 ${BLOCK_BEGIN}\n${BLOCK_END}\n`),
        expectedStatus: 'skip',
        reasonText: /标记/,
      },
      {
        id: 'near',
        name: '写法近似',
        folder: 'near',
        soul: bytesOf(`<!-- orca-bot-rules:begin-->\n<!-- orca-bot-rules:end-->\n`),
        expectedStatus: 'skip',
        reasonText: /标记/,
      },
    ]

    const originalByFolder = new Map<string, Uint8Array>()
    for (const fixture of fixtures) {
      const created = await writeBot(env, {
        id: fixture.id,
        name: fixture.name,
        folder: fixture.folder,
        soul: fixture.soul ?? null,
      })
      if (fixture.directorySoul) {
        await fs.mkdir(created.soulPath, { recursive: true })
      } else if (fixture.soul) {
        originalByFolder.set(fixture.folder, fixture.soul)
      }
      if (fixture.expectedBytes) expected.set(fixture.folder, fixture.expectedBytes)
    }

    let symlinkSupported = false
    try {
      await writeBot(env, {
        id: 'link-target',
        name: '链接目标',
        folder: 'link-target',
        soul: '目标内容',
      })
      const linkBot = await writeBot(env, {
        id: 'link',
        name: '链接文件',
        folder: 'link',
        soul: null,
      })
      await fs.symlink(join(env.botsRoot, 'link-target', 'SOUL.md'), linkBot.soulPath, 'file')
      symlinkSupported = true
    } catch {
      symlinkSupported = false
      env.roster.remove('link')
      const linkDir = join(env.botsRoot, 'link')
      if (linkDir) {
        await fs.rm(join(env.botsRoot, 'link', 'bot.json'), { force: true })
        await fs.rm(linkDir, { recursive: true, force: true })
      }
    }
    const allBotIds = fixtures.map((fixture) => fixture.id)
    if (symlinkSupported) allBotIds.push('link')

    await writeBot(env, {
      id: 'unselected',
      name: '没选中的',
      folder: 'unselected',
      soul: bytesOf('未选择的内容\r\n保持不变'),
    })
    await backend.listBots({})
    const before = await snapshotTree(env.root)

    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: allBotIds,
    })
    assert.ok(preview.previewId.length > 0)
    const rows = new Map(preview.rows.map((row) => [row.id, row]))
    for (const fixture of fixtures) {
      const row = rows.get(fixture.id)
      assert.equal(row?.status, fixture.expectedStatus, `status for ${fixture.id}`)
      if (fixture.reasonText) {
        assert.match(row?.reason ?? '', fixture.reasonText, `reason for ${fixture.id}`)
      }
    }
    assert.deepEqual(await snapshotTree(env.root), before)

    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    const appliedRows = new Map(applied.rows.map((row) => [row.id, row]))
    for (const fixture of fixtures) {
      const expectedStatus =
        fixture.expectedStatus === 'add'
          ? 'added'
          : fixture.expectedStatus === 'replace'
            ? 'replaced'
            : fixture.expectedStatus
      assert.equal(appliedRows.get(fixture.id)?.status, expectedStatus, `applied ${fixture.id}`)
    }
    for (const fixture of fixtures) {
      const soulPath = join(env.botsRoot, fixture.folder, 'SOUL.md')
      if (fixture.expectedBytes) {
        assert.deepEqual(
          Array.from(await readBytes(soulPath)),
          Array.from(fixture.expectedBytes),
          `bytes for ${fixture.folder}`,
        )
      } else if (fixture.soul) {
        assert.deepEqual(
          Array.from(await readBytes(soulPath)),
          Array.from(fixture.soul),
          `unchanged for ${fixture.folder}`,
        )
      }
    }
    assert.equal(
      await fs
        .access(join(env.botsRoot, 'missing', 'SOUL.md'))
        .then(() => true)
        .catch(() => false),
      false,
    )
    if (symlinkSupported) {
      assert.equal(rows.get('link')?.status, 'skip')
      assert.match(rows.get('link')?.reason ?? '', /普通文件/)
      assert.equal(decode(await readBytes(join(env.botsRoot, 'link', 'SOUL.md'))), '目标内容')
    }

    const after = await snapshotTree(env.root)
    assert.deepEqual(after['workspace/notes.md'], before['workspace/notes.md'])
    assert.deepEqual(after['config/worker.json'], before['config/worker.json'])
    assert.deepEqual(after['bots/unselected/SOUL.md'], before['bots/unselected/SOUL.md'])
    const changed = Object.keys(after).filter((key) => after[key] !== before[key])
    const expectedChanged = fixtures
      .filter((fixture) => fixture.expectedStatus === 'add' || fixture.expectedStatus === 'replace')
      .map((fixture) => `bots/${fixture.folder}/SOUL.md`)
      .sort()
    assert.deepEqual(changed.sort(), expectedChanged)
    for (const folder of ['empty', 'nonewline', 'crlf', 'bom', 'bomonly', 'multi', 'same', 'replace']) {
      const files = await listFiles(join(env.botsRoot, folder))
      assert.equal(files.some((name) => name.includes('.tmp')), false, `no temp files in ${folder}`)
    }

    const undone = await backend.undo({})
    assert.equal(undone.canUndo, false)
    assert.equal(
      undone.rows.filter((row) => row.status === 'restored').length,
      expectedChanged.length,
    )
    for (const folder of ['empty', 'nonewline', 'crlf', 'bom', 'bomonly', 'multi', 'same', 'replace']) {
      const original = originalByFolder.get(folder)
      if (original) {
        assert.deepEqual(
          Array.from(await readBytes(join(env.botsRoot, folder, 'SOUL.md'))),
          Array.from(original),
          `restored ${folder}`,
        )
      }
    }
    assert.deepEqual(await snapshotTree(env.root), before)
  } finally {
    await env.cleanup()
  }
})

test('listBots, new preview and save invalidate old previews; renamed bots keep ids', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '甲原文' })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: null })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 7000,
    })
    await backend.listBots({})
    const loaded = await backend.load({})
    const rule = loaded.rules[0]

    const first = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    await backend.listBots({})
    await expectChineseError(
      backend.apply({ previewId: first.previewId, acknowledged: true }),
      '预览号',
    )
    assert.equal(decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '甲原文')

    const second = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    const third = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    await expectChineseError(
      backend.apply({ previewId: second.previewId, acknowledged: true }),
      '预览号',
    )
    assert.equal(third.previewId.length > 0, true)

    const disabledPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-b'],
    })
    const disabledRow = disabledPreview.rows.find((row) => row.id === 'bot-b')
    assert.equal(disabledRow?.status, 'skip')
    assert.match(disabledRow?.reason ?? '', /不存在/)
    const disabledApply = await backend.apply({
      previewId: disabledPreview.previewId,
      acknowledged: true,
    })
    assert.equal(disabledApply.rows[0].status, 'skip')
    assert.equal(disabledApply.canUndo, false)

    await fs.writeFile(
      join(env.botsRoot, 'alpha', 'bot.json'),
      JSON.stringify({ id: 'bot-a', name: '甲新名字', agent: 'claude' }),
    )
    env.roster.update('bot-a', { name: '甲新名字' })
    const renamedPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    assert.equal(renamedPreview.rows[0].name, '甲新名字')
    const renamedApply = await backend.apply({
      previewId: renamedPreview.previewId,
      acknowledged: true,
    })
    assert.equal(renamedApply.rows[0].name, '甲新名字')
    assert.equal(renamedApply.rows[0].status, 'added')

    await fs.mkdir(join(env.botsRoot, 'alpha-new'))
    await fs.writeFile(join(env.botsRoot, 'alpha-new', 'bot.json'), JSON.stringify({ id: 'bot-a', name: '甲新名字' }))
    await fs.rename(
      join(env.botsRoot, 'alpha', 'SOUL.md'),
      join(env.botsRoot, 'alpha-new', 'SOUL.md'),
    )
    await fs.rm(join(env.botsRoot, 'alpha'), { recursive: true, force: true })
    env.roster.update('bot-a', { folder: 'alpha-new', name: '甲新名字' })
    const movedPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [rule.id],
      botIds: ['bot-a'],
    })
    assert.equal(movedPreview.rows[0].status, 'same')
    assert.equal(movedPreview.rows[0].name, '甲新名字')
  } finally {
    await env.cleanup()
  }
})

test('preview, manuscript and undo persist across restarts', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '重启前原文' })
    const backend1 = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 8000,
    })
    await backend1.listBots({})
    const loaded = await backend1.load({})
    const preview = await backend1.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })
    const backend2 = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 8001,
    })
    const applied = await backend2.apply({ previewId: preview.previewId, acknowledged: true })
    assert.equal(applied.rows[0].status, 'added')
    assert.equal(applied.canUndo, true)

    const backend3 = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 8002,
    })
    const loadedAgain = await backend3.load({})
    assert.equal(loadedAgain.canUndo, true)
    const undone = await backend3.undo({})
    assert.equal(undone.rows[0].status, 'restored')
    assert.equal(undone.canUndo, false)
    assert.equal(decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '重启前原文')
  } finally {
    await env.cleanup()
  }
})

test('batch record failure rolls back writes; corrupt backup fails safely', async () => {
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
      now: () => 9000,
    })
    await backend.listBots({})
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b'],
    })
    storage.failSetWhen = (key) => key === 'botRules.batches'
    await expectChineseError(
      backend.apply({ previewId: preview.previewId, acknowledged: true }),
      '写入记录',
    )
    storage.failSetWhen = undefined
    assert.equal(decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '原始甲')
    assert.equal(decode(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))), '原始乙')
    assert.deepEqual(
      [...storage.map.keys()].filter((key) => key.startsWith('botRules.backup.')),
      [],
    )
    assert.equal(
      (await listFiles(env.botsRoot)).some((name) => name.includes('.tmp')),
      false,
    )

    const preview2 = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b'],
    })
    storage.failSetWhen = (key) => key.startsWith('botRules.backup.') && key.endsWith('.1')
    const applied2 = await backend.apply({ previewId: preview2.previewId, acknowledged: true })
    assert.equal(applied2.rows[0].status, 'added')
    assert.equal(applied2.rows[1].status, 'failed')
    assert.match(applied2.rows[1].reason ?? '', /备份失败/)
    assert.equal(applied2.canUndo, true)
    storage.failSetWhen = undefined

    const backupKey = [...storage.map.keys()].find((key) => key.startsWith('botRules.backup.')) as string
    const backup = storage.map.get(backupKey) as Record<string, unknown>
    storage.map.set(backupKey, { ...backup, sha256: 'corrupted' })
    const badUndo = await backend.undo({})
    assert.equal(badUndo.rows.length, 1)
    assert.equal(badUndo.rows[0].status, 'failed')
    assert.match(badUndo.rows[0].reason ?? '', /备份/)
    assert.equal(badUndo.canUndo, false)
    assert.equal(decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))).includes('回复先给结论'), true)
    assert.equal(decode(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))), '原始乙')
  } finally {
    await env.cleanup()
  }
})

test('unreadable storage and missing SOUL.md stay Chinese errors without side effects', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: null })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 10_000,
    })
    await backend.listBots({})
    const preview = await backend.preview({
      revision: '1',
      ruleIds: ['example-conclusion'],
      botIds: ['bot-a'],
    })
    assert.equal(preview.rows[0].status, 'skip')
    assert.match(preview.rows[0].reason ?? '', /不存在/)
    assert.equal(
      await fs
        .access(join(env.botsRoot, 'alpha', 'SOUL.md'))
        .then(() => true)
        .catch(() => false),
      false,
    )
    storage.failGetWhen = () => true
    await expectChineseError(backend.load({}), '存储')
    storage.failGetWhen = undefined
    const loaded = await backend.load({})
    const good = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })
    storage.failSetWhen = () => true
    await expectChineseError(
      backend.apply({ previewId: good.previewId, acknowledged: true }),
      '预览记录',
    )
  } finally {
    await env.cleanup()
  }
})

test('files outside selected SOUL.md stay byte-identical for save, preview, apply and undo', async () => {
  const env = await createTempEnv()
  const storage = createMemoryStorage()
  try {
    await writeBot(env, { id: 'selected', name: '选中', folder: 'selected', soul: '选中原文\r\n' })
    await writeBot(env, { id: 'other', name: '其他', folder: 'other', soul: '其他 bot 原文\r\n' })
    await writeBytes(join(env.botsRoot, 'other', 'MEMORY.md'), '记忆\r\n')
    await writeBytes(join(env.workspaceDir, 'agent-config.json'), '{"agent":"codex","mode":"strict"}\n')
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 11_000,
    })
    const before = await snapshotTree(env.root)
    const loaded = await backend.load({})
    const saved = await backend.save({
      rules: [{ id: 'r', title: '规则', body: '正文' }],
      revision: loaded.revision,
    })
    const afterSave = await snapshotTree(env.root)
    assert.deepEqual(afterSave, before)

    await backend.listBots({})
    const preview = await backend.preview({
      revision: saved.revision,
      ruleIds: ['r'],
      botIds: ['selected'],
    })
    assert.deepEqual(await snapshotTree(env.root), before)
    await backend.apply({ previewId: preview.previewId, acknowledged: true })
    const afterApply = await snapshotTree(env.root)
    const changedApply = Object.keys(afterApply).filter((key) => afterApply[key] !== before[key])
    assert.deepEqual(changedApply, ['bots/selected/SOUL.md'])
    assert.deepEqual(afterApply['bots/other/SOUL.md'], before['bots/other/SOUL.md'])
    assert.deepEqual(afterApply['bots/other/MEMORY.md'], before['bots/other/MEMORY.md'])
    assert.deepEqual(afterApply['workspace/notes.md'], before['workspace/notes.md'])
    assert.deepEqual(afterApply['workspace/agent-config.json'], before['workspace/agent-config.json'])
    assert.deepEqual(afterApply['config/worker.json'], before['config/worker.json'])
    await backend.undo({})
    assert.deepEqual(await snapshotTree(env.root), before)
  } finally {
    await env.cleanup()
  }
})

test('worker activate maps all handlers and routes storage without scanning bots', async () => {
  const { default: activate, defaultBotsRoot } = await import('../worker.ts')
  const env = await createTempEnv()
  const keys = [
    'ORCA_USER_DATA_PATH',
    'APPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'USERPROFILE',
    'HOME',
  ] as const
  const saved = new Map<string, string | undefined>()
  for (const key of keys) saved.set(key, process.env[key])
  try {
    delete process.env.ORCA_USER_DATA_PATH
    process.env.APPDATA = join(env.root, 'appdata', 'Roaming')
    process.env.XDG_CONFIG_HOME = join(env.root, 'config-home')
    process.env.XDG_DATA_HOME = join(env.root, 'data-home')
    process.env.USERPROFILE = join(env.root, 'home')
    process.env.HOME = join(env.root, 'home')
    assert.equal('ORCA_USER_DATA_PATH' in process.env, false)
    assert.equal(process.env.ORCA_USER_DATA_PATH, undefined)
    assert.throws(
      () => defaultBotsRoot(),
      (error: unknown) =>
        error instanceof Error && /无法确定当前 Orca 资料位置/.test(error.message),
    )
    const customUserData = join(env.root, 'custom-user-data')
    process.env.ORCA_USER_DATA_PATH = customUserData
    assert.equal(defaultBotsRoot(), join(customUserData, 'bots'))
    const store = new Map<string, unknown>()
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
    const fakeOrca = {
      storage: {
        get: async (key: string) => (store.has(key) ? store.get(key) : null),
        set: async (key: string, value: unknown) => {
          store.set(key, JSON.parse(JSON.stringify(value)))
        },
        delete: async (key: string) => {
          store.delete(key)
        },
      },
      panels: {
        handle: (name: string, handler: (input: unknown) => Promise<unknown>) => {
          handlers.set(name, handler)
        },
      },
    }
    activate(fakeOrca as never)
    assert.deepEqual([...handlers.keys()].sort(), ['apply', 'listBots', 'load', 'preview', 'save', 'undo'])
    const loaded = (await handlers.get('load')!({})) as { rules: Rule[]; revision: string }
    assert.equal(loaded.rules.length, 3)
    const saved = (await handlers.get('save')!({
      rules: [loaded.rules[0]],
      revision: loaded.revision,
    })) as { rules: Rule[]; revision: string }
    assert.equal(saved.rules.length, 1)
    assert.notEqual(saved.revision, loaded.revision)
    await expectChineseError(
      handlers.get('save')!({ rules: [loaded.rules[0]], revision: loaded.revision }),
      '原稿',
    )
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await env.cleanup()
  }
})
