import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend, type BackendHandlers } from './backend.ts'
import {
  bytesOf,
  createMemoryStorage,
  createTempEnv,
  readBytes,
  snapshotTree,
  writeBot,
  type MemoryStorage,
  type TempEnv,
} from './test-helpers.ts'
import {
  createOrcaBotDataSource,
  createOrcaBotRoster,
  parseLocalBotRoster,
  resolveBotRootForUserData,
  resolveOrcaBotsRoot,
  type BotRosterSource,
} from './roster.ts'

const C = '\u4e00-\u9fff'

async function expectChineseError(promise: Promise<unknown>, text?: string): Promise<void> {
  try {
    await promise
    assert.fail('expected rejection')
  } catch (error) {
    assert.ok(error instanceof Error)
    assert.match(error.message, new RegExp(`[${C}]`), `message should be Chinese: ${error.message}`)
    if (text) assert.match(error.message, new RegExp(text))
  }
}

function makeBackend(env: TempEnv, storage: MemoryStorage = createMemoryStorage()): BackendHandlers {
  return createBackend({
    botsRoot: env.botsRoot,
    roster: env.roster.source,
    storage,
    now: () => 1_000_000,
  })
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function createUserDataDir(): Promise<{ root: string; userData: string; cleanup: () => Promise<void> }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'bot-rules-roster-'))
  const userData = join(root, 'user-data')
  await fs.mkdir(userData, { recursive: true })
  return {
    root,
    userData,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  }
}

async function writeProfileIndex(
  userData: string,
  profileId = 'local-default',
  file = 'orca-profile-index.json',
): Promise<void> {
  await fs.writeFile(
    join(userData, file),
    JSON.stringify({
      schemaVersion: 1,
      activeProfileId: profileId,
      profiles: [{ id: profileId }],
    }),
  )
}

interface SqliteProfileOptions {
  values?: Record<string, unknown>
  metaProfileId?: string
  corruptHashDomain?: string
  omitTables?: boolean
}

async function writeSqliteProfile(
  userData: string,
  profileId: string,
  options: SqliteProfileOptions = {},
): Promise<string> {
  const dir = join(userData, 'profiles', profileId)
  await fs.mkdir(dir, { recursive: true })
  const dbPath = join(dir, 'profile-state.db')
  const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (
      path: string,
      options?: { readOnly?: boolean },
    ) => {
      exec(sql: string): void
      prepare(sql: string): {
        run(...params: unknown[]): unknown
        get(...params: unknown[]): unknown
      }
      close(): void
    }
  }
  const db = new DatabaseSync(dbPath)
  try {
    if (!options.omitTables) {
      db.exec(`
        CREATE TABLE profile_state_meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE profile_state_documents (
          domain TEXT PRIMARY KEY NOT NULL,
          payload TEXT NOT NULL,
          domain_version INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          content_hash TEXT NOT NULL
        );
      `)
      db.prepare(`INSERT INTO profile_state_meta (key, value) VALUES (?, ?)`).run(
        'profile_id',
        options.metaProfileId ?? profileId,
      )
      const insert = db.prepare(
        `INSERT INTO profile_state_documents
          (domain, payload, domain_version, revision, updated_at, content_hash)
         VALUES (?, ?, 1, 1, 1, ?)`,
      )
      for (const [domain, value] of Object.entries(options.values ?? {})) {
        const payload = JSON.stringify(value)
        const hash =
          options.corruptHashDomain === domain ? '0'.repeat(64) : sha256Text(payload)
        insert.run(domain, payload, hash)
      }
    }
  } finally {
    db.close()
  }
  return dbPath
}

function rosterBot(id: string, name: string, folder: string, hostId = 'local'): Record<string, unknown> {
  return { id, name, folder, hostId }
}

test('roster reads local SQLite profile state and ignores non-local hosts and stale JSON', async () => {
  const temp = await createUserDataDir()
  try {
    await writeProfileIndex(temp.userData, 'profile-1')
    const dbPath = await writeSqliteProfile(temp.userData, 'profile-1', {
      values: {
        bots: [
          rosterBot('bot-a', '甲', 'alpha'),
          rosterBot('bot-remote', '远端', 'remote-home', 'ssh:other'),
        ],
        botsNewerAgents: [rosterBot('bot-b', '乙', 'beta')],
        botsUnreadable: [],
        botOrder: ['bot-a', 'bot-b'],
      },
    })
    const legacyPath = join(temp.userData, 'profiles', 'profile-1', 'orca-data.json')
    await fs.writeFile(
      legacyPath,
      JSON.stringify({ bots: [rosterBot('bot-stale', '已删残留', 'stale')] }),
    )
    const source = createOrcaBotRoster({ userDataDir: temp.userData })
    const robot = await source()
    const entries = parseLocalBotRoster(robot)
    assert.deepEqual(
      entries.map((entry) => [entry.id, entry.name, entry.folder, entry.hostId]),
      [
        ['bot-a', '甲', 'alpha', 'local'],
        ['bot-b', '乙', 'beta', 'local'],
      ],
    )
    assert.equal(await fs.stat(dbPath).then((stat) => stat.isFile()), true)
  } finally {
    await temp.cleanup()
  }
})

test('roster uses the backup index and supports legacy profile JSON when no database exists', async () => {
  const backupTemp = await createUserDataDir()
  const legacyTemp = await createUserDataDir()
  try {
    await writeProfileIndex(backupTemp.userData, 'profile-backup', 'orca-profile-index.json.bak')
    await fs.writeFile(join(backupTemp.userData, 'orca-profile-index.json'), '{broken')
    await writeSqliteProfile(backupTemp.userData, 'profile-backup', {
      values: { bots: [rosterBot('bot-backup', '备份索引', 'backup-bot')] },
    })
    const backupEntries = parseLocalBotRoster(
      await createOrcaBotRoster({ userDataDir: backupTemp.userData })(),
    )
    assert.deepEqual(
      backupEntries.map((entry) => entry.id),
      ['bot-backup'],
    )

    await writeProfileIndex(legacyTemp.userData, 'legacy-profile')
    const legacyDir = join(legacyTemp.userData, 'profiles', 'legacy-profile')
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(
      join(legacyDir, 'orca-data.json'),
      JSON.stringify({ bots: [rosterBot('bot-legacy', '旧版', 'legacy-bot')] }),
    )
    const legacyEntries = parseLocalBotRoster(
      await createOrcaBotRoster({ userDataDir: legacyTemp.userData })(),
    )
    assert.deepEqual(
      legacyEntries.map((entry) => entry.id),
      ['bot-legacy'],
    )

    const rootTemp = await createUserDataDir()
    try {
      await fs.writeFile(
        join(rootTemp.userData, 'orca-data.json'),
        JSON.stringify({ bots: [rosterBot('bot-root', '根目录旧版', 'root-bot')] }),
      )
      const rootEntries = parseLocalBotRoster(
        await createOrcaBotRoster({ userDataDir: rootTemp.userData })(),
      )
      assert.deepEqual(
        rootEntries.map((entry) => entry.id),
        ['bot-root'],
      )
    } finally {
      await rootTemp.cleanup()
    }
  } finally {
    await backupTemp.cleanup()
    await legacyTemp.cleanup()
  }
})

test('roster refuses missing, corrupt, mismatched or database-startup states without falling back', async () => {
  const missingTemp = await createUserDataDir()
  const missingFileTemp = await createUserDataDir()
  const corruptTemp = await createUserDataDir()
  const mismatchTemp = await createUserDataDir()
  const badIndexTemp = await createUserDataDir()
  const noTablesTemp = await createUserDataDir()
  try {
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: missingTemp.userData })(),
      '名单',
    )

    await writeProfileIndex(missingFileTemp.userData, 'missing-profile')
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: missingFileTemp.userData })(),
      '名单',
    )

    await writeProfileIndex(corruptTemp.userData, 'corrupt-profile')
    await writeSqliteProfile(corruptTemp.userData, 'corrupt-profile', {
      values: { bots: [rosterBot('bot-corrupt', '损坏', 'corrupt')] },
      corruptHashDomain: 'bots',
    })
    const staleDir = join(corruptTemp.userData, 'profiles', 'corrupt-profile')
    await fs.writeFile(
      join(staleDir, 'orca-data.json'),
      JSON.stringify({ bots: [rosterBot('bot-stale', '旧文件', 'stale')] }),
    )
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: corruptTemp.userData })(),
      '名单',
    )

    await writeProfileIndex(mismatchTemp.userData, 'mismatch-profile')
    await writeSqliteProfile(mismatchTemp.userData, 'mismatch-profile', {
      values: { bots: [rosterBot('bot-mismatch', '身份不符', 'mismatch')] },
      metaProfileId: 'other-profile',
    })
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: mismatchTemp.userData })(),
      '名单',
    )

    await fs.writeFile(
      join(badIndexTemp.userData, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'missing-profile', profiles: [] }),
    )
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: badIndexTemp.userData })(),
      '名单',
    )

    await writeProfileIndex(noTablesTemp.userData, 'no-tables')
    await writeSqliteProfile(noTablesTemp.userData, 'no-tables', { omitTables: true })
    await expectChineseError(
      createOrcaBotRoster({ userDataDir: noTablesTemp.userData })(),
      '名单',
    )
  } finally {
    await missingTemp.cleanup()
    await missingFileTemp.cleanup()
    await corruptTemp.cleanup()
    await mismatchTemp.cleanup()
    await badIndexTemp.cleanup()
    await noTablesTemp.cleanup()
  }
})

test('roster parsing allows duplicate names but rejects malformed and ambiguous entries', () => {
  const sameName = parseLocalBotRoster({
    bots: [
      rosterBot('id-one', '同名', 'folder-one'),
      rosterBot('id-two', '同名', 'folder-two'),
    ],
  })
  assert.equal(sameName.length, 2)
  assert.deepEqual(
    sameName.map((entry) => entry.id),
    ['id-one', 'id-two'],
  )

  const remoteOnly = parseLocalBotRoster({
    bots: [rosterBot('remote', '远端', 'remote-folder', 'ssh:host')],
    botsNewerAgents: [],
  })
  assert.deepEqual(remoteOnly, [])

  const invalidInputs: unknown[] = [
    null,
    { bots: 'not-array' },
    { bots: [rosterBot('a', '甲', 'a'), rosterBot('a', '乙', 'b')] },
    { bots: [rosterBot('a', '甲', 'same'), rosterBot('b', '乙', 'same')] },
    { bots: [rosterBot('', '甲', 'a')] },
    { bots: [{ id: 'a', name: '甲', folder: 'a' }] },
    { bots: [{ id: 'a', name: '甲', folder: '../escape', hostId: 'local' }] },
    { bots: [{ id: 'a', name: '', folder: 'a', hostId: 'local' }] },
    { bots: [], botsUnreadable: [rosterBot('bad', '坏', 'bad')] },
    { bots: [], botsUnreadable: 'bad' },
  ]
  for (const input of invalidInputs) {
    assert.throws(
      () => parseLocalBotRoster(input),
      (error: unknown) =>
        error instanceof Error &&
        new RegExp(`[${C}]`).test(error.message) &&
        /名单/.test(error.message),
    )
  }
})

test('deleted bot leftovers stay invisible and untouched through list, preview, apply and undo', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '甲原文\r\n' })
    const leftover = await writeBot(env, {
      id: 'bot-leftover',
      name: '已删残留',
      folder: 'leftover',
      soul: bytesOf('残留原文\r\n'),
      register: false,
    })
    await writeBot(env, { id: 'bot-b', name: '乙', folder: 'beta', soul: '乙原文\r\n' })
    const leftoverBefore = await readBytes(leftover.soulPath)
    const backend = makeBackend(env)

    const listed = await backend.listBots({})
    assert.deepEqual(
      listed.bots.map((bot) => bot.id),
      ['bot-a', 'bot-b'],
    )

    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-b', 'bot-leftover'],
    })
    const previewRows = new Map(preview.rows.map((row) => [row.id, row]))
    assert.equal(previewRows.get('bot-a')?.status, 'add')
    assert.equal(previewRows.get('bot-b')?.status, 'add')
    assert.equal(previewRows.get('bot-leftover')?.status, 'skip')
    assert.match(previewRows.get('bot-leftover')?.reason ?? '', /名单/)
    assert.deepEqual(await readBytes(leftover.soulPath), leftoverBefore)

    const beforeApply = await snapshotTree(env.root)
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    const applyRows = new Map(applied.rows.map((row) => [row.id, row]))
    assert.equal(applyRows.get('bot-a')?.status, 'added')
    assert.equal(applyRows.get('bot-b')?.status, 'added')
    assert.equal(applyRows.get('bot-leftover')?.status, 'skip')
    assert.match(applyRows.get('bot-leftover')?.reason ?? '', /名单/)
    assert.deepEqual(await readBytes(leftover.soulPath), leftoverBefore)
    const afterApply = await snapshotTree(env.root)
    assert.equal(afterApply['bots/leftover/SOUL.md'], beforeApply['bots/leftover/SOUL.md'])
    assert.equal(afterApply['bots/leftover/bot.json'], beforeApply['bots/leftover/bot.json'])

    const writtenB = await readBytes(join(env.botsRoot, 'beta', 'SOUL.md'))
    env.roster.remove('bot-b')
    const listedAgain = await backend.listBots({})
    assert.deepEqual(
      listedAgain.bots.map((bot) => bot.id),
      ['bot-a'],
    )
    const undone = await backend.undo({})
    const undoRows = new Map(undone.rows.map((row) => [row.id, row]))
    assert.equal(undoRows.get('bot-a')?.status, 'restored')
    assert.equal(undoRows.get('bot-b')?.status, 'skip')
    assert.match(undoRows.get('bot-b')?.reason ?? '', /名单/)
    assert.equal(undone.canUndo, false)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '甲原文\r\n')
    assert.deepEqual(await readBytes(join(env.botsRoot, 'beta', 'SOUL.md')), writtenB)
    assert.deepEqual(await readBytes(leftover.soulPath), leftoverBefore)
    assert.equal(await fs.stat(join(env.botsRoot, 'leftover', 'bot.json')).then(() => true), true)
  } finally {
    await env.cleanup()
  }
})

test('preview then roster deletion skips only that bot and leaves its files unchanged', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '甲原文' })
    const removed = await writeBot(env, {
      id: 'bot-removed',
      name: '将删除',
      folder: 'removed',
      soul: '删除前原文\r\n',
    })
    const beforeRemoved = await readBytes(removed.soulPath)
    const backend = makeBackend(env)
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a', 'bot-removed'],
    })
    assert.equal(preview.rows.find((row) => row.id === 'bot-removed')?.status, 'add')

    env.roster.remove('bot-removed')
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    const rows = new Map(applied.rows.map((row) => [row.id, row]))
    assert.equal(rows.get('bot-a')?.status, 'added')
    assert.equal(rows.get('bot-removed')?.status, 'skip')
    assert.match(rows.get('bot-removed')?.reason ?? '', /名单/)
    assert.deepEqual(await readBytes(removed.soulPath), beforeRemoved)
    assert.equal(
      new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))).includes(
        '回复先给结论',
      ),
      true,
    )
  } finally {
    await env.cleanup()
  }
})

test('roster source failure and ambiguous roster refuse all handlers without fallback or damage', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '甲原文' })
    const backend = makeBackend(env)
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-a'],
    })

    env.roster.fail = true
    await expectChineseError(backend.listBots({}), '名单')
    await expectChineseError(
      backend.preview({
        revision: loaded.revision,
        ruleIds: [loaded.rules[0].id],
        botIds: ['bot-a'],
      }),
      '名单',
    )
    await expectChineseError(
      backend.apply({ previewId: preview.previewId, acknowledged: true }),
      '名单',
    )
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '甲原文')

    env.roster.fail = false
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    assert.equal(applied.rows[0].status, 'added')

    env.roster.fail = true
    await expectChineseError(backend.undo({}), '名单')
    assert.equal(
      new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))).includes(
        '回复先给结论',
      ),
      true,
    )

    env.roster.fail = false
    const undone = await backend.undo({})
    assert.equal(undone.rows[0].status, 'restored')
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))), '甲原文')

    const originalRecords = env.roster.records.map((record) => ({ ...record }))
    env.roster.records.push({
      id: 'bot-a',
      name: '重复编号',
      folder: 'alpha-dup',
      hostId: 'local',
    })
    await writeBot(env, {
      id: 'bot-a',
      name: '重复编号',
      folder: 'alpha-dup',
      soul: '重复目录',
      register: false,
    })
    await expectChineseError(backend.listBots({}), '名单')
    await expectChineseError(
      backend.preview({
        revision: loaded.revision,
        ruleIds: [loaded.rules[0].id],
        botIds: ['bot-a'],
      }),
      '名单',
    )
    env.roster.records = originalRecords
  } finally {
    await env.cleanup()
  }
})

test('duplicate display names are separate by id and identity mismatch is never written or restored', async () => {
  const env = await createTempEnv()
  try {
    const one = await writeBot(env, { id: 'id-one', name: '同名', folder: 'same-one', soul: '一号\r\n' })
    const two = await writeBot(env, { id: 'id-two', name: '同名', folder: 'same-two', soul: '二号\n' })
    const backend = makeBackend(env)
    const listed = await backend.listBots({})
    assert.deepEqual(
      listed.bots.map((bot) => bot.id).sort(),
      ['id-one', 'id-two'],
    )
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['id-one', 'id-two', 'missing-id'],
    })
    assert.equal(preview.rows.find((row) => row.id === 'missing-id')?.status, 'skip')
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    assert.equal(applied.rows.find((row) => row.id === 'id-one')?.status, 'added')
    assert.equal(applied.rows.find((row) => row.id === 'id-two')?.status, 'added')
    assert.equal(
      new TextDecoder().decode(await readBytes(one.soulPath)).startsWith('一号\r\n'),
      true,
    )
    assert.equal(
      new TextDecoder().decode(await readBytes(two.soulPath)).startsWith('二号\n'),
      true,
    )
    await backend.undo({})
    assert.deepEqual(await readBytes(one.soulPath), bytesOf('一号\r\n'))
    assert.deepEqual(await readBytes(two.soulPath), bytesOf('二号\n'))

    const changed = await writeBot(env, {
      id: 'bot-x',
      name: '叉',
      folder: 'x-home',
      soul: '叉原文',
    })
    const originalSoul = await readBytes(changed.soulPath)
    await fs.writeFile(
      join(changed.dir, 'bot.json'),
      JSON.stringify({ id: 'other-id', name: '叉', agent: 'claude' }),
    )
    const afterChange = await backend.listBots({})
    const disabled = afterChange.bots.find((bot) => bot.id === 'bot-x')
    assert.match(disabled?.disabledReason ?? '', /身份|目录/)
    const badPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-x'],
    })
    assert.equal(badPreview.rows[0].status, 'skip')
    assert.match(badPreview.rows[0].reason ?? '', /身份|目录/)
    const badApply = await backend.apply({ previewId: badPreview.previewId, acknowledged: true })
    assert.equal(badApply.rows[0].status, 'skip')
    assert.deepEqual(await readBytes(changed.soulPath), originalSoul)

    await fs.writeFile(
      join(changed.dir, 'bot.json'),
      JSON.stringify({ id: 'bot-x', name: '叉', agent: 'claude' }),
    )
    const goodPreview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['bot-x'],
    })
    await backend.apply({ previewId: goodPreview.previewId, acknowledged: true })
    const written = await readBytes(changed.soulPath)
    await fs.writeFile(
      join(changed.dir, 'bot.json'),
      JSON.stringify({ id: 'other-id', name: '叉', agent: 'claude' }),
    )
    const badUndo = await backend.undo({})
    assert.equal(badUndo.rows[0].status, 'skip')
    assert.match(badUndo.rows[0].reason ?? '', /身份|目录/)
    assert.deepEqual(await readBytes(changed.soulPath), written)

    const missingDirBot = await writeBot(env, {
      id: 'bot-y',
      name: '目录缺失',
      folder: 'y-home',
      soul: '原文',
    })
    await fs.rm(missingDirBot.dir, { recursive: true, force: true })
    const listAfterMissing = await backend.listBots({})
    assert.match(
      listAfterMissing.bots.find((bot) => bot.id === 'bot-y')?.disabledReason ?? '',
      /身份|目录/,
    )
  } finally {
    await env.cleanup()
  }
})

test('empty roster never falls back to directory scanning', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, {
      id: 'ghost',
      name: '目录残留',
      folder: 'ghost',
      soul: '残留内容\r\n',
      register: false,
    })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: async () => ({ bots: [] }),
      storage: createMemoryStorage(),
      now: () => 1_000_000,
    })
    assert.deepEqual(await backend.listBots({}), { bots: [] })
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['ghost'],
    })
    assert.equal(preview.rows[0].status, 'skip')
    assert.match(preview.rows[0].reason ?? '', /名单/)
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    assert.equal(applied.rows[0].status, 'skip')
    assert.equal(applied.canUndo, false)
    assert.equal(new TextDecoder().decode(await readBytes(join(env.botsRoot, 'ghost', 'SOUL.md'))), '残留内容\r\n')
  } finally {
    await env.cleanup()
  }
})

test('remote host roster entries cannot target local bot folders', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, {
      id: 'remote-1',
      name: '远端同名',
      folder: 'remote-folder',
      soul: '远端不应触碰\r\n',
      register: false,
    })
    const source: BotRosterSource = async () => ({
      bots: [
        rosterBot('remote-1', '远端', 'remote-folder', 'ssh:host'),
      ],
    })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: source,
      storage: createMemoryStorage(),
      now: () => 1_000_000,
    })
    assert.deepEqual(await backend.listBots({}), { bots: [] })
    const loaded = await backend.load({})
    const preview = await backend.preview({
      revision: loaded.revision,
      ruleIds: [loaded.rules[0].id],
      botIds: ['remote-1'],
    })
    assert.equal(preview.rows[0].status, 'skip')
    assert.match(preview.rows[0].reason ?? '', /名单/)
    const applied = await backend.apply({ previewId: preview.previewId, acknowledged: true })
    assert.equal(applied.rows[0].status, 'skip')
    assert.equal(
      new TextDecoder().decode(await readBytes(join(env.botsRoot, 'remote-folder', 'SOUL.md'))),
      '远端不应触碰\r\n',
    )
  } finally {
    await env.cleanup()
  }
})

test('bot root follows Orca standard and custom userData mapping and rejects invalid locations', async () => {
  const temp = await createUserDataDir()
  const keys = [
    'ORCA_USER_DATA_PATH',
    'APPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'USERPROFILE',
    'HOME',
  ] as const
  const fakeHome = join(temp.root, 'fake-home')
  const fakeAppData = join(temp.root, 'fake-appdata', 'Roaming')
  const fakeConfigHome = join(temp.root, 'fake-config')
  const fakeXdgDataHome = join(temp.root, 'fake-xdg-data')
  const custom = join(temp.root, 'custom-data')
  const platformAppData =
    process.platform === 'win32'
      ? fakeAppData
      : process.platform === 'darwin'
        ? join(fakeHome, 'Library', 'Application Support')
        : fakeConfigHome
  const canonicalBotsRoot = join(fakeHome, '.orca', 'bots')
  const saved = new Map<string, string | undefined>()
  try {
    for (const key of keys) saved.set(key, process.env[key])
    process.env.APPDATA = fakeAppData
    process.env.XDG_CONFIG_HOME = fakeConfigHome
    process.env.XDG_DATA_HOME = fakeXdgDataHome
    process.env.USERPROFILE = fakeHome
    process.env.HOME = fakeHome

    const standardRoots = [
      join(platformAppData, 'orca'),
      join(platformAppData, 'orca-dev'),
      join(fakeHome, '.orca'),
      join(fakeXdgDataHome, 'Orca'),
    ]
    for (const root of standardRoots) {
      assert.equal(resolveBotRootForUserData(root), canonicalBotsRoot)
    }
    assert.equal(resolveBotRootForUserData(join(fakeHome, '.orca-abcdef12')), canonicalBotsRoot)
    assert.equal(
      resolveBotRootForUserData(join(fakeHome, '.orca-not-a-hash')),
      join(fakeHome, '.orca-not-a-hash', 'bots'),
    )
    assert.equal(resolveBotRootForUserData(custom), join(custom, 'bots'))

    process.env.ORCA_USER_DATA_PATH = custom
    assert.equal(resolveOrcaBotsRoot(), join(custom, 'bots'))
    process.env.ORCA_USER_DATA_PATH = join(platformAppData, 'orca')
    assert.equal(resolveOrcaBotsRoot(), canonicalBotsRoot)
    delete process.env.ORCA_USER_DATA_PATH
    assert.equal('ORCA_USER_DATA_PATH' in process.env, false)
    assert.throws(
      () => resolveOrcaBotsRoot(),
      (error: unknown) =>
        error instanceof Error && /无法确定当前 Orca 资料位置/.test(error.message),
    )
    await expectChineseError(createOrcaBotRoster()(), '无法确定当前 Orca 资料位置')
    await expectChineseError(createOrcaBotDataSource()(), '无法确定当前 Orca 资料位置')

    const rootPath = process.platform === 'win32' ? 'C:\\' : '/'
    for (const invalid of ['relative/data', '', '   ', `${custom} `, rootPath]) {
      process.env.ORCA_USER_DATA_PATH = invalid
      assert.throws(
        () => resolveOrcaBotsRoot(),
        (error: unknown) =>
          error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) && /资料/.test(error.message),
      )
    }
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await temp.cleanup()
  }
})

test('legacy previews and write batches without data binding are rejected safely', async () => {
  const env = await createTempEnv()
  try {
    await writeBot(env, { id: 'bot-a', name: '甲', folder: 'alpha', soul: '原文\r\n' })
    const storage = createMemoryStorage({
      'botRules.previews': {
        version: 1,
        previews: {
          legacy: {
            id: 'legacy',
            createdAt: 1,
            expiresAt: 9_999_999,
            revision: '1',
            ruleIds: ['example-conclusion'],
            botIds: ['bot-a'],
            block: '旧预览内容',
            warnings: [],
            targets: [],
          },
        },
      },
      'botRules.batches': {
        version: 1,
        batches: [
          {
            id: 'legacy-batch',
            createdAt: 1,
            revision: '1',
            entries: [
              {
                botId: 'bot-a',
                botName: '甲',
                folder: 'alpha',
                backupKey: 'legacy-backup',
                beforeHash: 'before',
                afterHash: 'after',
                beforeSize: 1,
                afterSize: 1,
              },
            ],
            rows: [],
            undone: false,
          },
        ],
      },
    })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage,
      now: () => 1_000_000,
    })
    await expectChineseError(
      backend.apply({ previewId: 'legacy', acknowledged: true }),
      '预览',
    )
    await expectChineseError(backend.undo({}), '资料')
    assert.equal(
      new TextDecoder().decode(await readBytes(join(env.botsRoot, 'alpha', 'SOUL.md'))),
      '原文\r\n',
    )
    const batches = storage.map.get('botRules.batches') as {
      batches: Array<{ undone?: boolean }>
    }
    assert.equal(batches.batches[0]?.undone, false)
  } finally {
    await env.cleanup()
  }
})
