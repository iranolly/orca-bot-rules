import * as nodeFs from 'node:fs/promises'

export interface FileStatLike {
  size: number
  mode: number
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface DirEntryLike {
  name: string
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface BackendFs {
  lstat(path: string): Promise<FileStatLike>
  readFile(path: string): Promise<Uint8Array>
  readdir(path: string): Promise<DirEntryLike[]>
  access(path: string): Promise<void>
  writeFile(path: string, data: Uint8Array, options?: { mode?: number }): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  unlink(path: string): Promise<void>
}

export function createNodeFs(): BackendFs {
  return {
    lstat: async (path) => {
      const stat = await nodeFs.lstat(path)
      return {
        size: stat.size,
        mode: stat.mode,
        isFile: () => stat.isFile(),
        isDirectory: () => stat.isDirectory(),
        isSymbolicLink: () => stat.isSymbolicLink(),
      }
    },
    readFile: async (path) => new Uint8Array(await nodeFs.readFile(path)),
    readdir: async (path) => {
      const entries = await nodeFs.readdir(path, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        isDirectory: () => entry.isDirectory(),
        isSymbolicLink: () => entry.isSymbolicLink(),
      }))
    },
    access: async (path) => {
      await nodeFs.access(path)
    },
    writeFile: async (path, data, options) => {
      if (options?.mode !== undefined) {
        await nodeFs.writeFile(path, data, { mode: options.mode })
      } else {
        await nodeFs.writeFile(path, data)
      }
    },
    rename: async (oldPath, newPath) => {
      await nodeFs.rename(oldPath, newPath)
    },
    unlink: async (path) => {
      await nodeFs.unlink(path)
    },
  }
}
