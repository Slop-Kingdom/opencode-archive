import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { createArchiver, lookup } from "../server.ts"
import { archivedPathFor, MANIFEST, prune, scan, sniffMime } from "../src/archiver.ts"
import { DEFAULT_CONFIG, mergeConfig, resolveDirs } from "../src/config.ts"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])
const HASH = "a".repeat(64)
const HASH2 = "b".repeat(64)

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "oca-"))
  const data = join(root, "opencode")
  const archive = join(root, "opencode-archive")
  mkdirSync(join(data, "tool-output"), { recursive: true })
  mkdirSync(join(data, "shell", "prj_one"), { recursive: true })
  mkdirSync(join(data, "blobs"), { recursive: true })
  writeFileSync(join(data, "tool-output", "tool_0123456789ab"), "full tool output")
  writeFileSync(join(data, "tool-output", "tool_0123456789ac.png"), PNG)
  writeFileSync(join(data, "tool-output", "notes.txt"), "not ours")
  writeFileSync(join(data, "shell", "prj_one", "sh_0123456789ab.out"), "$ make\nok\n")
  writeFileSync(join(data, "shell", "prj_one", "readme"), "not ours")
  writeFileSync(join(data, "blobs", HASH), PNG)
  writeFileSync(join(data, "blobs", `${HASH2}.part`), "in progress")
  return { root, data, archive }
}

const manifestLines = (archive: string) =>
  existsSync(join(archive, MANIFEST))
    ? readFileSync(join(archive, MANIFEST), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : []

test("config validation and directory defaults", () => {
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { mode: "move" }), /hardlink/)
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { scanIntervalMinutes: 0 }), /at least 1/)
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { categories: { blobs: "yes" } }), /true or false/)
  const dirs = resolveDirs(DEFAULT_CONFIG, { XDG_DATA_HOME: "/data" })
  assert.equal(dirs.data, join("/data", "opencode"))
  assert.equal(dirs.archive, join("/data", "opencode-archive"))
  const custom = resolveDirs(mergeConfig(DEFAULT_CONFIG, { dataDir: "/x", archiveDir: "/y" }), {})
  assert.deepEqual(custom, { data: "/x", archive: "/y" })
})

test("hard-links tool outputs, shell outputs and blobs, and they survive the originals", async () => {
  const { data, archive } = fixture()
  const result = await scan(DEFAULT_CONFIG, { data, archive })
  assert.equal(result.linked, 4)
  assert.equal(result.failed, 0)
  const pairs = [
    ["tool-output/tool_0123456789ab", "tool-output/tool_0123456789ab"],
    ["shell/prj_one/sh_0123456789ab.out", "shell/prj_one/sh_0123456789ab.out"],
    [`blobs/${HASH}`, `blobs/${HASH}`],
  ]
  for (const [from, to] of pairs) assert.equal(statSync(join(data, from!)).ino, statSync(join(archive, to!)).ino)
  assert.ok(!existsSync(join(archive, "tool-output", "notes.txt")))
  assert.ok(!existsSync(join(archive, "shell", "prj_one", "readme")))
  assert.ok(!existsSync(join(archive, "blobs", `${HASH2}.part`)))
  const lines = manifestLines(archive)
  assert.equal(lines.length, 4)
  assert.equal(lines.find((line) => line.category === "blobs").mime, "image/png")
  assert.ok(lines.every((line) => line.method === "hardlink"))
  rmSync(join(data, "tool-output", "tool_0123456789ab"))
  rmSync(join(data, "blobs", HASH))
  assert.equal(readFileSync(join(archive, "tool-output", "tool_0123456789ab"), "utf8"), "full tool output")
  assert.deepEqual(readFileSync(join(archive, "blobs", HASH)), PNG)
  assert.equal(statSync(archive).mode & 0o777, 0o700)
})

test("a second scan changes nothing", async () => {
  const { data, archive } = fixture()
  await scan(DEFAULT_CONFIG, { data, archive })
  const again = await scan(DEFAULT_CONFIG, { data, archive })
  assert.equal(again.linked + again.copied + again.refreshed, 0)
  assert.equal(again.skipped, 4)
  assert.equal(manifestLines(archive).length, 4)
})

test("a running shell command keeps writing into the hard-linked archive copy", async () => {
  const { data, archive } = fixture()
  await scan(DEFAULT_CONFIG, { data, archive })
  appendFileSync(join(data, "shell", "prj_one", "sh_0123456789ab.out"), "more output\n")
  assert.match(readFileSync(join(archive, "shell", "prj_one", "sh_0123456789ab.out"), "utf8"), /more output/)
})

test("copy mode copies, and refreshes a copy when the source grows", async () => {
  const { data, archive } = fixture()
  const config = mergeConfig(DEFAULT_CONFIG, { mode: "copy" })
  const first = await scan(config, { data, archive })
  assert.equal(first.copied, 4)
  const source = join(data, "shell", "prj_one", "sh_0123456789ab.out")
  const target = join(archive, "shell", "prj_one", "sh_0123456789ab.out")
  assert.notEqual(statSync(source).ino, statSync(target).ino)
  appendFileSync(source, "late line\n")
  const second = await scan(config, { data, archive })
  assert.equal(second.refreshed, 1)
  assert.match(readFileSync(target, "utf8"), /late line/)
})

test("categories and size limits are honoured", async () => {
  const { data, archive } = fixture()
  writeFileSync(join(data, "tool-output", "tool_0123456789ad"), "x".repeat(100))
  const config = mergeConfig(DEFAULT_CONFIG, { categories: { blobs: false, shell: false }, maxFileBytes: 16 })
  const result = await scan(config, { data, archive })
  assert.equal(result.linked, 2)
  assert.ok(existsSync(join(archive, "tool-output", "tool_0123456789ac.png")))
  assert.ok(existsSync(join(archive, "tool-output", "tool_0123456789ab")))
  assert.ok(!existsSync(join(archive, "tool-output", "tool_0123456789ad")))
  assert.ok(!existsSync(join(archive, "blobs")))
  assert.ok(!existsSync(join(archive, "shell")))
})

test("retention prunes only old archive entries and never the originals", async () => {
  const { data, archive } = fixture()
  const config = mergeConfig(DEFAULT_CONFIG, { mode: "copy" })
  await scan(config, { data, archive })
  const old = join(archive, "tool-output", "tool_0123456789ab")
  const longAgo = (Date.now() - 40 * 86_400_000) / 1000
  utimesSync(old, longAgo, longAgo)
  assert.equal(await prune(archive, 30), 1)
  assert.ok(!existsSync(old))
  assert.ok(existsSync(join(data, "tool-output", "tool_0123456789ab")))
  assert.ok(existsSync(join(archive, MANIFEST)))
  assert.equal(await prune(archive, 0), 0)
})

test("mime sniffing", async () => {
  const { root } = fixture()
  const file = join(root, "x")
  writeFileSync(file, Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(8)]))
  assert.equal(await sniffMime(file), "application/pdf")
  writeFileSync(file, "plain text here")
  assert.equal(await sniffMime(file), undefined)
})

test("lookup finds archived copies by path or file name", async () => {
  const { data, archive } = fixture()
  await scan(DEFAULT_CONFIG, { data, archive })
  const dirs = { data, archive }
  assert.equal(await lookup(join(data, "tool-output", "tool_0123456789ab"), dirs), join(archive, "tool-output", "tool_0123456789ab"))
  assert.equal(await lookup("sh_0123456789ab.out", dirs), join(archive, "shell", "prj_one", "sh_0123456789ab.out"))
  assert.equal(await lookup(HASH, dirs), join(archive, "blobs", HASH))
  assert.equal(await lookup("tool_ffffffffffff", dirs), undefined)
  assert.equal(archivedPathFor("/etc/passwd", dirs), undefined)
  assert.equal(archivedPathFor(join(data, "..", "elsewhere", "x"), dirs), undefined)
  assert.equal(archivedPathFor(join(data, "opencode.db"), dirs), undefined)
})

test("the watcher archives a new blob within moments", async () => {
  const { data, archive } = fixture()
  const archiver = createArchiver(DEFAULT_CONFIG, { data, archive })
  await archiver.runNow()
  const fresh = "c".repeat(64)
  writeFileSync(join(data, "blobs", fresh), PNG)
  const deadline = Date.now() + 5_000
  while (!existsSync(join(archive, "blobs", fresh)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  await archiver.stop()
  assert.ok(existsSync(join(archive, "blobs", fresh)))
})

test("plugin setup scans, registers the hook and lookup tool, and cleans up", async () => {
  const { data, archive } = fixture()
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = "/nonexistent-config-root"
  const hooks: string[] = []
  const tools: Array<{ name: string; execute: (input: unknown) => Promise<{ content: string }> }> = []
  let disposed = 0
  const registration = { dispose: async () => { disposed++ } }
  const ctx = {
    options: { dataDir: data, archiveDir: archive, watch: false },
    tool: {
      hook: async (name: string) => { hooks.push(name); return registration },
      transform: async (callback: (editor: { add: (tool: never) => void }) => void) => {
        callback({ add: (tool: never) => tools.push(tool) })
        return registration
      },
    },
  }
  try {
    const cleanup = await plugin.setup(ctx as never)
    assert.deepEqual(hooks, ["execute.after"])
    assert.equal(tools[0]?.name, "archive_lookup")
    const found = await tools[0]!.execute({ path: join(data, "tool-output", "tool_0123456789ab") })
    assert.match(found.content, /Archived copy: .*tool_0123456789ab/)
    const missing = await tools[0]!.execute({ path: "tool_ffffffffffff" })
    assert.match(missing.content, /Not in the archive/)
    await (cleanup as () => Promise<void>)()
    assert.equal(disposed, 2)
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  }
})
