import { existsSync, watch, type FSWatcher } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { archivedPathFor, scan, sourcesFor, SOURCES, type ArchiveResult } from "./src/archiver.ts"
import { loadConfig, resolveDirs, type ArchiveConfig } from "./src/config.ts"

export const PLUGIN_ID = "opencode-archive"
export const TOOL_NAME = "archive_lookup"
const DEBOUNCE_MS = 500

export interface Archiver {
  readonly dirs: { data: string; archive: string }
  request(): void
  runNow(): Promise<ArchiveResult | undefined>
  refreshWatchers(): void
  stop(): Promise<void>
}

export function createArchiver(
  config: ArchiveConfig,
  dirs: { data: string; archive: string },
  warn: (line: string) => void = () => {},
): Archiver {
  let running: Promise<ArchiveResult | undefined> | undefined
  let again = false
  let stopped = false
  let debounce: ReturnType<typeof setTimeout> | undefined
  const watchers = new Map<string, FSWatcher>()

  const once = async (): Promise<ArchiveResult | undefined> => {
    try {
      const result = await scan(config, dirs)
      if (result.failed > 0) warn(`${result.failed} file(s) could not be archived`)
      return result
    } catch (error) {
      warn(`archive scan failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  const runNow = async (): Promise<ArchiveResult | undefined> => {
    if (running !== undefined) {
      again = true
      return running
    }
    running = (async () => {
      let result: ArchiveResult | undefined
      do {
        again = false
        result = await once()
        refreshWatchers()
      } while (again && !stopped)
      return result
    })()
    try {
      return await running
    } finally {
      running = undefined
    }
  }

  const request = () => {
    if (stopped) return
    if (debounce !== undefined) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = undefined
      void runNow()
    }, DEBOUNCE_MS)
    debounce.unref?.()
  }

  const watchDir = (dir: string) => {
    if (watchers.has(dir) || !existsSync(dir)) return
    try {
      const watcher = watch(dir, { persistent: false }, () => request())
      watcher.on("error", () => {
        watcher.close()
        watchers.delete(dir)
      })
      watchers.set(dir, watcher)
    } catch {
      return
    }
  }

  function refreshWatchers() {
    if (!config.watch || stopped) return
    for (const source of sourcesFor(config, dirs.data)) {
      watchDir(source.directory)
      if (!source.nested || !existsSync(source.directory)) continue
      void readdir(source.directory, { withFileTypes: true })
        .then((entries) => {
          for (const entry of entries) if (entry.isDirectory()) watchDir(join(source.directory, entry.name))
        })
        .catch(() => undefined)
    }
  }

  return {
    dirs,
    request,
    runNow,
    refreshWatchers,
    async stop() {
      stopped = true
      if (debounce !== undefined) clearTimeout(debounce)
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
      if (running !== undefined) await running
    },
  }
}

export async function lookup(name: string, dirs: { data: string; archive: string }): Promise<string | undefined> {
  const candidates: string[] = []
  if (isAbsolute(name)) {
    const mapped = archivedPathFor(name, dirs)
    if (mapped !== undefined) candidates.push(mapped)
  }
  const file = basename(name)
  if (SOURCES.toolOutput.pattern.test(file)) candidates.push(join(dirs.archive, SOURCES.toolOutput.directory, file))
  if (SOURCES.blobs.pattern.test(file)) candidates.push(join(dirs.archive, SOURCES.blobs.directory, file))
  if (SOURCES.shell.pattern.test(file)) {
    const root = join(dirs.archive, SOURCES.shell.directory)
    const projects = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const project of projects) if (project.isDirectory()) candidates.push(join(root, project.name, file))
  }
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined)
    if (info?.isFile()) return candidate
  }
  return undefined
}

const plugin: Plugin.Plugin = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = loadConfig(ctx.options)
    if (!config.enabled) return
    const warn = (line: string) => {
      try {
        console.error(`[${PLUGIN_ID}] ${line}`)
      } catch {
        return
      }
    }
    const archiver = createArchiver(config, resolveDirs(config), warn)
    void archiver.runNow()
    const interval = setInterval(() => archiver.request(), config.scanIntervalMinutes * 60_000)
    interval.unref?.()
    const registrations = [
      await ctx.tool.hook("execute.after", async () => {
        archiver.request()
      }),
    ]
    if (config.lookupTool) {
      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.add({
            name: TOOL_NAME,
            description:
              "Find the archived copy of an OpenCode tool output, shell output or blob after OpenCode's 7-day cleanup removed the original. Pass the original path from a message such as \"full output saved to ...\", or just its file name. Returns the archive path to read instead, or says it is not archived. Read-only.",
            input: {
              type: "object",
              properties: {
                path: { type: "string", description: "Original path or file name, e.g. .../tool-output/tool_0123456789ab or sh_0123456789ab.out" },
              },
              required: ["path"],
              additionalProperties: false,
            },
            async execute(input) {
              const name = typeof (input as { path?: unknown })?.path === "string" ? (input as { path: string }).path.trim() : ""
              if (name.length === 0) return { content: "Pass the original path or file name." }
              await archiver.runNow()
              const found = await lookup(name, archiver.dirs)
              return {
                content: found === undefined ? `Not in the archive: ${basename(name)}` : `Archived copy: ${found}`,
              }
            },
          })
        }),
      )
    }
    return async () => {
      clearInterval(interval)
      for (const registration of registrations.reverse()) await registration.dispose()
      await archiver.runNow()
      await archiver.stop()
    }
  },
}

export default plugin
