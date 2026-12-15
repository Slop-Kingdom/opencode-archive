import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type Category = "toolOutput" | "shell" | "blobs"

export interface ArchiveConfig {
  enabled: boolean
  dataDir: string | null
  archiveDir: string | null
  categories: Record<Category, boolean>
  mode: "hardlink" | "copy"
  scanIntervalMinutes: number
  watch: boolean
  retentionDays: number
  maxFileBytes: number
  lookupTool: boolean
}

export const CONFIG_FILENAME = "archive.json"

export const DEFAULT_CONFIG: ArchiveConfig = {
  enabled: true,
  dataDir: null,
  archiveDir: null,
  categories: { toolOutput: true, shell: true, blobs: true },
  mode: "hardlink",
  scanIntervalMinutes: 10,
  watch: true,
  retentionDays: 0,
  maxFileBytes: 0,
  lookupTool: true,
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const bool = (value: unknown, key: string): boolean | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new Error(`opencode-archive: "${key}" must be true or false`)
  return value
}

const number = (value: unknown, key: string, min: number): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`opencode-archive: "${key}" must be a number of at least ${min}`)
  }
  return value
}

const path = (value: unknown, key: string): string | null | undefined => {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`opencode-archive: "${key}" must be a path`)
  return value.trim()
}

export function mergeConfig(base: ArchiveConfig, layer: unknown): ArchiveConfig {
  if (layer === undefined || layer === null) return base
  if (!isRecord(layer)) throw new Error("opencode-archive: options must be an object")
  const categories = layer.categories === undefined ? {} : layer.categories
  if (!isRecord(categories)) throw new Error('opencode-archive: "categories" must be an object')
  if (layer.mode !== undefined && layer.mode !== "hardlink" && layer.mode !== "copy") {
    throw new Error('opencode-archive: "mode" must be "hardlink" or "copy"')
  }
  return {
    enabled: bool(layer.enabled, "enabled") ?? base.enabled,
    dataDir: path(layer.dataDir, "dataDir") ?? (layer.dataDir === null ? null : base.dataDir),
    archiveDir: path(layer.archiveDir, "archiveDir") ?? (layer.archiveDir === null ? null : base.archiveDir),
    categories: {
      toolOutput: bool(categories.toolOutput, "categories.toolOutput") ?? base.categories.toolOutput,
      shell: bool(categories.shell, "categories.shell") ?? base.categories.shell,
      blobs: bool(categories.blobs, "categories.blobs") ?? base.categories.blobs,
    },
    mode: (layer.mode as ArchiveConfig["mode"] | undefined) ?? base.mode,
    scanIntervalMinutes: number(layer.scanIntervalMinutes, "scanIntervalMinutes", 1) ?? base.scanIntervalMinutes,
    watch: bool(layer.watch, "watch") ?? base.watch,
    retentionDays: number(layer.retentionDays, "retentionDays", 0) ?? base.retentionDays,
    maxFileBytes: number(layer.maxFileBytes, "maxFileBytes", 0) ?? base.maxFileBytes,
    lookupTool: bool(layer.lookupTool, "lookupTool") ?? base.lookupTool,
  }
}

const xdg = (env: NodeJS.ProcessEnv, key: "XDG_DATA_HOME" | "XDG_CONFIG_HOME", fallback: string[]): string => {
  const value = env[key]
  return value !== undefined && value.length > 0 ? value : join(homedir(), ...fallback)
}

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdg(env, "XDG_CONFIG_HOME", [".config"]), "opencode", CONFIG_FILENAME)
}

export function resolveDirs(config: ArchiveConfig, env: NodeJS.ProcessEnv = process.env): { data: string; archive: string } {
  const dataHome = xdg(env, "XDG_DATA_HOME", [".local", "share"])
  return {
    data: config.dataDir ?? join(dataHome, "opencode"),
    archive: config.archiveDir ?? join(dataHome, "opencode-archive"),
  }
}

export function readConfigFile(file: string): unknown {
  if (!existsSync(file)) return undefined
  const text = readFileSync(file, "utf8")
  if (text.trim().length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`opencode-archive: ${file} is not valid JSON`)
  }
}

export function loadConfig(options: unknown, file = configFilePath()): ArchiveConfig {
  return mergeConfig(mergeConfig(DEFAULT_CONFIG, readConfigFile(file)), options)
}
