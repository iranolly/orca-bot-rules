import { join } from 'node:path'
import type { Bot } from '../core/types.ts'
import { UserError, errorCode, fail } from './errors.ts'
import type { BackendFs } from './fs.ts'
import {
  parseLocalBotRoster,
  type BotRosterSource,
  type LocalBotRosterEntry,
} from './roster.ts'

export interface BotInfo {
  id: string
  name: string
  folder: string
  soulPath: string
  disabledReason?: string
}

const INVALID_BOT_REASON = 'bot 目录或身份异常'

interface BotJson {
  id?: unknown
}

async function readBotJson(fs: BackendFs, botDir: string): Promise<{ id: string } | null> {
  const botJsonPath = join(botDir, 'bot.json')
  let stat
  try {
    stat = await fs.lstat(botJsonPath)
  } catch {
    return null
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null
  let raw: Uint8Array
  try {
    raw = await fs.readFile(botJsonPath)
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const candidate = parsed as BotJson
  if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) return null
  return { id: candidate.id }
}

async function disabledReasonForSoul(fs: BackendFs, soulPath: string): Promise<string | undefined> {
  let stat
  try {
    stat = await fs.lstat(soulPath)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'SOUL.md 不存在'
    return '读不到 SOUL.md'
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return 'SOUL.md 不是普通文件'
  try {
    await fs.access(soulPath)
  } catch {
    return '读不到 SOUL.md'
  }
  return undefined
}

async function resolveRoster(roster: BotRosterSource): Promise<LocalBotRosterEntry[]> {
  let raw: unknown
  try {
    raw = await roster()
  } catch (error) {
    if (error instanceof UserError) throw error
    throw new UserError('读取本机 bot 名单失败')
  }
  return parseLocalBotRoster(raw)
}

async function identityMatches(
  fs: BackendFs,
  botDir: string,
  expectedId: string,
): Promise<boolean> {
  try {
    const dirStat = await fs.lstat(botDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
  } catch {
    return false
  }
  const meta = await readBotJson(fs, botDir)
  return meta !== null && meta.id === expectedId
}

export async function loadBots(
  botsRoot: string,
  fs: BackendFs,
  roster: BotRosterSource,
): Promise<BotInfo[]> {
  const entries = await resolveRoster(roster)
  const bots: BotInfo[] = []
  for (const entry of entries) {
    const botDir = join(botsRoot, entry.folder)
    const soulPath = join(botDir, 'SOUL.md')
    const identityOk = await identityMatches(fs, botDir, entry.id)
    const disabledReason = identityOk
      ? await disabledReasonForSoul(fs, soulPath)
      : INVALID_BOT_REASON
    bots.push({
      id: entry.id,
      name: entry.name,
      folder: entry.folder,
      soulPath,
      ...(disabledReason ? { disabledReason } : {}),
    })
  }
  bots.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
  return bots
}

export function toPublicBot(info: BotInfo): Bot {
  return {
    id: info.id,
    name: info.name,
    ...(info.disabledReason ? { disabledReason: info.disabledReason } : {}),
  }
}

export function botMapOf(bots: BotInfo[]): Map<string, BotInfo> {
  const map = new Map<string, BotInfo>()
  for (const bot of bots) {
    if (!map.has(bot.id)) map.set(bot.id, bot)
  }
  return map
}

export function assertSafeFolder(folder: string): void {
  if (
    !folder ||
    folder === '.' ||
    folder === '..' ||
    folder.includes('/') ||
    folder.includes('\\') ||
    folder.includes('\0')
  ) {
    fail('bot 目录无效')
  }
}
