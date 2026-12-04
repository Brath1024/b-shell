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

const DICT = {
  zh: {
    noSuchFile: '服务器上没有这个路径：{path}',
    noSuchFileHint: '确认目录存在，且大小写与实际一致。',
    permissionDenied: '没有权限写入文件 {path}',
    permissionDeniedHint: '检查该目录的属主和权限，或换一个有写权限的目录。',
    failure: '服务器拒绝写入文件 {path}',
    failureHint: '常见原因：磁盘空间不足、配额超限，或该目录是只读挂载。',
    unsupported: '服务器不支持这个操作：{path}',
    unsupportedHint: '部分精简版 SFTP 服务（或 FTP 网关）不支持该请求，可改用 SCP 方式。',
    connectionLost: '连接已断开，传输中断：{path}',
    connectionLostHint: '可能是网络抖动或服务端超时，重连后重新上传。',
    badMessage: '服务器返回了无法识别的响应：{path}',
    badMessageHint: '这通常是服务端实现不完整导致的，可尝试用 SCP 方式传输。',
    phaseOpen: '打开目标文件失败',
    phaseWrite: '写数据失败',
    phaseRename: '写入完成后重命名失败',
    phaseStat: '读取源文件信息失败',
    noSuchFileNoPath: '服务器上没有这个路径',
    permissionDeniedNoPath: '没有写入权限',
    failureNoPath: '服务器拒绝了写入请求',
    unsupportedNoPath: '服务器不支持这个操作',
    connectionLostNoPath: '连接已断开，传输中断',
    badMessageNoPath: '服务器返回了无法识别的响应',
    generic: '传输失败：{message}'
  },
  en: {
    noSuchFile: 'No such path on the server: {path}',
    noSuchFileHint: 'Check that the directory exists and the case matches.',
    permissionDenied: 'No permission to write {path}',
    permissionDeniedHint: 'Check the owner and mode of that directory, or pick a writable one.',
    failure: 'The server refused to write {path}',
    failureHint: 'Usually a full disk, an exceeded quota, or a read-only mount.',
    unsupported: 'The server does not support this operation: {path}',
    unsupportedHint: 'Some stripped-down SFTP servers and FTP gateways reject it; try the SCP fallback.',
    connectionLost: 'The connection dropped mid-transfer: {path}',
    connectionLostHint: 'Reconnect and upload again.',
    badMessage: 'The server sent a response we cannot read: {path}',
    badMessageHint: 'This usually means an incomplete server implementation; try the SCP fallback.',
    phaseOpen: 'failed to open the destination',
    phaseWrite: 'failed while writing data',
    phaseRename: 'failed to rename after writing',
    phaseStat: 'failed to read the source file',
    noSuchFileNoPath: 'That path does not exist on the server',
    permissionDeniedNoPath: 'No permission to write there',
    failureNoPath: 'The server refused the write',
    unsupportedNoPath: 'The server does not support this operation',
    connectionLostNoPath: 'The connection dropped mid-transfer',
    badMessageNoPath: 'The server sent a response we cannot read',
    generic: 'Transfer failed: {message}'
  }
}

const getLang = () => {
  const lang = String(window.store?.config?.language || 'en_us')
  return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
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
  const code = codeOf(error)
  // Older payloads carry no path. Substituting a noun keeps the sentence
  // grammatical -- blanking the placeholder leaves "write to  --" behind.
  const rawPath = error.path || error.remotePath || ''
  const path = rawPath || (getLang() === 'zh' ? '该文件' : 'that file')
  const name = blockName(code)
  const phrase = dict[rawPath ? name : name + 'NoPath'] || dict[name] || dict.generic
  const main = tidy(fill(phrase, { path, message: error.message || 'unknown error' }))
  const extra = dict[name + 'Hint']
  const phase = phaseName(error.phase)
  const parts = [main]
  if (extra) {
    parts.push(tidy(fill(extra, { path })))
  }
  if (phase) {
    parts.push(dict[phase])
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
    default:
      return ''
  }
}

export { CODE_TEXT }
