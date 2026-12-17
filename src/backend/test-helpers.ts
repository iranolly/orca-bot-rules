import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import type { BackendStorage } from './backend.ts'
import { createNodeFs, type BackendFs } from './fs.ts'

export interface MemoryStorage extends BackendStorage {
  readonly map: Map<string, unknown>
  failSetWhen?: (key: string, value: unknown) => boolean
  failGetWhen?: (key: string) => boolean
  failDeleteWhen?: (key: string) => boolean
  setCalls: { key: string; value: unknown }[]
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function createMemoryStorage(initial: Record<string, unknown> = {}): MemoryStorage {
  const map = new Map<string, unknown>()
  for (const [key, value] of Object.entries(initial)) map.set(key, cloneJson(value))
  const storage: MemoryStorage = {
    map,
    setCalls: [],
    async get(key: string) {
      if (storage.failGetWhen?.(key)) throw new Error('storage get failure')
      return map.has(key) ? cloneJson(map.get(key)) : null
    },
    async set(key: string, value: unknown) {
      storage.setCalls.push({ key, value: cloneJson(value) })
      if (storage.failSetWhen?.(key, value)) throw new Error('storage set failure')
      map.set(key, cloneJson(value))
    },
    async delete(key: string) {
      if (storage.failDeleteWhen?.(key)) throw new Error('storage delete failure')
      map.delete(key)
    },
  }
  return storage
}

export interface FixtureBotOptions {
  id: string
  name: string
  folder?: string
  soul?: string | Uint8Array | null
  botJson?: unknown
  register?: boolean
}

export interface TestRosterRecord {
  id: string
  name: string
  folder: string
  hostId: string
}

export interface TestBotRoster {
  records: TestRosterRecord[]
  fail: boolean
  calls: number
  source: () => Promise<unknown>
  upsert: (record: TestRosterRecord) => void
  remove: (id: string) => void
  update: (id: string, patch: Partial<TestRosterRecord>) => void
  clear: () => void
}

export function createTestBotRoster(): TestBotRoster {
  const state: TestBotRoster = {
    records: [],
    fail: false,
    calls: 0,
    async source() {
      state.calls += 1
      if (state.fail) throw new Error('simulated roster failure')
      return {
        bots: state.records.map((record) => ({ ...record })),
        botsNewerAgents: [],
      }
    },
    upsert(record) {
      const index = state.records.findIndex((item) => item.id === record.id)
      if (index >= 0) state.records[index] = { ...record }
      else state.records.push({ ...record })
    },
    remove(id) {
      const index = state.records.findIndex((item) => item.id === id)
      if (index >= 0) state.records.splice(index, 1)
    },
    update(id, patch) {
      const index = state.records.findIndex((item) => item.id === id)
      if (index >= 0) state.records[index] = { ...state.records[index], ...patch }
    },
    clear() {
      state.records.length = 0
    },
  }
  return state
}

export interface TempEnv {
  root: string
  botsRoot: string
  workspaceDir: string
  configDir: string
  roster: TestBotRoster
  cleanup: () => Promise<void>
}

export async function createTempEnv(): Promise<TempEnv> {
  const root = await fs.mkdtemp(join(tmpdir(), 'bot-rules-test-'))
  const botsRoot = join(root, 'bots')
  const workspaceDir = join(root, 'workspace')
  const configDir = join(root, 'config')
  await fs.mkdir(botsRoot, { recursive: true })
  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.mkdir(configDir, { recursive: true })
  await fs.writeFile(join(workspaceDir, 'notes.md'), 'workspace notes\r\n')
  await fs.writeFile(join(configDir, 'worker.json'), '{"agent":"claude","env":{"A":"1"}}\n')
  return {
    root,
    botsRoot,
    workspaceDir,
    configDir,
    roster: createTestBotRoster(),
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  }
}

export async function writeBot(
  env: TempEnv,
  options: FixtureBotOptions,
): Promise<{ folder: string; dir: string; soulPath: string }> {
  const folder = options.folder ?? options.id
  const dir = join(env.botsRoot, folder)
  await fs.mkdir(dir, { recursive: true })
  if (options.botJson !== undefined) {
    await fs.writeFile(join(dir, 'bot.json'), JSON.stringify(options.botJson))
  } else {
    await fs.writeFile(
      join(dir, 'bot.json'),
      JSON.stringify({ id: options.id, name: options.name, agent: 'claude' }),
    )
  }
  const soulPath = join(dir, 'SOUL.md')
  if (options.soul !== null && options.soul !== undefined) {
    if (typeof options.soul === 'string') {
      await fs.writeFile(soulPath, options.soul, 'utf8')
    } else {
      await fs.writeFile(soulPath, options.soul)
    }
  }
  if (options.register !== false) {
    env.roster.upsert({ id: options.id, name: options.name, folder, hostId: 'local' })
  }
  return { folder, dir, soulPath }
}

export async function readBytes(path: string): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(path))
}

export async function writeBytes(path: string, bytes: Uint8Array | string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  if (typeof bytes === 'string') {
    await fs.writeFile(path, bytes, 'utf8')
  } else {
    await fs.writeFile(path, bytes)
  }
}

export async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full).split(sep).join('/')
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        const bytes = await fs.readFile(full)
        result[rel] = Buffer.from(bytes).toString('base64')
      } else {
        result[rel] = `<special>`
      }
    }
  }
  await walk(root)
  return result
}

export async function listFiles(dir: string): Promise<string[]> {
  const result: string[] = []
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split(sep).join('/')
      if (entry.isDirectory()) await walk(full)
      else result.push(rel)
    }
  }
  await walk(dir)
  return result.sort()
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex')
}

export interface FaultyFs extends BackendFs {
  failWriteFileWhen?: (path: string) => boolean
  failRenameWhen?: (oldPath: string, newPath: string) => boolean
  failReadFileWhen?: (path: string) => boolean
  writeCalls: string[]
  renameCalls: { from: string; to: string }[]
}

export function createFaultyFs(base: BackendFs = createNodeFs()): FaultyFs {
  const state: FaultyFs = {
    writeCalls: [],
    renameCalls: [],
    lstat: (path) => base.lstat(path),
    readFile: async (path) => {
      if (state.failReadFileWhen?.(path)) throw new Error('simulated read failure')
      return base.readFile(path)
    },
    readdir: (path) => base.readdir(path),
    access: (path) => base.access(path),
    writeFile: async (path, data, options) => {
      state.writeCalls.push(path)
      if (state.failWriteFileWhen?.(path)) throw new Error('simulated write failure')
      return base.writeFile(path, data, options)
    },
    rename: async (oldPath, newPath) => {
      state.renameCalls.push({ from: oldPath, to: newPath })
      if (state.failRenameWhen?.(oldPath, newPath)) throw new Error('simulated rename failure')
      return base.rename(oldPath, newPath)
    },
    unlink: (path) => base.unlink(path),
  }
  return state
}

export function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}
