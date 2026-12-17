import { afterEach, assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { mountTestPanel, type TestPanel } from './testing/panel-harness.ts'
import { createBackend, type BackendStorage } from './backend/backend.ts'
import {
  STORAGE_KEY_LIMIT,
  STORAGE_TOTAL_LIMIT_BYTES,
  STORAGE_VALUE_LIMIT_BYTES,
  serializedEntryBytes,
  serializedObjectBytes
} from './backend/backup-storage.ts'
import { createOrcaBotRoster } from './backend/roster.ts'
import {
  createMemoryStorage,
  createTempEnv,
  readBytes,
  snapshotTree,
  writeBot
} from './backend/test-helpers.ts'
import { generateBlock } from './core/block.ts'
import activateWorker from './worker.ts'

const panelModule = {}
function mockHost(options: { requests: Record<string, (input: unknown) => unknown> }) {
  return options
}
async function mount(
  _module: unknown,
  options: { host: { requests: Record<string, (input: unknown) => unknown> } }
): Promise<TestPanel> {
  return await mountTestPanel({ requests: options.host.requests })
}

let mounted: TestPanel | undefined

afterEach(async () => {
  const current = mounted
  mounted = undefined
  if (current) await current.unmount()
})

function requestsFor(backend: ReturnType<typeof createBackend>) {
  return {
    load: (input: unknown) => backend.load(input),
    save: (input: unknown) => backend.save(input),
    listBots: (input: unknown) => backend.listBots(input),
    preview: (input: unknown) => backend.preview(input),
    apply: (input: unknown) => backend.apply(input),
    undo: (input: unknown) => backend.undo(input)
  }
}

function seededManuscript(rules: { id: string; title: string; body: string }[]) {
  return {
    'botRules.manuscript': {
      version: 1,
      rules,
      revision: '1',
      revisionNumber: 1
    }
  }
}

interface SimulatedRosterBot {
  id: string
  name: string
  folder: string
  hostId?: string
}

interface SimulatedOrcaData {
  userDataDir: string
  profileId: string
  dbPath: string
  indexPath: string
  setBots: (bots: SimulatedRosterBot[]) => Promise<void>
  corruptRoster: () => Promise<void>
}

interface SqliteLike {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): unknown }
  close(): void
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

// Matches Orca 1.4.311: profile-state.db has profile_state_meta(profile_id) and
// profile_state_documents rows whose content_hash is the SHA-256 of the UTF-8 payload.
async function writeProfileState(
  dbPath: string,
  profileId: string,
  bots: SimulatedRosterBot[]
): Promise<void> {
  const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (path: string) => SqliteLike
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      DROP TABLE IF EXISTS profile_state_documents;
      DROP TABLE IF EXISTS profile_state_meta;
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
      profileId
    )
    db.prepare(`INSERT INTO profile_state_meta (key, value) VALUES (?, ?)`).run('revision', '1')
    const insert = db.prepare(
      `INSERT INTO profile_state_documents
        (domain, payload, domain_version, revision, updated_at, content_hash)
       VALUES (?, ?, 1, 1, 1, ?)`
    )
    const docs: Record<string, unknown> = {
      bots: bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        hostId: bot.hostId ?? 'local',
        folder: bot.folder,
        folderWorkspaceId: `fw-${bot.folder}`,
        agent: 'claude',
        avatar: null,
        paused: false,
        createdAt: 1,
        updatedAt: 1
      })),
      botsNewerAgents: [],
      botsUnreadable: [],
      settings: { uiLanguage: 'zh' }
    }
    for (const [domain, value] of Object.entries(docs)) {
      const payload = JSON.stringify(value)
      insert.run(domain, payload, sha256Hex(payload))
    }
  } finally {
    db.close()
  }
}

function profileEntry(id: string, name: string) {
  return {
    id,
    name,
    avatar: { kind: 'initials', initials: 'P', color: 'neutral' },
    kind: 'local',
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1
  }
}

class RealLimitStorage implements BackendStorage {
  readonly map = new Map<string, unknown>()
  readonly sizes = new Map<string, number>()
  maxValueBytes = 0
  maxTotalBytes = 0
  maxKeys = 0

  async get(key: string): Promise<unknown> {
    return this.map.has(key)
      ? (JSON.parse(JSON.stringify(this.map.get(key))) as unknown)
      : null
  }

  async set(key: string, value: unknown): Promise<void> {
    const compact = JSON.stringify(value)
    if (compact === undefined) throw new Error('value is not JSON-serializable')
    const valueBytes = Buffer.byteLength(compact, 'utf8')
    this.maxValueBytes = Math.max(this.maxValueBytes, valueBytes)
    if (valueBytes > STORAGE_VALUE_LIMIT_BYTES) {
      throw new Error(`value exceeds ${STORAGE_VALUE_LIMIT_BYTES} bytes`)
    }
    if (!this.map.has(key) && this.map.size >= STORAGE_KEY_LIMIT) {
      throw new Error(`storage exceeds the ${STORAGE_KEY_LIMIT}-key limit`)
    }
    const entryBytes = serializedEntryBytes(key, value)
    const nextSizes = new Map(this.sizes)
    nextSizes.set(key, entryBytes)
    const nextTotal = serializedObjectBytes(nextSizes).bytes
    if (nextTotal > STORAGE_TOTAL_LIMIT_BYTES) {
      throw new Error(`storage exceeds ${STORAGE_TOTAL_LIMIT_BYTES} bytes`)
    }
    this.map.set(key, JSON.parse(JSON.stringify(value)) as unknown)
    this.sizes.set(key, entryBytes)
    this.maxTotalBytes = Math.max(this.maxTotalBytes, nextTotal)
    this.maxKeys = Math.max(this.maxKeys, this.map.size)
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key)
    this.sizes.delete(key)
  }

  backupSnapshot(): string {
    return JSON.stringify(
      [...this.map.entries()]
        .filter(
          ([key]) =>
            key.startsWith('botRules.backup.') || key.startsWith('botRules.chunk.')
        )
        .sort(([a], [b]) => a.localeCompare(b))
    )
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

async function createSimulatedOrcaData(
  root: string,
  bots: SimulatedRosterBot[],
  options: { legacyBots?: SimulatedRosterBot[]; userDataDir?: string } = {}
): Promise<SimulatedOrcaData> {
  const userDataDir = options.userDataDir ?? join(root, 'orca-user-data')
  const profileId = 'local-default'
  const profileDir = join(userDataDir, 'profiles', profileId)
  await fs.mkdir(profileDir, { recursive: true })
  const indexPath = join(userDataDir, 'orca-profile-index.json')
  const dbPath = join(profileDir, 'profile-state.db')
  await fs.writeFile(
    indexPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        activeProfileId: profileId,
        profiles: [profileEntry(profileId, 'Personal')]
      },
      null,
      2
    )
  )
  const legacy = JSON.stringify({ bots: options.legacyBots ?? [] })
  await fs.writeFile(join(userDataDir, 'orca-data.json'), legacy)
  await fs.writeFile(join(profileDir, 'orca-data.json'), legacy)
  await writeProfileState(dbPath, profileId, bots)
  return {
    userDataDir,
    profileId,
    dbPath,
    indexPath,
    async setBots(next) {
      await writeProfileState(dbPath, profileId, next)
    },
    async corruptRoster() {
      const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
        DatabaseSync: new (path: string) => SqliteLike
      }
      const db = new DatabaseSync(dbPath)
      try {
        db.prepare(`UPDATE profile_state_documents SET content_hash = ? WHERE domain = ?`).run(
          '0'.repeat(64),
          'bots'
        )
      } finally {
        db.close()
      }
    }
  }
}

const WORKER_ENV_KEYS = [
  'ORCA_USER_DATA_PATH',
  'APPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'USERPROFILE',
  'HOME'
] as const

type WorkerEnvKey = (typeof WORKER_ENV_KEYS)[number]

async function withWorkerEnv(
  overrides: Partial<Record<WorkerEnvKey, string>>,
  run: () => Promise<void>
): Promise<void> {
  const saved = new Map<WorkerEnvKey, string | undefined>()
  for (const key of WORKER_ENV_KEYS) {
    saved.set(key, process.env[key])
    const value = overrides[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await run()
  } finally {
    for (const key of WORKER_ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function writeBotAt(
  botsRoot: string,
  options: { id: string; name: string; folder: string; soul: string }
): Promise<{ dir: string; soulPath: string }> {
  const dir = join(botsRoot, options.folder)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    join(dir, 'bot.json'),
    JSON.stringify({ id: options.id, name: options.name, agent: 'claude' })
  )
  const soulPath = join(dir, 'SOUL.md')
  await fs.writeFile(soulPath, options.soul, 'utf8')
  return { dir, soulPath }
}

function simulatedPlatformPaths(root: string) {
  const fakeHome = join(root, 'fake-home')
  const fakeAppData = join(root, 'fake-appdata', 'Roaming')
  const fakeConfigHome = join(root, 'fake-config')
  const fakeXdgDataHome = join(root, 'fake-xdg-data')
  const platformAppData =
    process.platform === 'win32'
      ? fakeAppData
      : process.platform === 'darwin'
        ? join(fakeHome, 'Library', 'Application Support')
        : fakeConfigHome
  const defaultUserData = join(platformAppData, 'orca')
  const env = {
    APPDATA: fakeAppData,
    XDG_CONFIG_HOME: fakeConfigHome,
    XDG_DATA_HOME: fakeXdgDataHome,
    USERPROFILE: fakeHome,
    HOME: fakeHome
  }
  return { fakeHome, fakeAppData, fakeConfigHome, fakeXdgDataHome, defaultUserData, env }
}

async function setSimulatedActiveProfile(
  sim: SimulatedOrcaData,
  activeId: string,
  profileIds: string[]
): Promise<void> {
  await fs.writeFile(
    sim.indexPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        activeProfileId: activeId,
        profiles: profileIds.map((id) => profileEntry(id, id))
      },
      null,
      2
    )
  )
}

async function createSimulatedProfile(
  sim: SimulatedOrcaData,
  profileId: string,
  bots: SimulatedRosterBot[],
  profileIds: string[]
): Promise<string> {
  const profileDir = join(sim.userDataDir, 'profiles', profileId)
  await fs.mkdir(profileDir, { recursive: true })
  const dbPath = join(profileDir, 'profile-state.db')
  await writeProfileState(dbPath, profileId, bots)
  await fs.writeFile(join(profileDir, 'orca-data.json'), JSON.stringify({ bots: [] }))
  await setSimulatedActiveProfile(sim, profileId, profileIds)
  return dbPath
}

function activateWorkerRequests(storage: BackendStorage) {
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  activateWorker({
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        await storage.set(key, value)
      },
      delete: async (key: string) => {
        await storage.delete(key)
      }
    },
    panels: {
      handle: (name: string, handler: (input: unknown) => Promise<unknown>) => {
        handlers.set(name, handler)
      }
    }
  } as never)
  const route = (name: string) => (input: unknown) => {
    const handler = handlers.get(name)
    if (!handler) throw new Error(`worker handler missing: ${name}`)
    return handler(input)
  }
  return {
    load: route('load'),
    save: route('save'),
    listBots: route('listBots'),
    preview: route('preview'),
    apply: route('apply'),
    undo: route('undo')
  }
}

test('模拟自定义资料与默认副本同编号同目录时，侧栏只读写自定义资料目录', async () => {
  const env = await createTempEnv()
  try {
    const fakeHome = join(env.root, 'fake-home')
    const fakeAppData = join(env.root, 'fake-appdata', 'Roaming')
    const fakeConfigHome = join(env.root, 'fake-config')
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const defaultCopy = await writeBotAt(join(fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认副本原文\r\n'
    })
    const customCopy = await writeBotAt(join(sim.userDataDir, 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义副本原文\n'
    })
    const beforeDefault = await readBytes(defaultCopy.soulPath)
    const beforeCustom = await readBytes(customCopy.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv(
      {
        ORCA_USER_DATA_PATH: sim.userDataDir,
        APPDATA: fakeAppData,
        XDG_CONFIG_HOME: fakeConfigHome,
        USERPROFILE: fakeHome,
        HOME: fakeHome
      },
      async () => {
        const backend = activateWorkerRequests(createMemoryStorage())
        const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
        mounted = view

        await view.select({ type: 'Tabs' }, 'sync')
        await view.press({ role: 'button', text: '读取本机 bot' })
        const box = view.find({ type: 'Checkbox', label: '小助手' })
        assert.ok(box && !box.disabled)
        await view.toggle({ type: 'Checkbox', label: '小助手' })
        await view.press({ role: 'button', text: '生成预览' })
        assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))
        await view.press({ role: 'button', text: '确认写入 1 个 bot' })

        const customText = new TextDecoder().decode(await readBytes(customCopy.soulPath))
        assert.ok(customText.startsWith('自定义副本原文\n'))
        assert.ok(customText.includes('### 1. 回复先给结论'))
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

        await view.press({ role: 'button', text: '撤销这次写入' })
        assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
        assert.deepEqual(view.errors, [])
        assert.deepEqual(view.refusals, [])
        assert.deepEqual(view.warnings, [])
      }
    )
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 在自定义资料只有自定义副本时正常选择，且不创建默认目录', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [
      { id: 'bot-a', name: '小助手', folder: 'alpha' },
      { id: 'bot-b', name: '未选助手', folder: 'beta' }
    ]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const customBotsRoot = join(sim.userDataDir, 'bots')
    const alpha = await writeBotAt(customBotsRoot, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义唯一副本\n'
    })
    const beta = await writeBotAt(customBotsRoot, {
      id: 'bot-b',
      name: '未选助手',
      folder: 'beta',
      soul: '自定义未选副本\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeBeta = await readBytes(beta.soulPath)
    const beforeIndex = await readBytes(sim.indexPath)
    const beforeDb = await readBytes(sim.dbPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: sim.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view

      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ type: 'Checkbox', label: '小助手' })?.disabled === false)
      assert.ok(view.find({ type: 'Checkbox', label: '未选助手' })?.disabled === false)
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })

      const customText = new TextDecoder().decode(await readBytes(alpha.soulPath))
      assert.ok(customText.startsWith('自定义唯一副本\n'))
      assert.ok(customText.includes('### 1. 回复先给结论'))
      assert.deepEqual(await readBytes(beta.soulPath), beforeBeta)
      assert.deepEqual(await readBytes(sim.indexPath), beforeIndex)
      assert.deepEqual(await readBytes(sim.dbPath), beforeDb)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      const defaultExists = await fs
        .stat(join(paths.fakeHome, '.orca'))
        .then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')
      assert.equal(defaultExists, false)

      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
      assert.deepEqual(await readBytes(beta.soulPath), beforeBeta)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 在自定义资料缺少或身份异常副本时置灰，不改默认副本', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认副本原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeDefault = await readBytes(defaultCopy.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: sim.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      const missingBox = view.find({ type: 'Checkbox', label: '小助手' })
      assert.ok(missingBox?.disabled)
      assert.match(String(missingBox?.props.description), /不可用.*身份|不可用.*目录/)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

      const customCopy = await writeBotAt(join(sim.userDataDir, 'bots'), {
        id: 'different-id',
        name: '小助手',
        folder: 'alpha',
        soul: '自定义异常副本\n'
      })
      const beforeCustom = await readBytes(customCopy.soulPath)
      await view.press({ role: 'button', text: '刷新列表' })
      const mismatchBox = view.find({ type: 'Checkbox', label: '小助手' })
      assert.ok(mismatchBox?.disabled)
      assert.match(String(mismatchBox?.props.description), /不可用.*身份|不可用.*目录/)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 在资料位置无效或名单歧义时中文拒绝，不退回默认副本', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const customCopy = await writeBotAt(join(sim.userDataDir, 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义副本原文\n'
    })
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认副本原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeDefault = await snapshotTree(join(paths.fakeHome, '.orca'))
    const beforeDefaultCopy = await readBytes(defaultCopy.soulPath)
    const beforeCustom = await readBytes(customCopy.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const beforeIndex = await readBytes(sim.indexPath)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: sim.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')

      process.env.ORCA_USER_DATA_PATH = 'relative-data'
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /读取失败/ }))
      assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
      assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefault)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

      process.env.ORCA_USER_DATA_PATH = '  '
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
      assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)

      process.env.ORCA_USER_DATA_PATH = sim.userDataDir
      await sim.corruptRoster()
      const corruptedDb = await readBytes(sim.dbPath)
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /读取本机 bot 名单失败/ }))
      assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefault)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.deepEqual(await readBytes(sim.dbPath), corruptedDb)

      await sim.setBots([...localBots, { id: 'bot-a', name: '重复编号', folder: 'beta' }])
      const ambiguousDb = await readBytes(sim.dbPath)
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /读取本机 bot 名单失败/ }))
      assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefault)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
      assert.deepEqual(await readBytes(sim.dbPath), ambiguousDb)

      process.env.ORCA_USER_DATA_PATH = join(env.root, 'missing-user-data')
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /读取本机 bot 名单失败/ }))
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefault)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustom)
      assert.deepEqual(await readBytes(sim.indexPath), beforeIndex)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('默认标准资料下 worker 使用 ~/.orca/bots，不触碰自定义或其他副本', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [
      { id: 'bot-a', name: '小助手', folder: 'alpha' },
      { id: 'bot-b', name: '未选助手', folder: 'beta' }
    ]
    const sim = await createSimulatedOrcaData(env.root, localBots, {
      userDataDir: paths.defaultUserData
    })
    const defaultBotsRoot = join(paths.fakeHome, '.orca', 'bots')
    const alpha = await writeBotAt(defaultBotsRoot, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认资料原文\n'
    })
    const beta = await writeBotAt(defaultBotsRoot, {
      id: 'bot-b',
      name: '未选助手',
      folder: 'beta',
      soul: '默认未选原文\n'
    })
    const decoy = await writeBotAt(join(env.root, 'decoy-bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '干扰副本原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeBeta = await readBytes(beta.soulPath)
    const beforeDecoy = await readBytes(decoy.soulPath)
    const beforeIndex = await readBytes(sim.indexPath)
    const beforeDb = await readBytes(sim.dbPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: paths.defaultUserData }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ type: 'Checkbox', label: '小助手' })?.disabled === false)
      assert.ok(view.find({ type: 'Checkbox', label: '未选助手' })?.disabled === false)
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })
      const written = new TextDecoder().decode(await readBytes(alpha.soulPath))
      assert.ok(written.startsWith('默认资料原文\n'))
      assert.ok(written.includes('### 1. 回复先给结论'))
      assert.deepEqual(await readBytes(beta.soulPath), beforeBeta)
      assert.deepEqual(await readBytes(decoy.soulPath), beforeDecoy)
      assert.deepEqual(await readBytes(sim.indexPath), beforeIndex)
      assert.deepEqual(await readBytes(sim.dbPath), beforeDb)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
      assert.deepEqual(await readBytes(decoy.soulPath), beforeDecoy)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 启动时缺少 ORCA_USER_DATA_PATH 不猜默认位置，提示中文并保留上次撤销', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const defaultSim = await createSimulatedOrcaData(env.root, localBots, {
      userDataDir: paths.defaultUserData
    })
    const customSim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认位置原文\r\n'
    })
    const customCopy = await writeBotAt(join(customSim.userDataDir, 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义位置原文\n'
    })
    await fs.writeFile(
      join(env.configDir, 'proxy.json'),
      '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n'
    )
    const beforeDefaultCopy = await readBytes(defaultCopy.soulPath)
    const beforeDefaultData = await snapshotTree(defaultSim.userDataDir)
    const beforeDefaultOrca = await snapshotTree(join(paths.fakeHome, '.orca'))
    const beforeCustomCopy = await readBytes(customCopy.soulPath)
    const beforeCustomData = await snapshotTree(customSim.userDataDir)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const storage = createMemoryStorage()

    await withWorkerEnv(
      { ...paths.env, ORCA_USER_DATA_PATH: customSim.userDataDir },
      async () => {
        const backend = activateWorkerRequests(storage)
        const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
        mounted = view
        await view.select({ type: 'Tabs' }, 'sync')
        await view.press({ role: 'button', text: '读取本机 bot' })
        assert.ok(view.find({ type: 'Checkbox', label: '小助手' })?.disabled === false)
        await view.toggle({ type: 'Checkbox', label: '小助手' })
        await view.press({ role: 'button', text: '生成预览' })
        await view.press({ role: 'button', text: '确认写入 1 个 bot' })
        assert.ok(view.find({ text: '写入结果' }))
        assert.notDeepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(view.errors, [])
        assert.deepEqual(view.refusals, [])
        assert.deepEqual(view.warnings, [])
        await view.unmount()
        mounted = undefined
      }
    )
    const writtenCustom = await readBytes(customCopy.soulPath)
    const afterWriteCustomData = await snapshotTree(customSim.userDataDir)
    const beforeBackup = backupEntriesSnapshot(storage)
    assert.ok(JSON.parse(beforeBackup).length > 0)
    const writtenBatches = storedBatches(storage)
    assert.equal(writtenBatches[writtenBatches.length - 1]?.undone, false)

    await withWorkerEnv({ ...paths.env }, async () => {
      assert.equal('ORCA_USER_DATA_PATH' in process.env, false)
      assert.equal(process.env.ORCA_USER_DATA_PATH, undefined)
      const backend = activateWorkerRequests(storage)
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

      await view.press({ role: 'button', text: '读取本机 bot' })
      assert.ok(view.find({ text: /读取失败/ }))
      assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
      assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)
      assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
      assert.deepEqual(await readBytes(customCopy.soulPath), writtenCustom)
      assert.deepEqual(await snapshotTree(customSim.userDataDir), afterWriteCustomData)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
      assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: /撤销失败/ }))
      assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
      assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
      assert.deepEqual(await readBytes(customCopy.soulPath), writtenCustom)
      assert.deepEqual(await snapshotTree(customSim.userDataDir), afterWriteCustomData)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
      assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.equal(backupEntriesSnapshot(storage), beforeBackup)
      const failedUndoBatches = storedBatches(storage)
      assert.equal(failedUndoBatches[failedUndoBatches.length - 1]?.undone, false)

      process.env.ORCA_USER_DATA_PATH = customSim.userDataDir
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: '撤销结果' }))
      assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
      assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
      assert.deepEqual(await snapshotTree(customSim.userDataDir), beforeCustomData)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
      assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
      assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      const undoneBatches = storedBatches(storage)
      assert.equal(undoneBatches[undoneBatches.length - 1]?.undone, true)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 在预览后丢失 ORCA_USER_DATA_PATH 时拒绝写入，不碰任何副本，恢复后可写入撤销', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const defaultSim = await createSimulatedOrcaData(env.root, localBots, {
      userDataDir: paths.defaultUserData
    })
    const customSim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认位置原文\r\n'
    })
    const customCopy = await writeBotAt(join(customSim.userDataDir, 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义位置原文\n'
    })
    await fs.writeFile(
      join(env.configDir, 'proxy.json'),
      '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n'
    )
    const beforeDefaultCopy = await readBytes(defaultCopy.soulPath)
    const beforeDefaultData = await snapshotTree(defaultSim.userDataDir)
    const beforeDefaultOrca = await snapshotTree(join(paths.fakeHome, '.orca'))
    const beforeCustomCopy = await readBytes(customCopy.soulPath)
    const beforeCustomData = await snapshotTree(customSim.userDataDir)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const storage = createMemoryStorage()

    await withWorkerEnv(
      { ...paths.env, ORCA_USER_DATA_PATH: customSim.userDataDir },
      async () => {
        const backend = activateWorkerRequests(storage)
        const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
        mounted = view
        await view.select({ type: 'Tabs' }, 'sync')
        await view.press({ role: 'button', text: '读取本机 bot' })
        await view.toggle({ type: 'Checkbox', label: '小助手' })
        await view.press({ role: 'button', text: '生成预览' })
        assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))

        delete process.env.ORCA_USER_DATA_PATH
        assert.equal('ORCA_USER_DATA_PATH' in process.env, false)
        assert.equal(process.env.ORCA_USER_DATA_PATH, undefined)
        await view.press({ role: 'button', text: '确认写入 1 个 bot' })
        assert.ok(view.find({ text: /写入失败/ }))
        assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
        assert.equal(view.find({ text: '写入结果' }), null)
        assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
        assert.equal(view.find({ role: 'button', text: '确认写入 1 个 bot' }), null)
        assert.equal(storage.map.has('botRules.batches'), false)
        assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(await snapshotTree(customSim.userDataDir), beforeCustomData)
        assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
        assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

        process.env.ORCA_USER_DATA_PATH = customSim.userDataDir
        await view.press({ role: 'button', text: '生成预览' })
        assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))
        await view.press({ role: 'button', text: '确认写入 1 个 bot' })
        assert.ok(view.find({ text: '写入结果' }))
        assert.notDeepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
        assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

        await view.press({ role: 'button', text: '撤销这次写入' })
        assert.ok(view.find({ text: '撤销结果' }))
        assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
        assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(await snapshotTree(customSim.userDataDir), beforeCustomData)
        assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
        assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
        assert.deepEqual(view.errors, [])
        assert.deepEqual(view.refusals, [])
        assert.deepEqual(view.warnings, [])
      }
    )
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('worker 在撤销前丢失 ORCA_USER_DATA_PATH 时拒绝撤销并保留备份，恢复后可撤销', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const defaultSim = await createSimulatedOrcaData(env.root, localBots, {
      userDataDir: paths.defaultUserData
    })
    const customSim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '默认位置原文\r\n'
    })
    const customCopy = await writeBotAt(join(customSim.userDataDir, 'bots'), {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '自定义位置原文\n'
    })
    await fs.writeFile(
      join(env.configDir, 'proxy.json'),
      '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n'
    )
    const beforeDefaultCopy = await readBytes(defaultCopy.soulPath)
    const beforeDefaultData = await snapshotTree(defaultSim.userDataDir)
    const beforeDefaultOrca = await snapshotTree(join(paths.fakeHome, '.orca'))
    const beforeCustomCopy = await readBytes(customCopy.soulPath)
    const beforeCustomData = await snapshotTree(customSim.userDataDir)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const storage = createMemoryStorage()

    await withWorkerEnv(
      { ...paths.env, ORCA_USER_DATA_PATH: customSim.userDataDir },
      async () => {
        const backend = activateWorkerRequests(storage)
        const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
        mounted = view
        await view.select({ type: 'Tabs' }, 'sync')
        await view.press({ role: 'button', text: '读取本机 bot' })
        await view.toggle({ type: 'Checkbox', label: '小助手' })
        await view.press({ role: 'button', text: '生成预览' })
        await view.press({ role: 'button', text: '确认写入 1 个 bot' })
        assert.ok(view.find({ text: '写入结果' }))
        const writtenCustom = await readBytes(customCopy.soulPath)
        assert.notDeepEqual(writtenCustom, beforeCustomCopy)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        const afterWriteCustomData = await snapshotTree(customSim.userDataDir)
        const beforeBackup = backupEntriesSnapshot(storage)
        assert.ok(JSON.parse(beforeBackup).length > 0)
        const writtenBatches = storedBatches(storage)
        assert.equal(writtenBatches[writtenBatches.length - 1]?.undone, false)

        delete process.env.ORCA_USER_DATA_PATH
        assert.equal('ORCA_USER_DATA_PATH' in process.env, false)
        assert.equal(process.env.ORCA_USER_DATA_PATH, undefined)
        await view.press({ role: 'button', text: '撤销这次写入' })
        assert.ok(view.find({ text: /撤销失败/ }))
        assert.ok(view.find({ text: /无法确定当前 Orca 资料位置/ }))
        assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
        assert.deepEqual(await readBytes(customCopy.soulPath), writtenCustom)
        assert.deepEqual(await snapshotTree(customSim.userDataDir), afterWriteCustomData)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
        assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
        assert.equal(backupEntriesSnapshot(storage), beforeBackup)
        const failedUndoBatches = storedBatches(storage)
        assert.equal(failedUndoBatches[failedUndoBatches.length - 1]?.undone, false)

        process.env.ORCA_USER_DATA_PATH = customSim.userDataDir
        await view.press({ role: 'button', text: '撤销这次写入' })
        assert.ok(view.find({ text: '撤销结果' }))
        assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
        assert.deepEqual(await readBytes(customCopy.soulPath), beforeCustomCopy)
        assert.deepEqual(await snapshotTree(customSim.userDataDir), beforeCustomData)
        assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefaultCopy)
        assert.deepEqual(await snapshotTree(defaultSim.userDataDir), beforeDefaultData)
        assert.deepEqual(await snapshotTree(join(paths.fakeHome, '.orca')), beforeDefaultOrca)
        assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
        assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
        const undoneBatches = storedBatches(storage)
        assert.equal(undoneBatches[undoneBatches.length - 1]?.undone, true)
        assert.deepEqual(view.errors, [])
        assert.deepEqual(view.refusals, [])
        assert.deepEqual(view.warnings, [])
      }
    )
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

function backupEntriesSnapshot(storage: { map: Map<string, unknown> }): string {
  return JSON.stringify(
    [...storage.map.entries()]
      .filter(
        ([key]) =>
          key.startsWith('botRules.backup.') || key.startsWith('botRules.chunk.')
      )
      .sort(([left], [right]) => left.localeCompare(right))
  )
}

function storedBatches(storage: { map: Map<string, unknown> }): Array<{ undone?: boolean }> {
  const raw = storage.map.get('botRules.batches')
  assert.ok(raw && typeof raw === 'object' && 'batches' in raw)
  return (raw as { batches: Array<{ undone?: boolean }> }).batches
}

test('预览后切换 Orca 资料目录时安全拒绝写入，所有副本和配置不变', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [
      { id: 'bot-a', name: '小助手', folder: 'alpha' },
      { id: 'bot-b', name: '未选助手', folder: 'beta' }
    ]
    const simA = await createSimulatedOrcaData(join(env.root, 'data-a'), localBots)
    const simB = await createSimulatedOrcaData(join(env.root, 'data-b'), localBots)
    const aAlpha = await writeBotAt(join(simA.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '资料甲原文\n'
    })
    const aBeta = await writeBotAt(join(simA.userDataDir, 'bots'), {
      id: 'bot-b', name: '未选助手', folder: 'beta', soul: '甲未选原文\n'
    })
    const bAlpha = await writeBotAt(join(simB.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '资料乙原文\n'
    })
    const bBeta = await writeBotAt(join(simB.userDataDir, 'bots'), {
      id: 'bot-b', name: '未选助手', folder: 'beta', soul: '乙未选原文\n'
    })
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '默认副本原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const snaps = {
      aAlpha: await readBytes(aAlpha.soulPath),
      aBeta: await readBytes(aBeta.soulPath),
      bAlpha: await readBytes(bAlpha.soulPath),
      bBeta: await readBytes(bBeta.soulPath),
      defaultCopy: await readBytes(defaultCopy.soulPath),
      aIndex: await readBytes(simA.indexPath),
      aDb: await readBytes(simA.dbPath),
      bIndex: await readBytes(simB.indexPath),
      bDb: await readBytes(simB.dbPath),
      workspace: await snapshotTree(env.workspaceDir),
      config: await snapshotTree(env.configDir)
    }

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: simA.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))

      process.env.ORCA_USER_DATA_PATH = simB.userDataDir
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })
      assert.ok(view.find({ text: /写入失败/ }))
      assert.ok(view.find({ text: /Orca 资料已切换/ }))
      assert.equal(view.find({ text: '写入结果' }), null)
      assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
      assert.deepEqual(await readBytes(aAlpha.soulPath), snaps.aAlpha)
      assert.deepEqual(await readBytes(aBeta.soulPath), snaps.aBeta)
      assert.deepEqual(await readBytes(bAlpha.soulPath), snaps.bAlpha)
      assert.deepEqual(await readBytes(bBeta.soulPath), snaps.bBeta)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), snaps.defaultCopy)
      assert.deepEqual(await readBytes(simA.indexPath), snaps.aIndex)
      assert.deepEqual(await readBytes(simA.dbPath), snaps.aDb)
      assert.deepEqual(await readBytes(simB.indexPath), snaps.bIndex)
      assert.deepEqual(await readBytes(simB.dbPath), snaps.bDb)
      assert.deepEqual(await snapshotTree(env.workspaceDir), snaps.workspace)
      assert.deepEqual(await snapshotTree(env.configDir), snaps.config)

      // A preview after switching must also reject until the list is read again.
      await view.press({ role: 'button', text: '生成预览' })
      assert.ok(view.find({ text: /预览失败/ }))
      assert.ok(view.find({ text: /请重新读取本机 bot 后再预览/ }))
      assert.deepEqual(await readBytes(aAlpha.soulPath), snaps.aAlpha)
      assert.deepEqual(await readBytes(bAlpha.soulPath), snaps.bAlpha)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), snaps.defaultCopy)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('预览后切换当前资料档案时安全拒绝写入，文件和配置不变', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const alpha = await writeBotAt(join(sim.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '档案原资料\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: sim.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))

      await createSimulatedProfile(sim, 'profile-other', localBots, [
        'local-default',
        'profile-other'
      ])
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })
      assert.ok(view.find({ text: /写入失败/ }))
      assert.ok(view.find({ text: /Orca 资料已切换/ }))
      assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('写入后切换 Orca 资料目录时拒绝撤销且保留写入，切回后可撤销', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const simA = await createSimulatedOrcaData(join(env.root, 'data-a'), localBots)
    const simB = await createSimulatedOrcaData(join(env.root, 'data-b'), localBots)
    const aAlpha = await writeBotAt(join(simA.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '甲资料原文\n'
    })
    const bAlpha = await writeBotAt(join(simB.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '乙资料原文\n'
    })
    const defaultCopy = await writeBotAt(join(paths.fakeHome, '.orca', 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '默认副本原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeA = await readBytes(aAlpha.soulPath)
    const beforeB = await readBytes(bAlpha.soulPath)
    const beforeDefault = await readBytes(defaultCopy.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: simA.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })
      const writtenA = await readBytes(aAlpha.soulPath)
      assert.notDeepEqual(writtenA, beforeA)
      assert.ok(new TextDecoder().decode(writtenA).startsWith('甲资料原文\n'))
      assert.deepEqual(await readBytes(bAlpha.soulPath), beforeB)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)

      process.env.ORCA_USER_DATA_PATH = simB.userDataDir
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: /撤销失败/ }))
      assert.ok(view.find({ text: /当前 Orca 资料与写入时不同/ }))
      assert.deepEqual(await readBytes(aAlpha.soulPath), writtenA)
      assert.deepEqual(await readBytes(bAlpha.soulPath), beforeB)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

      process.env.ORCA_USER_DATA_PATH = simA.userDataDir
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: '撤销结果' }))
      assert.deepEqual(await readBytes(aAlpha.soulPath), beforeA)
      assert.deepEqual(await readBytes(bAlpha.soulPath), beforeB)
      assert.deepEqual(await readBytes(defaultCopy.soulPath), beforeDefault)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('写入后切换当前资料档案时拒绝撤销且保留写入，切回后可撤销', async () => {
  const env = await createTempEnv()
  try {
    const paths = simulatedPlatformPaths(env.root)
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(join(env.root, 'custom'), localBots)
    const alpha = await writeBotAt(join(sim.userDataDir, 'bots'), {
      id: 'bot-a', name: '小助手', folder: 'alpha', soul: '切换档案原文\n'
    })
    const proxyPath = join(env.configDir, 'proxy.json')
    await fs.writeFile(proxyPath, '{"proxy":"http://127.0.0.1:7890","pac":false}\r\n')
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)

    await withWorkerEnv({ ...paths.env, ORCA_USER_DATA_PATH: sim.userDataDir }, async () => {
      const backend = activateWorkerRequests(createMemoryStorage())
      const view = await mount(panelModule, { host: mockHost({ requests: backend }) })
      mounted = view
      await view.select({ type: 'Tabs' }, 'sync')
      await view.press({ role: 'button', text: '读取本机 bot' })
      await view.toggle({ type: 'Checkbox', label: '小助手' })
      await view.press({ role: 'button', text: '生成预览' })
      await view.press({ role: 'button', text: '确认写入 1 个 bot' })
      const written = await readBytes(alpha.soulPath)
      assert.notDeepEqual(written, beforeAlpha)

      await createSimulatedProfile(sim, 'profile-other', localBots, [
        'local-default',
        'profile-other'
      ])
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: /撤销失败/ }))
      assert.ok(view.find({ text: /当前 Orca 资料与写入时不同/ }))
      assert.deepEqual(await readBytes(alpha.soulPath), written)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

      await setSimulatedActiveProfile(sim, 'local-default', ['local-default', 'profile-other'])
      await view.press({ role: 'button', text: '撤销这次写入' })
      assert.ok(view.find({ text: '撤销结果' }))
      assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
      assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
      assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
      assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
    })
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('从三条内置例到预览、写入与撤销的完整流程只在临时模拟 bot 中进行', async () => {
  const env = await createTempEnv()
  try {
    const alpha = await writeBot(env, {
      id: 'bot-1001',
      name: '小助手',
      soul: '原有设定一\n'
    })
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beta = await writeBot(env, {
      id: 'bot-1002',
      name: '研究助手',
      soul:
        '<!-- orca-bot-rules:begin -->\n## 公共规则\n\n### 1. 旧规则\n旧内容\n<!-- orca-bot-rules:end -->\n尾部内容。\n'
    })
    const beforeBeta = await readBytes(beta.soulPath)
    await writeBot(env, { id: 'bot-1003', name: '缺文件助手', soul: null })

    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(),
      now: () => 1_000_000
    })
    const initial = await backend.load({})
    assert.deepEqual(
      initial.rules.map((rule) => rule.title),
      ['回复先给结论', '改动前先说明', '完成后说明结果']
    )

    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    assert.ok(view.find({ text: '回复先给结论' }))
    assert.ok(view.find({ text: '改动前先说明' }))
    assert.ok(view.find({ text: '完成后说明结果' }))

    await view.select({ type: 'Tabs' }, 'sync')
    assert.ok(view.find({ text: /尚未读取本机 bot/ }))
    await view.press({ role: 'button', text: '读取本机 bot' })

    assert.ok(view.find({ type: 'Checkbox', label: '小助手' }))
    assert.ok(view.find({ type: 'Checkbox', label: '研究助手' }))
    const missingBot = view.find({ type: 'Checkbox', label: '缺文件助手' })
    assert.ok(missingBot?.disabled)
    assert.ok(String(missingBot?.props.description).includes('不可用'))

    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.toggle({ type: 'Checkbox', label: '研究助手' })

    // Move the third preset to the top with the keyboard handle, then preview: order becomes [3, 1, 2].
    await view.pressKey({ role: 'button', label: /完成后说明结果/ }, 'ArrowUp')
    await view.pressKey({ role: 'button', label: /完成后说明结果/ }, 'ArrowUp')
    await view.press({ role: 'button', text: '生成预览' })

    const expectedBlock = generateBlock([
      initial.rules[2],
      initial.rules[0],
      initial.rules[1]
    ])
    assert.equal(view.find({ type: 'CodeView' })?.props.code, expectedBlock)
    assert.ok(view.find({ text: '新增' }))
    assert.ok(view.find({ text: '替换' }))
    assert.ok(view.find({ role: 'button', text: '确认写入 2 个 bot' }))

    // Preview writes nothing.
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await readBytes(beta.soulPath), beforeBeta)

    await view.press({ role: 'button', text: '确认写入 2 个 bot' })

    const afterAlpha = new TextDecoder().decode(await readBytes(alpha.soulPath))
    assert.ok(afterAlpha.startsWith('原有设定一\n'))
    assert.ok(afterAlpha.includes(expectedBlock))
    const afterBeta = new TextDecoder().decode(await readBytes(beta.soulPath))
    assert.equal(afterBeta, `${expectedBlock}\n尾部内容。\n`)

    assert.ok(view.find({ text: '写入结果' }))
    assert.ok(
      view.find({
        text: '合计 2 个 bot：已新增 1 · 已替换 1 · 已是最新 0 · 已跳过 0 · 失败 0'
      })
    )
    assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

    await view.press({ role: 'button', text: '撤销这次写入' })
    assert.ok(view.find({ text: '撤销结果' }))
    assert.ok(view.find({ text: '合计 2 个 bot：已恢复 2 · 已跳过 0 · 失败 0' }))
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await readBytes(beta.soulPath), beforeBeta)
    assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('三条内置预设保存、预览、写入后再次预览显示已是最新，不重复追加', async () => {
  const env = await createTempEnv()
  try {
    const bot = await writeBot(env, {
      id: 'bot-5001',
      name: '小助手',
      soul: '原有设定\n'
    })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(),
      now: () => 5_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.press({ role: 'button', text: '保存原稿' })
    assert.ok(view.find({ text: /原稿已保存/ }))

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))

    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    const written = new TextDecoder().decode(await readBytes(bot.soulPath))
    assert.ok(written.startsWith('原有设定\n'))
    assert.equal(written.split('<!-- orca-bot-rules:begin -->').length - 1, 1)

    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ text: '已是最新' }))
    const confirmAfter = view.find({ role: 'button', text: /确认写入/ })
    assert.equal(confirmAfter?.text, '确认写入 0 个 bot')
    assert.equal(confirmAfter?.disabled, true)
    assert.equal(new TextDecoder().decode(await readBytes(bot.soulPath)), written)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('普通正文含 orca-bot-rules 经保存、预览、写入后仍可识别并可继续替换', async () => {
  const env = await createTempEnv()
  try {
    const bot = await writeBot(env, {
      id: 'bot-6001',
      name: '小助手',
      soul: '原有说明也提到 orca-bot-rules 插件。\n'
    })
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(
        seededManuscript([{ id: 'prose-1', title: '旧标题', body: '旧正文。' }])
      ),
      now: () => 6_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.press(view.findAll({ role: 'button', text: '编辑' })[0])
    await view.type({ type: 'Input', label: '规则标题' }, '关于 orca-bot-rules 的说明', {
      replace: true
    })
    await view.type(
      { type: 'Textarea', label: '规则正文' },
      '正文提到 orca-bot-rules，但只是普通文字。',
      { replace: true }
    )
    await view.press({ role: 'button', text: '完成编辑' })
    await view.press({ role: 'button', text: '保存原稿' })
    assert.ok(view.find({ text: /原稿已保存/ }))
    assert.deepEqual((await backend.load({})).rules, [
      {
        id: 'prose-1',
        title: '关于 orca-bot-rules 的说明',
        body: '正文提到 orca-bot-rules，但只是普通文字。'
      }
    ])

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(
      String(view.find({ type: 'CodeView' })?.props.code).includes(
        '正文提到 orca-bot-rules，但只是普通文字。'
      )
    )
    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    const firstText = new TextDecoder().decode(await readBytes(bot.soulPath))
    assert.ok(firstText.startsWith('原有说明也提到 orca-bot-rules 插件。\n'))
    assert.ok(firstText.includes('### 1. 关于 orca-bot-rules 的说明'))
    assert.equal(firstText.split('<!-- orca-bot-rules:begin -->').length - 1, 1)

    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ text: '已是最新' }))
    assert.equal(view.find({ text: /标记写法/ }), null)

    await view.select({ type: 'Tabs' }, 'rules')
    await view.press(view.findAll({ role: 'button', text: '编辑' })[0])
    await view.type(
      { type: 'Textarea', label: '规则正文' },
      '更新后仍只写普通文字 orca-bot-rules。',
      { replace: true }
    )
    await view.press({ role: 'button', text: '完成编辑' })
    await view.press({ role: 'button', text: '保存原稿' })
    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ text: '替换' }))
    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    const secondText = new TextDecoder().decode(await readBytes(bot.soulPath))
    assert.ok(secondText.startsWith('原有说明也提到 orca-bot-rules 插件。\n'))
    assert.ok(secondText.includes('更新后仍只写普通文字 orca-bot-rules。'))
    assert.equal(secondText.includes('正文提到 orca-bot-rules，但只是普通文字。'), false)
    assert.equal(secondText.split('<!-- orca-bot-rules:begin -->').length - 1, 1)

    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ text: '已是最新' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('真实后台拦截精确重复并显示阻止原因，不写入任何文件', async () => {
  const env = await createTempEnv()
  try {
    const bot = await writeBot(env, {
      id: 'bot-2001',
      name: '小助手',
      soul: '原有内容\n'
    })
    const before = await readBytes(bot.soulPath)
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(
        seededManuscript([
          { id: 'dup-1', title: '回复先给结论', body: '每次回复先给结论。' },
          { id: 'dup-2', title: '回复先给结论副本', body: '每次回复先给结论。' }
        ])
      ),
      now: () => 2_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })

    assert.ok(view.find({ text: /正文重复/ }))
    assert.ok(view.find({ text: '已阻止' }))
    assert.equal(view.find({ role: 'button', text: /确认写入/ }), null)
    assert.deepEqual(await readBytes(bot.soulPath), before)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('真实后台的疑似冲突需要勾选已看过提示后再写入，并可从结果撤销', async () => {
  const env = await createTempEnv()
  try {
    const bot = await writeBot(env, {
      id: 'bot-3001',
      name: '小助手',
      soul: '原有内容\n'
    })
    const before = await readBytes(bot.soulPath)
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: env.roster.source,
      storage: createMemoryStorage(
        seededManuscript([
          { id: 'conflict-1', title: '提交前运行测试', body: '提交前必须运行测试。' },
          { id: 'conflict-2', title: '提交前禁止测试', body: '提交前禁止运行测试。' }
        ])
      ),
      now: () => 3_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })

    assert.ok(view.find({ text: /疑似冲突/ }))
    const confirm = view.find({ role: 'button', text: '确认写入 1 个 bot' })
    assert.ok(confirm?.disabled)
    await view.toggle({ type: 'Checkbox', label: '已看过提示' })
    assert.ok(!view.find({ role: 'button', text: '确认写入 1 个 bot' })?.disabled)

    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    assert.ok(view.find({ text: '写入结果' }))
    assert.ok(view.find({ text: '合计 1 个 bot：已新增 1 · 已替换 0 · 已是最新 0 · 已跳过 0 · 失败 0' }))
    const written = new TextDecoder().decode(await readBytes(bot.soulPath))
    assert.ok(written.startsWith('原有内容\n'))
    assert.ok(written.includes('### 1. 提交前运行测试'))
    assert.ok(written.includes('### 2. 提交前禁止测试'))

    await view.press({ role: 'button', text: '撤销这次写入' })
    assert.ok(view.find({ text: '撤销结果' }))
    assert.deepEqual(await readBytes(bot.soulPath), before)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('模拟 Orca 当前资料：名单筛选、选中与未选、已删残留、预览后删除且其他内容和配置不变', async () => {
  const env = await createTempEnv()
  try {
    const localBots: SimulatedRosterBot[] = [
      { id: 'bot-a', name: '小助手', folder: 'alpha' },
      { id: 'bot-b', name: '研究助手', folder: 'beta' },
      { id: 'bot-c', name: '未选助手', folder: 'gamma' },
      { id: 'bot-mismatch', name: '身份不符', folder: 'delta' }
    ]
    const leftoverRecord: SimulatedRosterBot = {
      id: 'bot-leftover',
      name: '已删残留',
      folder: 'leftover'
    }
    const sim = await createSimulatedOrcaData(env.root, localBots, {
      legacyBots: [leftoverRecord]
    })
    const alpha = await writeBot(env, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '甲原文\r\n',
      register: false
    })
    const beta = await writeBot(env, {
      id: 'bot-b',
      name: '研究助手',
      folder: 'beta',
      soul: '乙原文\n',
      register: false
    })
    const gamma = await writeBot(env, {
      id: 'bot-c',
      name: '未选助手',
      folder: 'gamma',
      soul: '丙原文\n',
      register: false
    })
    const mismatch = await writeBot(env, {
      id: 'different-id',
      name: '身份不符',
      folder: 'delta',
      soul: '身份不符原文\n',
      register: false
    })
    const leftover = await writeBot(env, {
      id: 'bot-leftover',
      name: '已删残留',
      folder: 'leftover',
      soul: '残留原文\r\n',
      register: false
    })
    const before = {
      alpha: await readBytes(alpha.soulPath),
      beta: await readBytes(beta.soulPath),
      gamma: await readBytes(gamma.soulPath),
      mismatch: await readBytes(mismatch.soulPath),
      mismatchMeta: await readBytes(join(mismatch.dir, 'bot.json')),
      leftover: await readBytes(leftover.soulPath),
      leftoverMeta: await readBytes(join(leftover.dir, 'bot.json')),
      workspace: await snapshotTree(env.workspaceDir),
      config: await snapshotTree(env.configDir),
      index: await readBytes(sim.indexPath),
      db: await readBytes(sim.dbPath),
      legacyRoot: await readBytes(join(sim.userDataDir, 'orca-data.json')),
      legacyProfile: await readBytes(join(sim.userDataDir, 'profiles', sim.profileId, 'orca-data.json'))
    }

    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: createOrcaBotRoster({ userDataDir: sim.userDataDir }),
      storage: createMemoryStorage(),
      now: () => 12_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    assert.ok(view.find({ type: 'Checkbox', label: '小助手' }))
    assert.ok(view.find({ type: 'Checkbox', label: '研究助手' }))
    const unselected = view.find({ type: 'Checkbox', label: '未选助手' })
    assert.ok(unselected && !unselected.disabled)
    assert.equal(unselected?.props.checked, false)
    const mismatchBox = view.find({ type: 'Checkbox', label: '身份不符' })
    assert.ok(mismatchBox?.disabled)
    assert.ok(String(mismatchBox?.props.description).includes('不可用'))
    assert.equal(view.find({ type: 'Checkbox', label: '已删残留' }), null)
    assert.equal(view.find({ text: /已删残留/ }), null)

    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.toggle({ type: 'Checkbox', label: '研究助手' })
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ role: 'button', text: '确认写入 2 个 bot' }))

    // Preview and roster reads leave every file untouched, including Orca profile data.
    assert.deepEqual(await readBytes(alpha.soulPath), before.alpha)
    assert.deepEqual(await readBytes(beta.soulPath), before.beta)
    assert.deepEqual(await readBytes(gamma.soulPath), before.gamma)
    assert.deepEqual(await readBytes(mismatch.soulPath), before.mismatch)
    assert.deepEqual(await readBytes(leftover.soulPath), before.leftover)
    assert.deepEqual(await snapshotTree(env.workspaceDir), before.workspace)
    assert.deepEqual(await snapshotTree(env.configDir), before.config)
    assert.deepEqual(await readBytes(sim.indexPath), before.index)
    assert.deepEqual(await readBytes(sim.dbPath), before.db)

    // Remove bot-b from Orca's roster after the preview; apply must skip only that bot.
    await sim.setBots(localBots.filter((bot) => bot.id !== 'bot-b'))
    await view.press({ role: 'button', text: '确认写入 2 个 bot' })
    assert.ok(view.find({ text: /bot 已不在名单里/ }))
    assert.ok(
      view.find({
        text: '合计 2 个 bot：已新增 1 · 已替换 0 · 已是最新 0 · 已跳过 1 · 失败 0'
      })
    )

    const alphaText = new TextDecoder().decode(await readBytes(alpha.soulPath))
    assert.ok(alphaText.startsWith('甲原文\r\n'))
    assert.ok(alphaText.includes('### 1. 回复先给结论'))
    assert.equal(alphaText.split('<!-- orca-bot-rules:begin -->').length - 1, 1)
    assert.deepEqual(await readBytes(beta.soulPath), before.beta)
    assert.deepEqual(await readBytes(gamma.soulPath), before.gamma)
    assert.deepEqual(await readBytes(mismatch.soulPath), before.mismatch)
    assert.deepEqual(await readBytes(join(mismatch.dir, 'bot.json')), before.mismatchMeta)
    assert.deepEqual(await readBytes(leftover.soulPath), before.leftover)
    assert.deepEqual(await readBytes(join(leftover.dir, 'bot.json')), before.leftoverMeta)
    assert.deepEqual(await snapshotTree(env.workspaceDir), before.workspace)
    assert.deepEqual(await snapshotTree(env.configDir), before.config)
    assert.deepEqual(await readBytes(sim.indexPath), before.index)
    assert.deepEqual(await readBytes(join(sim.userDataDir, 'orca-data.json')), before.legacyRoot)
    assert.deepEqual(
      await readBytes(join(sim.userDataDir, 'profiles', sim.profileId, 'orca-data.json')),
      before.legacyProfile
    )
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('写入后撤销前从名单删除只跳过该 bot，其余恢复且残留和配置不动', async () => {
  const env = await createTempEnv()
  try {
    const localBots: SimulatedRosterBot[] = [
      { id: 'bot-a', name: '小助手', folder: 'alpha' },
      { id: 'bot-b', name: '研究助手', folder: 'beta' }
    ]
    const sim = await createSimulatedOrcaData(env.root, localBots)
    const alpha = await writeBot(env, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '甲原文\r\n',
      register: false
    })
    const beta = await writeBot(env, {
      id: 'bot-b',
      name: '研究助手',
      folder: 'beta',
      soul: '乙原文\n',
      register: false
    })
    const leftover = await writeBot(env, {
      id: 'bot-leftover',
      name: '已删残留',
      folder: 'leftover',
      soul: '残留原文\n',
      register: false
    })
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeBeta = await readBytes(beta.soulPath)
    const beforeLeftover = await readBytes(leftover.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const beforeIndex = await readBytes(sim.indexPath)

    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: createOrcaBotRoster({ userDataDir: sim.userDataDir }),
      storage: createMemoryStorage(),
      now: () => 13_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.toggle({ type: 'Checkbox', label: '研究助手' })
    await view.press({ role: 'button', text: '生成预览' })
    await view.press({ role: 'button', text: '确认写入 2 个 bot' })
    assert.ok(view.find({ text: '写入结果' }))
    const writtenBeta = await readBytes(beta.soulPath)
    assert.notDeepEqual(writtenBeta, beforeBeta)
    assert.ok(new TextDecoder().decode(writtenBeta).startsWith('乙原文\n'))

    // Remove bot-b from Orca's roster after it was written but before undo.
    await sim.setBots(localBots.filter((bot) => bot.id !== 'bot-b'))
    await view.press({ role: 'button', text: '撤销这次写入' })
    assert.ok(view.find({ text: '撤销结果' }))
    assert.ok(view.find({ text: /bot 已不在名单里/ }))
    assert.ok(view.find({ text: '合计 2 个 bot：已恢复 1 · 已跳过 1 · 失败 0' }))
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await readBytes(beta.soulPath), writtenBeta)
    assert.deepEqual(await readBytes(leftover.soulPath), beforeLeftover)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
    assert.deepEqual(await readBytes(sim.indexPath), beforeIndex)
    assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('名单不可读时读取和写入都被拦住，文件和其他配置不变', async () => {
  const env = await createTempEnv()
  try {
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(env.root, localBots)
    const alpha = await writeBot(env, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '甲原文\n',
      register: false
    })
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const beforeIndex = await readBytes(sim.indexPath)
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: createOrcaBotRoster({ userDataDir: sim.userDataDir }),
      storage: createMemoryStorage(),
      now: () => 14_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.select({ type: 'Tabs' }, 'sync')
    await sim.corruptRoster()
    await view.press({ role: 'button', text: '读取本机 bot' })
    assert.ok(view.find({ text: /读取失败/ }))
    assert.ok(view.find({ text: /读取本机 bot 名单失败/ }))
    assert.equal(view.find({ type: 'Checkbox', label: '小助手' }), null)
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)

    await sim.setBots(localBots)
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(view.find({ role: 'button', text: '确认写入 1 个 bot' }))

    await sim.corruptRoster()
    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    assert.ok(view.find({ text: /写入失败/ }))
    assert.ok(view.find({ text: /读取本机 bot 名单失败/ }))
    assert.equal(view.find({ type: 'CodeView' }), null)
    assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
    assert.deepEqual(await readBytes(sim.indexPath), beforeIndex)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('侧栏预览容量不足时提前提示并跳过，文件不变且上次撤销仍可用', async () => {
  const env = await createTempEnv()
  try {
    const localBots: SimulatedRosterBot[] = []
    const originals = new Map<string, Uint8Array>()
    for (let index = 0; index < 5; index += 1) {
      const id = `huge-${index}`
      const name = `大助手${index + 1}`
      localBots.push({ id, name, folder: id })
      const soul = printableTextBytes(900 * 1024, 300 + index)
      originals.set(id, soul)
      await writeBot(env, { id, name, folder: id, soul, register: false })
    }
    const sim = await createSimulatedOrcaData(env.root, localBots)
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const beforeOrcaData = await snapshotTree(sim.userDataDir)
    const storage = new RealLimitStorage()
    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: createOrcaBotRoster({ userDataDir: sim.userDataDir }),
      storage,
      now: () => 16_000_000
    })

    const loaded = await backend.load({})
    const saved = await backend.save({
      rules: [{ id: 'r1', title: '容量规则', body: '第一批大文件规则' }],
      revision: loaded.revision
    })
    const firstPreview = await backend.preview({
      revision: saved.revision,
      ruleIds: ['r1'],
      botIds: ['huge-0', 'huge-1', 'huge-2', 'huge-3']
    })
    assert.deepEqual(
      firstPreview.rows.map((row) => row.status),
      ['add', 'add', 'add', 'add']
    )
    const firstApplied = await backend.apply({
      previewId: firstPreview.previewId,
      acknowledged: true
    })
    assert.equal(firstApplied.canUndo, true)
    assert.deepEqual(
      firstApplied.rows.map((row) => row.status),
      ['added', 'added', 'added', 'added']
    )
    const huge4Before = await readBytes(join(env.botsRoot, 'huge-4', 'SOUL.md'))
    const writtenBefore = new Map<string, Uint8Array>()
    for (let index = 0; index < 4; index += 1) {
      const id = `huge-${index}`
      writtenBefore.set(id, await readBytes(join(env.botsRoot, id, 'SOUL.md')))
    }
    const backupsBefore = storage.backupSnapshot()

    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view
    await view.select({ type: 'Tabs' }, 'sync')
    assert.ok(view.find({ text: /最近一次写入可以撤销/ }))
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '大助手5' })
    await view.press({ role: 'button', text: '生成预览' })

    assert.ok(view.find({ text: /存储空间不足，无法保存原文件备份，未写入/ }))
    assert.ok(view.find({ text: '跳过' }))
    assert.ok(view.find({ text: /备份最多保留最近 20 批/ }))
    assert.ok(view.find({ text: /超大文件首次备份可能较慢/ }))
    const confirmPreview = view.find({ role: 'button', text: /确认写入/ })
    assert.equal(confirmPreview?.text, '确认写入 0 个 bot')
    assert.equal(confirmPreview?.disabled, true)

    assert.deepEqual(await readBytes(join(env.botsRoot, 'huge-4', 'SOUL.md')), huge4Before)
    for (let index = 0; index < 4; index += 1) {
      const id = `huge-${index}`
      assert.deepEqual(
        await readBytes(join(env.botsRoot, id, 'SOUL.md')),
        writtenBefore.get(id)!
      )
    }
    assert.equal(storage.backupSnapshot(), backupsBefore)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
    assert.ok(storage.maxValueBytes <= STORAGE_VALUE_LIMIT_BYTES)
    assert.ok(storage.maxTotalBytes <= STORAGE_TOTAL_LIMIT_BYTES)
    assert.ok(storage.maxKeys <= STORAGE_KEY_LIMIT)

    assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
    await view.press({ role: 'button', text: '撤销这次写入' })
    assert.ok(view.find({ text: '撤销结果' }))
    assert.ok(view.find({ text: '合计 4 个 bot：已恢复 4 · 已跳过 0 · 失败 0' }))
    for (let index = 0; index < 5; index += 1) {
      const id = `huge-${index}`
      assert.deepEqual(
        Array.from(await readBytes(join(env.botsRoot, id, 'SOUL.md'))),
        Array.from(originals.get(id)!)
      )
    }
    assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
    assert.deepEqual(await snapshotTree(sim.userDataDir), beforeOrcaData)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})

test('普通正文和删空全部预设后仍可撤销最近一次写入，模拟 Orca 资料与配置不变', async () => {
  const env = await createTempEnv()
  try {
    const localBots: SimulatedRosterBot[] = [{ id: 'bot-a', name: '小助手', folder: 'alpha' }]
    const sim = await createSimulatedOrcaData(env.root, localBots)
    const alpha = await writeBot(env, {
      id: 'bot-a',
      name: '小助手',
      folder: 'alpha',
      soul: '原有设定\r\n',
      register: false
    })
    const beforeAlpha = await readBytes(alpha.soulPath)
    const beforeBotJson = await readBytes(join(alpha.dir, 'bot.json'))
    const beforeWorkspace = await snapshotTree(env.workspaceDir)
    const beforeConfig = await snapshotTree(env.configDir)
    const beforeOrcaData = await snapshotTree(sim.userDataDir)

    const backend = createBackend({
      botsRoot: env.botsRoot,
      roster: createOrcaBotRoster({ userDataDir: sim.userDataDir }),
      storage: createMemoryStorage(),
      now: () => 15_000_000
    })
    const view = await mount(panelModule, { host: mockHost({ requests: requestsFor(backend) }) })
    mounted = view

    await view.press(view.findAll({ role: 'button', text: '编辑' })[0])
    await view.type(
      { type: 'Textarea', label: '规则正文' },
      '正文提到 orca-bot-rules，但只是普通文字。',
      { replace: true }
    )
    await view.press({ role: 'button', text: '完成编辑' })
    await view.press({ role: 'button', text: '保存原稿' })
    assert.ok(view.find({ text: /原稿已保存/ }))

    await view.select({ type: 'Tabs' }, 'sync')
    await view.press({ role: 'button', text: '读取本机 bot' })
    await view.toggle({ type: 'Checkbox', label: '小助手' })
    await view.press({ role: 'button', text: '生成预览' })
    assert.ok(
      String(view.find({ type: 'CodeView' })?.props.code).includes(
        '正文提到 orca-bot-rules，但只是普通文字。'
      )
    )
    await view.press({ role: 'button', text: '确认写入 1 个 bot' })
    const written = new TextDecoder().decode(await readBytes(alpha.soulPath))
    assert.ok(written.startsWith('原有设定\r\n'))
    assert.ok(written.includes('### 1. 回复先给结论'))
    assert.equal(written.split('<!-- orca-bot-rules:begin -->').length - 1, 1)
    assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

    await view.select({ type: 'Tabs' }, 'rules')
    for (let index = 0; index < 3; index += 1) {
      await view.press(view.findAll({ role: 'button', text: '删除' })[0])
      await view.press({ role: 'button', text: '确认删除' })
    }
    assert.ok(view.find({ text: /还没有规则/ }))
    await view.press({ role: 'button', text: '保存原稿' })
    assert.ok(view.find({ text: /原稿已保存/ }))

    await view.select({ type: 'Tabs' }, 'sync')
    assert.ok(view.find({ text: /还没有可同步的规则/ }))
    assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
    await view.press({ role: 'button', text: '撤销这次写入' })
    assert.ok(view.find({ text: '撤销结果' }))
    assert.ok(view.find({ text: '合计 1 个 bot：已恢复 1 · 已跳过 0 · 失败 0' }))
    assert.deepEqual(await readBytes(alpha.soulPath), beforeAlpha)
    assert.deepEqual(await readBytes(join(alpha.dir, 'bot.json')), beforeBotJson)
    assert.deepEqual(await snapshotTree(env.workspaceDir), beforeWorkspace)
    assert.deepEqual(await snapshotTree(env.configDir), beforeConfig)
    assert.deepEqual(await snapshotTree(sim.userDataDir), beforeOrcaData)
    assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    const current = mounted
    mounted = undefined
    if (current) await current.unmount()
    await env.cleanup()
  }
})
