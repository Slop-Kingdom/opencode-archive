import { constants } from "node:fs"
import { appendFile, copyFile, link, mkdir, open, readdir, stat, unlink } from "node:fs/promises"
import { basename, join, relative, sep } from "node:path"
import type { ArchiveConfig, Category } from "./config.ts"

export interface Source {
  category: Category
  directory: string
  nested: boolean
  pattern: RegExp
}

export const SOURCES: Record<Category, { directory: string; nested: boolean; pattern: RegExp }> = {
  toolOutput: { directory: "tool-output", nested: false, pattern: /^tool_[0-9a-f]{12}/ },
  shell: { directory: "shell", nested: true, pattern: /^sh_[0-9a-f]{12}.*\.out$/ },
  blobs: { directory: "blobs", nested: false, pattern: /^[0-9a-f]{64}$/ },
}

export const MANIFEST = "manifest.jsonl"

export interface ArchiveResult {
  linked: number
  copied: number
  refreshed: number
  skipped: number
  failed: number
  pruned: number
}

const emptyResult = (): ArchiveResult => ({ linked: 0, copied: 0, refreshed: 0, skipped: 0, failed: 0, pruned: 0 })

export function sourcesFor(config: ArchiveConfig, dataDir: string): Source[] {
  return (Object.keys(SOURCES) as Category[])
    .filter((category) => config.categories[category])
    .map((category) => ({ category, ...SOURCES[category], directory: join(dataDir, SOURCES[category].directory) }))
}

const MAGIC: Array<{ mime: string; test: (bytes: Buffer) => boolean }> = [
  { mime: "image/png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", test: (b) => b.subarray(0, 4).toString("latin1") === "GIF8" },
  { mime: "image/webp", test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
  { mime: "audio/wav", test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE" },
  { mime: "application/pdf", test: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
  { mime: "video/mp4", test: (b) => b.subarray(4, 8).toString("latin1") === "ftyp" },
  { mime: "video/webm", test: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
  { mime: "audio/ogg", test: (b) => b.subarray(0, 4).toString("latin1") === "OggS" },
  { mime: "audio/mpeg", test: (b) => b.subarray(0, 3).toString("latin1") === "ID3" || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) },
  { mime: "application/zip", test: (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
]

export async function sniffMime(file: string): Promise<string | undefined> {
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(16)
    const { bytesRead } = await handle.read(buffer, 0, 16, 0)
    const head = buffer.subarray(0, bytesRead)
    return MAGIC.find((entry) => head.length >= 4 && entry.test(head))?.mime
  } finally {
    await handle.close()
  }
}

async function listFiles(source: Source): Promise<Array<{ path: string; relative: string }>> {
  const dirs: string[] = []
  if (source.nested) {
    const entries = await readdir(source.directory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) if (entry.isDirectory()) dirs.push(join(source.directory, entry.name))
  } else {
    dirs.push(source.directory)
  }
  const files: Array<{ path: string; relative: string }> = []
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || !source.pattern.test(entry.name)) continue
      const full = join(dir, entry.name)
      files.push({ path: full, relative: relative(source.directory, full) })
    }
  }
  return files
}

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined

const LINK_FALLBACK = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"])

export interface ManifestEntry {
  category: Category
  name: string
  archived: string
  source: string
  method: "hardlink" | "copy"
  bytes: number
  archivedAt: string
  mime?: string
}

export async function archiveFile(
  source: Source,
  file: { path: string; relative: string },
  archiveRoot: string,
  config: ArchiveConfig,
  manifest: (entry: ManifestEntry) => Promise<void>,
): Promise<keyof ArchiveResult> {
  const from = await stat(file.path).catch(() => undefined)
  if (from === undefined || !from.isFile()) return "skipped"
  if (config.maxFileBytes > 0 && from.size > config.maxFileBytes) return "skipped"
  const target = join(archiveRoot, SOURCES[source.category].directory, file.relative)
  const existing = await stat(target).catch(() => undefined)
  if (existing !== undefined) {
    if (existing.ino === from.ino && existing.dev === from.dev) return "skipped"
    if (existing.size >= from.size) return "skipped"
    await copyFile(file.path, target)
    return "refreshed"
  }
  await mkdir(join(target, ".."), { recursive: true, mode: 0o700 })
  let method: "hardlink" | "copy" = config.mode
  if (method === "hardlink") {
    try {
      await link(file.path, target)
    } catch (error) {
      const code = errorCode(error)
      if (code === "ENOENT") return "skipped"
      if (code === "EEXIST") return "skipped"
      if (code === undefined || !LINK_FALLBACK.has(code)) throw error
      method = "copy"
    }
  }
  if (method === "copy") {
    try {
      await copyFile(file.path, target, constants.COPYFILE_EXCL)
    } catch (error) {
      const code = errorCode(error)
      if (code === "ENOENT" || code === "EEXIST") return "skipped"
      throw error
    }
  }
  const entry: ManifestEntry = {
    category: source.category,
    name: basename(file.path),
    archived: target,
    source: file.path,
    method,
    bytes: from.size,
    archivedAt: new Date().toISOString(),
  }
  if (source.category === "blobs") {
    const mime = await sniffMime(target).catch(() => undefined)
    if (mime !== undefined) entry.mime = mime
  }
  await manifest(entry)
  return method === "hardlink" ? "linked" : "copied"
}

export async function prune(archiveRoot: string, retentionDays: number, now = Date.now()): Promise<number> {
  if (retentionDays <= 0) return 0
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000
  let removed = 0
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile() || dir === archiveRoot) continue
      const info = await stat(full).catch(() => undefined)
      if (info !== undefined && info.mtimeMs < cutoff) {
        await unlink(full).catch(() => undefined)
        removed++
      }
    }
  }
  for (const { directory } of Object.values(SOURCES)) await walk(join(archiveRoot, directory))
  return removed
}

export async function scan(config: ArchiveConfig, dirs: { data: string; archive: string }): Promise<ArchiveResult> {
  const result = emptyResult()
  await mkdir(dirs.archive, { recursive: true, mode: 0o700 })
  const lines: string[] = []
  const manifest = async (entry: ManifestEntry) => {
    lines.push(JSON.stringify(entry))
  }
  for (const source of sourcesFor(config, dirs.data)) {
    for (const file of await listFiles(source)) {
      try {
        result[await archiveFile(source, file, dirs.archive, config, manifest)]++
      } catch {
        result.failed++
      }
    }
  }
  if (lines.length > 0) await appendFile(join(dirs.archive, MANIFEST), lines.join("\n") + "\n", { mode: 0o600 })
  result.pruned = await prune(dirs.archive, config.retentionDays)
  return result
}

export function archivedPathFor(original: string, dirs: { data: string; archive: string }): string | undefined {
  const rel = relative(dirs.data, original)
  if (rel.length === 0 || rel.startsWith("..") || rel.split(sep).includes("..")) return undefined
  const top = rel.split(sep)[0]
  if (!Object.values(SOURCES).some((source) => source.directory === top)) return undefined
  return join(dirs.archive, rel)
}
