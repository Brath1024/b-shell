/**
 * Find the local files a folder upload cannot read.
 *
 * Uploading a folder packs it with tar and pipes the archive over SSH. tar reads
 * entries one by one and emits `error` on the first unreadable one, which kills
 * the whole transfer -- and on Windows that first one is often a file the system
 * keeps open exclusively, such as `C:\Users\<user>\ntuser.dat.LOG2`. The user
 * sees `EBUSY: resource busy or locked` and every other file is lost with it.
 *
 * Probing every file with an `open(RDONLY)` before packing costs one extra
 * open/close per file -- the same order of magnitude as the read the transfer
 * would do anyway -- and turns "the folder fails" into "these 3 files were
 * skipped". Names that are known to be locked are dropped without a probe.
 */

const fs = require('original-fs')
const { resolve, basename } = require('path')

// Files Windows never lets a normal process read, even when it lets the user
// pick the folder: the registry hive logs and the paging files.
const ALWAYS_SKIP = new Set([
  'ntuser.dat',
  'ntuser.dat.log1',
  'ntuser.dat.log2',
  'usrclass.dat',
  'usrclass.dat.log1',
  'usrclass.dat.log2',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'dumpstack.log.tmp',
  'dumpstack.log'
])

// Folders that are either junctions to somewhere else or hold nothing the user
// meant to upload. Descending into them can also loop forever.
const SKIP_DIRS = new Set([
  'system volume information',
  '$recycle.bin',
  '$windows.~bt',
  '$windows.~ws',
  '$winreagent',
  'config.msi',
  'recovery'
])

const MAX_ENTRIES = 200000
const MAX_REPORT = 20

const isAlwaysSkipped = (name) => ALWAYS_SKIP.has(String(name).toLowerCase())

const isSkippedDir = (name) => SKIP_DIRS.has(String(name).toLowerCase())

const isReadable = (file) => {
  try {
    const fd = fs.openSync(file, 'r')
    fs.closeSync(fd)
    return true
  } catch (err) {
    return err.code || 'EACCES'
  }
}

/**
 * Walk the folder without following links and report what the packer must drop.
 *
 * Returns `{ skipped, size, files }`. `skipped` holds absolute paths with the
 * errno as the reason (ELOCKED means "a name Windows always locks"). `size` is
 * the byte count of the readable files only, so the progress bar still finishes
 * at 100% instead of stalling at a total the archive never reaches.
 * Never throws: a directory that cannot be listed is reported as skipped.
 */
const scanFolder = (root) => {
  const skipped = []
  const stack = [resolve(root)]
  let size = 0
  let files = 0
  let visited = 0
  let overflow = false

  const note = (path, reason) => {
    if (skipped.length < MAX_REPORT) {
      skipped.push({ path, reason })
    }
  }

  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      note(dir, err.code || 'EACCES')
      continue
    }
    for (const entry of entries) {
      if (++visited > MAX_ENTRIES) {
        overflow = true
        break
      }
      const full = resolve(dir, entry.name)
      // Dirent describes the link itself, so a junction is never followed into
      // a loop -- and a linked directory is left to the tar packer as-is.
      if (entry.isSymbolicLink()) {
        continue
      }
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name)) {
          stack.push(full)
        }
        continue
      }
      if (!entry.isFile()) {
        continue
      }
      if (isAlwaysSkipped(entry.name)) {
        note(full, 'ELOCKED')
        continue
      }
      // The only reliable test on Windows: an exclusive lock shows up as EBUSY
      // on open, not on stat -- stat happily reports the size of a locked file.
      const readable = isReadable(full)
      if (readable !== true) {
        note(full, readable)
        continue
      }
      files++
      try {
        size += fs.statSync(full).size
      } catch (err) {
        // Size is only progress decoration; an unreadable stat is not fatal.
      }
    }
    if (overflow) {
      break
    }
  }

  return { skipped, size, files, overflow }
}

/**
 * Build a `filter` for node-tar that drops the skipped paths. tar passes paths
 * relative to the pack cwd, so resolve them back before comparing.
 */
const makeFilter = (root, skipped) => {
  const drop = new Set(skipped.map(d => d.path))
  const base = resolve(root)
  return (p) => {
    if (typeof p !== 'string') {
      return true
    }
    if (isAlwaysSkipped(basename(p)) || isSkippedDir(basename(p))) {
      return false
    }
    return !drop.has(resolve(base, p))
  }
}

module.exports = {
  scanFolder,
  makeFilter,
  isAlwaysSkipped,
  isSkippedDir,
  MAX_REPORT
}
