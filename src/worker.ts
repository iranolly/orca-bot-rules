import type { OrcaWorkerApi } from 'orca/worker'
import { createBackend } from './backend/backend.ts'
import { createNodeFs } from './backend/fs.ts'
import { createOrcaBotDataSource, resolveOrcaBotsRoot } from './backend/roster.ts'

const HANDLERS = ['load', 'save', 'listBots', 'preview', 'apply', 'undo'] as const

export function defaultBotsRoot(): string {
  return resolveOrcaBotsRoot()
}

export default function activate(orca: OrcaWorkerApi): void {
  const backend = createBackend({
    dataSource: createOrcaBotDataSource(),
    storage: {
      get: async (key) => orca.storage.get(key),
      set: async (key, value) => {
        await orca.storage.set(key, value as never)
      },
      delete: async (key) => {
        await orca.storage.delete(key)
      },
    },
    fs: createNodeFs(),
  })
  for (const name of HANDLERS) {
    orca.panels.handle(name, async (input) => backend[name](input))
  }
}
