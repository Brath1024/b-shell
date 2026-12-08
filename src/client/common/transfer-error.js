/**
 * Turn a file transfer failure into something the user can act on.
 *
 * Servers answer SFTP requests with a status code, and @electerm/ssh2 surfaces
 * that code's name straight as `err.message` -- so a refused write reaches the
 * UI as the word "Failure", which tells nobody anything. The server already
 * sends the code, the phase and the remote path along with the message; this
 * module turns that into a sentence and keeps the raw text for the log.
 */

// SFTP status codes, from the protocol spec (draft-ietf-secsh-filexfer).
const CODE_TEXT = {
  0: 'success',
  1: 'end-of-file',
  2: 'no-such-file',
  3: 'permission-denied',
  4: 'failure',
  5: 'bad-message',
  6: 'no-connection',
  7: 'connection-lost',
  8: 'op-unsupported'
}

const BY_NAME = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8
}

// Not every transfer fails at the SFTP layer: a folder upload packs the local
// tree first, so the local filesystem can be the one refusing. Node reports
// those with an errno and no status code, and they used to fall through to the
// generic sentence, printing "EBUSY: resource busy or locked, open
// 'C:\Users\...\ntuser.dat.LOG2'" verbatim.
const ERRNO = {
  EBUSY: 'busy',
  ELOCKED: 'busy',
  EACCES: 'noAccess',
  EPERM: 'noAccess',
  ENOSPC: 'noSpace',
  EDQUOT: 'noSpace',
  EROFS: 'readOnlyFs',
  ENAMETOOLONG: 'nameTooLong',
  ENOENT: 'localMissing',
  ELOOP: 'loop',
  EMFILE: 'tooMany',
  ENFILE: 'tooMany'
}

// Node's errno messages embed the offending local path: "EBUSY: resource busy
// or locked, open 'C:\Users\me\ntuser.dat.LOG2'". For a *local* read failure
// that path is the useful one -- the remote destination tells the user nothing.
const localPathOf = (error) => {
  const m = /'([^']+)'/.exec(String((error && error.message) || ''))
  return m ? m[1] : ''
}

const errnoOf = (error) => {
  if (!error) {
    return null
  }
  if (typeof error.code === 'string' && ERRNO[error.code] !== undefined) {
    return error.code
  }
  // Node puts the syscall and the path into the message; the errno is the
  // leading token.
  const m = /^(E[A-Z]+):/.exec(String(error.message || ''))
  return m && ERRNO[m[1]] !== undefined ? m[1] : null
}

const DICT = {
  zh: {
    noSuchFile: '服务器上没有这个路径：{path}',
    noSuchFileHint: '确认目录存在，且大小写与实际一致。',
    permissionDenied: '没有权限写入文件 {path}',
    permissionDeniedHint: '检查该目录的属主和权限，或换一个有写权限的目录。',
    failure: '服务器拒绝写入文件 {path}',
    failureHint: '常见原因：目标位置已有同名文件而服务器不允许覆盖、没有写权限，或磁盘空间不足。',
    diskFull: '服务器磁盘已满，无法写入 {path}',
    diskFullHint: '该分区剩余 {free}，总共 {total}。这不是权限或网络问题——服务器上确实没有空间了，清理空间或换一台机器再传。',
    diskFullNoPath: '服务器磁盘已满，无法写入',
    diskFullNoPathHint: '目标分区剩余 {free}，总共 {total}。清理空间或换一台机器再传。',
    unsupported: '服务器不支持这个操作：{path}',
    unsupportedHint: '部分精简版 SFTP 服务（或 FTP 网关）不支持该请求，可改用 SCP 方式。',
    connectionLost: '连接已断开，传输中断：{path}',
    connectionLostHint: '可能是网络抖动或服务端超时，重连后重新上传。',
    badMessage: '服务器返回了无法识别的响应：{path}',
    badMessageHint: '这通常是服务端实现不完整导致的，可尝试用 SCP 方式传输。',
    phaseOpen: '打开目标文件失败',
    phaseWrite: '写数据失败',
    phaseRename: '写入完成后重命名失败',
    renameHint: '目标位置已有同名文件，而这个服务器不允许直接覆盖。先删掉服务器上的同名文件再传即可；新版客户端会自动覆盖。',
    phaseStat: '读取源文件信息失败',
    phasePreflight: '传输前检查目标空间时失败',
    noSuchFileNoPath: '服务器上没有这个路径',
    permissionDeniedNoPath: '没有写入权限',
    failureNoPath: '服务器拒绝了写入请求',
    unsupportedNoPath: '服务器不支持这个操作',
    connectionLostNoPath: '连接已断开，传输中断',
    badMessageNoPath: '服务器返回了无法识别的响应',
    busy: '本地文件 {path} 正被其他程序占用，无法读取',
    busyHint: '这是 Windows 系统文件（如 ntuser.dat.LOG2）或正在被编辑的文件，已被跳过；其余文件会正常传输。',
    noAccess: '没有权限读取本地文件 {path}',
    noAccessHint: '检查该文件或目录的权限，或换一个位置重新选择。',
    noSpace: '磁盘空间不足，无法读取 {path} 所在目录',
    noSpaceHint: '清理磁盘后重试。',
    readOnlyFs: '{path} 位于只读文件系统上',
    readOnlyFsHint: '换一个可写的位置。',
    nameTooLong: '文件名过长：{path}',
    nameTooLongHint: '服务器或文件系统对路径长度有限制，缩短目录层级后重试。',
    localMissing: '本地文件已不存在：{path}',
    localMissingHint: '文件可能在传输开始后被移动或删除。',
    loop: '符号链接形成循环：{path}',
    loopHint: '该目录里有指向自身的链接，已跳过。',
    tooMany: '打开的文件过多，无法读取 {path}',
    tooManyHint: '稍后重试，或分批传输。',
    skippedTitle: '部分文件已跳过',
    skippedNote: '已跳过 {n} 个无法读取的文件',
    skippedNoteHint: '包括 {sample}。',
    generic: '传输失败：{message}'
  },
  en: {
    noSuchFile: 'No such path on the server: {path}',
    noSuchFileHint: 'Check that the directory exists and the case matches.',
    permissionDenied: 'No permission to write {path}',
    permissionDeniedHint: 'Check the owner and mode of that directory, or pick a writable one.',
    failure: 'The server refused to write {path}',
    failureHint: 'Usually a file of that name is already there and the server will not overwrite it, no write permission, or no free space.',
    diskFull: 'The server is out of disk space, so {path} was not written',
    diskFullHint: 'The filesystem has {free} free of {total}. This is not a permission or network problem -- the machine really has no room left. Free some space there, or upload to another host.',
    diskFullNoPath: 'The server is out of disk space',
    diskFullNoPathHint: 'The filesystem has {free} free of {total}. Free some space there, or upload to another host.',
    unsupported: 'The server does not support this operation: {path}',
    unsupportedHint: 'Some stripped-down SFTP servers and FTP gateways reject it; try the SCP fallback.',
    connectionLost: 'The connection dropped mid-transfer: {path}',
    connectionLostHint: 'Reconnect and upload again.',
    badMessage: 'The server sent a response we cannot read: {path}',
    badMessageHint: 'This usually means an incomplete server implementation; try the SCP fallback.',
    phaseOpen: 'failed to open the destination',
    phaseWrite: 'failed while writing data',
    phaseRename: 'failed to rename after writing',
    renameHint: 'A file of that name is already there and this server refuses to overwrite it. Delete the old copy and upload again; the current client replaces it automatically.',
    phaseStat: 'failed to read the source file',
    phasePreflight: 'failed the free-space check before transferring',
    noSuchFileNoPath: 'That path does not exist on the server',
    permissionDeniedNoPath: 'No permission to write there',
    failureNoPath: 'The server refused the write',
    unsupportedNoPath: 'The server does not support this operation',
    connectionLostNoPath: 'The connection dropped mid-transfer',
    badMessageNoPath: 'The server sent a response we cannot read',
    busy: 'Local file {path} is locked by another program',
    busyHint: 'This is a Windows system file (such as ntuser.dat.LOG2) or a file still being written; it was skipped and the rest of the folder goes through.',
    noAccess: 'No permission to read the local file {path}',
    noAccessHint: 'Check the mode of that file or folder, or pick a different location.',
    noSpace: 'Not enough disk space to read {path}',
    noSpaceHint: 'Free up space and try again.',
    readOnlyFs: '{path} is on a read-only filesystem',
    readOnlyFsHint: 'Pick a writable location.',
    nameTooLong: 'The file name is too long: {path}',
    nameTooLongHint: 'The server or filesystem caps the path length; flatten the folders and retry.',
    localMissing: 'The local file is gone: {path}',
    localMissingHint: 'It may have been moved or deleted after the transfer started.',
    loop: 'Symlinks form a loop at {path}',
    loopHint: 'That folder links back to itself, so it was skipped.',
    tooMany: 'Too many open files to read {path}',
    tooManyHint: 'Retry later, or transfer in smaller batches.',
    skippedTitle: 'Some files were skipped',
    skippedNote: 'Skipped {n} unreadable file(s)',
    skippedNoteHint: 'Including {sample}.',
    generic: 'Transfer failed: {message}'
  }
}

const getLang = () => {
  const lang = String(window.store?.config?.language || 'en_us')
  return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/**
 * Title + body for the "finished, but not everything arrived" case. Exported so
 * the panel does not have to hardcode any Chinese or English of its own.
 */
export const transferSkippedNotice = (payload = {}) => {
  const description = describeSkipped(payload)
  if (!description) {
    return null
  }
  return {
    title: getDict().skippedTitle,
    description
  }
}

const getDict = () => DICT[getLang()]

const fill = (str, vars) => str.replace(/\{(\w+)\}/g, (all, key) => (
  vars[key] === undefined || vars[key] === '' ? all : String(vars[key])
))

// The server does not always tell us the path (older payloads carry only the
// message), and dropping a placeholder out of a sentence leaves "write to  --
// usually a full disk" with a double space. Collapse the wreckage.
const tidy = (text) => String(text)
  .replace(/[ \t]{2,}/g, ' ')
  .trim()

export const codeOf = (error) => {
  if (!error) {
    return null
  }
  const raw = error.code
  if (typeof raw === 'number') {
    return raw
  }
  if (typeof raw === 'string') {
    if (BY_NAME[raw.toUpperCase()] !== undefined) {
      return BY_NAME[raw.toUpperCase()]
    }
    const n = Number(raw)
    if (!isNaN(n)) {
      return n
    }
  }
  // Older payloads only carry the status name in the message.
  const msg = String(error.message || '').toUpperCase()
  return BY_NAME[msg] === undefined ? null : BY_NAME[msg]
}

/**
 * Build the Error handed to the UI. `code`, `path`, `direction` and `phase`
 * stay on the object so callers can branch without parsing text, and
 * `userMessage` carries the ready-to-display sentence.
 */
export const makeTransferError = (raw = {}) => {
  const err = new Error(raw.message || 'Transfer failed')
  err.code = raw.code
  err.path = raw.remotePath
  err.direction = raw.direction
  err.phase = raw.phase
  err.remoteStack = raw.stack
  // A folder upload drops the files it cannot read instead of failing, so the
  // count has to survive into the sentence: "3 files skipped" is the difference
  // between a success the user trusts and a silent data loss.
  err.skipped = raw.skipped || 0
  err.skippedFiles = raw.skippedFiles || []
  // statvfs numbers, when the main process managed to read them. They turn the
  // vague SSH_FX_FAILURE into "the disk is full: 0 B free of 97.9 GB".
  err.freeBytes = raw.freeBytes
  err.totalBytes = raw.totalBytes
  err.userMessage = humanizeTransferError(err)
  return err
}

/**
 * A one-line, actionable summary. Falls back to the server's own wording when
 * the code is unknown, so nothing is ever swallowed.
 */
export const humanizeTransferError = (error) => {
  if (!error) {
    return ''
  }
  const dict = getDict()
  const errno = errnoOf(error)
  // Older payloads carry no path. Substituting a noun keeps the sentence
  // grammatical -- blanking the placeholder leaves "write to  --" behind.
  const rawPath = (errno && localPathOf(error)) || error.path || error.remotePath || ''
  const path = rawPath || (getLang() === 'zh' ? '该文件' : 'that file')
  const space = serverSpace(error)
  const name = space
    ? 'diskFull'
    : (errno ? ERRNO[errno] : blockName(codeOf(error)))
  const phrase = dict[rawPath ? name : name + 'NoPath'] || dict[name] || dict.generic
  const main = tidy(fill(phrase, {
    path,
    message: error.message || 'unknown error',
    free: space ? fmtBytes(space.freeBytes) : '',
    total: space ? fmtBytes(space.totalBytes) : ''
  }))
  const extra = dict[name + 'Hint']
  const phase = phaseName(error.phase)
  const parts = [main]
  if (extra) {
    parts.push(tidy(fill(extra, {
      path,
      free: space ? fmtBytes(space.freeBytes) : '',
      total: space ? fmtBytes(space.totalBytes) : ''
    })))
  }
  if (phase) {
    parts.push(dict[phase])
  }
  if (error.phase === 'rename' && dict.renameHint) {
    parts.push(dict.renameHint)
  }
  // A folder upload can drop locked files and still succeed; say how many so
  // "the count does not match" is never a mystery.
  const skipped = describeSkipped(error)
  if (skipped) {
    parts.push(skipped)
  }
  return parts.join(' ')
}

// SFTP reports an out-of-space write as the generic SSH_FX_FAILURE, so the
// status code alone cannot tell "disk full" from "quota" or "read-only mount".
// The main process asks statvfs@openssh.com after such a failure and ships the
// numbers; a filesystem with (next to) nothing left is the common case by far.
const NEARLY_FULL_BYTES = 1024 * 1024

const serverSpace = (error) => {
  const free = Number(error.freeBytes)
  const total = Number(error.totalBytes)
  if (!isFinite(free) || !isFinite(total) || total <= 0) {
    return null
  }
  const nearlyFull = free <= NEARLY_FULL_BYTES || free / total < 0.005
  return nearlyFull ? { freeBytes: free, totalBytes: total } : null
}

const fmtBytes = (n) => {
  const v = Number(n)
  if (!isFinite(v) || v < 0) {
    return ''
  }
  if (v >= 1024 * 1024 * 1024) {
    return (v / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
  }
  if (v >= 1024 * 1024) {
    return (v / (1024 * 1024)).toFixed(1) + ' MB'
  }
  if (v >= 1024) {
    return (v / 1024).toFixed(1) + ' KB'
  }
  return v + ' B'
}

/**
 * The "3 files were skipped" sentence on its own, for the success path -- a
 * transfer that finished is not an error, but the user still has to know the
 * folder did not arrive in full.
 */
export const describeSkipped = (payload = {}) => {
  const n = Number(payload.skipped || 0)
  if (n <= 0) {
    return ''
  }
  const dict = getDict()
  const sample = (payload.skippedFiles || []).join(', ')
  const parts = [tidy(fill(dict.skippedNote, { n }))]
  if (sample) {
    parts.push(tidy(fill(dict.skippedNoteHint, { sample })))
  }
  return parts.join(' ')
}

const blockName = (code) => {
  switch (code) {
    case 2:
      return 'noSuchFile'
    case 3:
      return 'permissionDenied'
    case 4:
      return 'failure'
    case 5:
      return 'badMessage'
    case 6:
    case 7:
      return 'connectionLost'
    case 8:
      return 'unsupported'
    default:
      return 'generic'
  }
}

const phaseName = (phase) => {
  switch (phase) {
    case 'open-dst':
      return 'phaseOpen'
    case 'write':
      return 'phaseWrite'
    case 'rename':
      return 'phaseRename'
    case 'stat':
      return 'phaseStat'
    case 'preflight':
      return 'phasePreflight'
    default:
      return ''
  }
}

export { CODE_TEXT }
