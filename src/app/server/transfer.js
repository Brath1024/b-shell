/**
 * transfer class
 */

const fs = require('original-fs')
const tar = require('tar')
const _ = require('../lib/lodash.js')
const log = require('../common/log')

const { FolderTransfer } = require('ssh2-scp/folder-transfer')
const { scanFolder, makeFilter } = require('./transfer-scan')

class Transfer {
  constructor ({
    remotePath,
    localPath,
    options = {},
    id,
    type = 'download',
    sftp,
    conn,
    sftpId,
    isDirectory = false,
    ws,
    encode = 'utf8'
  }) {
    this.id = id
    const isd = type === 'download'
    this.src = isd ? sftp : fs
    this.dst = isd ? fs : sftp
    this.sftp = sftp
    this.ownsSftp = false
    this.sftpId = sftpId
    this.srcPath = isd ? remotePath : localPath
    this.dstPath = !isd ? remotePath : localPath
    this.conn = conn
    this.pausing = false
    this.hadError = false
    this.isUpload = isd
    this.isDirectory = isDirectory
    this.options = options
    // 64 outstanding SFTP requests is more than many servers (and corporate
    // SFTP gateways) accept: they answer the excess with SSH_FX_FAILURE, which
    // reaches the user as "Failure" and leaves a truncated file behind. Small
    // files never noticed because the loop below shrinks the window to fit the
    // file; anything past 2 MB got the full 64. 16 keeps ~512 KB in flight,
    // which is still fast over a LAN and far friendlier to strict servers.
    this.concurrency = options.concurrency || 16
    this.chunkSize = options.chunkSize || 32768
    this.mode = options.mode
    this.encode = encode
    this.onData = _.throttle((data) => {
      ws.s({
        id: 'transfer:data:' + id,
        data
      })
    }, 3000)
    this.timers = {}

    this.ws = ws
    this.initTransfer(type)
  }

  shouldUseSsh2ScpTransfer = () => {
    if ((this.src && this.src.isSshFsFallback) || (this.dst && this.dst.isSshFsFallback)) {
      return true
    }
    return false
  }

  initTransfer = async (type) => {
    // For regular file transfers (not folder transfers, not SSH FS fallback),
    // create a separate SFTP channel on the same SSH connection so that
    // directory listing and other SFTP operations remain responsive.
    // Each transfer gets its own dedicated channel and closes it when done.
    if (
      !this.isDirectory &&
      this.conn &&
      !this.shouldUseSsh2ScpTransfer()
    ) {
      try {
        const separateSftp = await new Promise((resolve, reject) => {
          this.conn.sftp((err, sftp) => {
            if (err) {
              return reject(err)
            }
            resolve(sftp)
          })
        })
        this.sftp = separateSftp
        this.ownsSftp = true
        const isd = type === 'download'
        this.src = isd ? separateSftp : fs
        this.dst = isd ? fs : separateSftp
      } catch (e) {
        // Fallback to the shared SFTP channel (src/dst already set in constructor)
      }
    }

    if (this.shouldUseFolderTransfer(type)) {
      return this.ssh2ScpFolderTransfer(type)
    }
    if (this.shouldUseSsh2ScpTransfer()) {
      return this.ssh2ScpTransfer(type)
    }
    this.fastXfer(type)
  }

  shouldUseFolderTransfer = (type) => {
    return this.isDirectory &&
      this.conn
  }

  ssh2ScpFolderTransfer = async (type) => {
    let skipped = []
    let scanSize = null
    try {
      const remotePath = type === 'download' ? this.srcPath : this.dstPath
      const localPath = type === 'download' ? this.dstPath : this.srcPath
      // A folder upload packs the local tree with tar, and tar aborts on the
      // first file it cannot read. On Windows that file is routinely something
      // the system holds open exclusively (ntuser.dat.LOG2 next to the profile),
      // so one locked file used to cost the user the entire upload. Probe first,
      // hand tar a filter that drops the unreadable ones, and report them
      // afterwards instead of failing the batch.
      let tarAdapter = tar
      let folderSize = null
      if (type === 'upload') {
        const scan = scanFolder(localPath)
        skipped = scan.skipped
        folderSize = scan.size
        if (skipped.length > 0) {
          tarAdapter = {
            c: (opts = {}, files) => tar.c(
              Object.assign({}, opts, { filter: makeFilter(localPath, skipped) }),
              files
            ),
            x: (opts) => tar.x(opts)
          }
          // The unpacked size of the readable files is the only total the
          // archive can reach; the packer's own walk would count the skipped
          // ones and leave the progress bar stuck short of 100%.
          scanSize = scan.size
        }
        // Same reasoning as the single-file path: a folder that cannot fit is
        // worth rejecting before the upload starts, not after the server's
        // tar exits with a bare "Failure".
        const space = await new Promise(resolve => this.probeServerSpace(remotePath, resolve))
        if (space && folderSize > space.freeBytes) {
          const noSpace = new Error('Failure')
          noSpace.code = 4
          noSpace.freeBytes = space.freeBytes
          noSpace.totalBytes = space.totalBytes
          noSpace.skipped = skipped.length
          noSpace.skippedFiles = skipped.slice(0, 5).map(d => d.path)
          this.phase = 'preflight'
          throw noSpace
        }
      }
      const folderOpts = {
        type,
        remotePath,
        localPath,
        chunkSize: this.chunkSize,
        onProgress: (transferred, total) => {
          // `total` is the unpacked size of the readable files, while
          // `transferred` counts the archive bytes on the wire, which are
          // always larger (tar headers and padding). Clamp so the UI never
          // shows more than "7.2 MB / 7.0 MB".
          const cap = total || transferred
          this.onData({
            transferred: Math.min(transferred, cap),
            total
          })
        }
      }
      if (this.encode !== 'utf8') {
        folderOpts.iconv = require('iconv-lite')
        folderOpts.encoding = this.encode
      }
      this.scpTransfer = new FolderTransfer(this.conn, tarAdapter, folderOpts)
      if (scanSize !== null && this.scpTransfer) {
        this.scpTransfer.getLocalFolderSize = async () => scanSize
      }
      await this.scpTransfer.startTransfer()
      const state = this.scpTransfer.getState
        ? this.scpTransfer.getState()
        : {}
      this.onEnd({
        transferred: state.transferred,
        size: state.total,
        skipped: skipped.length,
        skippedFiles: skipped.slice(0, 5).map(d => d.path)
      })
    } catch (err) {
      err && (err.skipped = skipped.length)
      err && (err.skippedFiles = skipped.slice(0, 5).map(d => d.path))
      this.onError(err)
    }
  }

  ssh2ScpTransfer = async (type) => {
    try {
      const sshFs = type === 'download' ? this.src : this.dst
      const remotePath = type === 'download' ? this.srcPath : this.dstPath
      const localPath = type === 'download' ? this.dstPath : this.srcPath
      const { Transfer: Ssh2ScpTransfer } = require('ssh2-scp/transfer')
      this.scpTransfer = new Ssh2ScpTransfer(sshFs, {
        type,
        remotePath,
        localPath,
        chunkSize: this.chunkSize,
        onProgress: (transferred) => {
          this.onData(transferred)
        }
      })
      await this.scpTransfer.startTransfer()
      this.onEnd()
    } catch (err) {
      this.onError(err)
    }
  }

  tryCreateBuffer = (size) => {
    try {
      return Buffer.allocUnsafe(size)
    } catch (ex) {
      return ex
    }
  }

  // from https://github.com/mscdex/ssh2-streams/blob/master/lib/sftp.js
  fastXfer () {
    const { src, srcPath } = this
    this.phase = 'open-src'
    src.open(srcPath, 'r', this.onSrcOpen)
  }

  onSrcOpen = (err, sourceHandle) => {
    if (err) {
      return this.onError(err)
    }
    if (this.onDestroy) {
      return
    }
    const { src } = this
    const th = this

    th.srcHandle = sourceHandle
    th.phase = 'stat'

    src.fstat(th.srcHandle, this.tryStat)
  }

  tryStat = (err, attrs) => {
    const { src, srcPath } = this
    const th = this
    if (err) {
      if (src !== fs) {
        // Try stat() for sftp servers that may not support fstat() for
        // whatever reason
        src.stat(srcPath, (err_, attrs_) => {
          if (err_) {
            return th.onError(err_)
          }
          this.tryStat(null, attrs_)
        })
        return
      }
      return th.onError(err)
    }
    this.fsize = attrs.size
    // Uploading to a filesystem with less free space than the file needs can
    // only end one way, and finding that out after pushing two gigabytes over
    // a VPN is a waste of the user's afternoon. Ask first -- the same statvfs
    // extension the failure path uses, so both agree on the numbers.
    if (this.dst !== fs && !this.isDirectory && this.fsize > 0) {
      const dir = this.dstPath ? this.dstPath.replace(/[\\/][^\\/]*$/, '') || '/' : ''
      return this.probeServerSpace(dir, space => {
        if (space && space.freeBytes < this.fsize) {
          const noSpace = new Error('Failure')
          noSpace.code = 4
          noSpace.freeBytes = space.freeBytes
          noSpace.totalBytes = space.totalBytes
          this.phase = 'preflight'
          return th.onError(noSpace)
        }
        this.openDestination()
      })
    }
    this.openDestination()
  }

  openDestination = () => {
    this.phase = 'open-dst'
    this.dst.open(this.prepareDstPath(), 'w', this.onDstOpen)
  }

  // Uploads are written to a temporary sibling file and renamed once every
  // byte has landed. Opening the destination directly means a failed transfer
  // leaves a truncated or empty file behind -- which is exactly what users
  // report as "the upload produced a 0 byte file" -- and it also destroys a
  // pre-existing file the instant the transfer starts, before we know whether
  // it can succeed.
  prepareDstPath = () => {
    const { dst, dstPath } = this
    const isRemote = dst !== fs
    if (!isRemote || this.isDirectory) {
      this.openDstPath = dstPath
      return dstPath
    }
    const suffix = '.bshell-part'
    if (dstPath.toLowerCase().endsWith(suffix)) {
      this.openDstPath = dstPath
      return dstPath
    }
    this.openDstPath = dstPath + suffix
    this.tmpDstPath = this.openDstPath
    return this.openDstPath
  }

  // Not every SFTP server replaces on SSH_FXP_RENAME. OpenSSH's own
  // sftp-server answers FAILURE (code 4) when the destination name is already
  // taken, which surfaces to the user as "the server refused the write" even
  // though permissions and free space are fine. Re-uploading a file that is
  // already there is the usual way to hit it, so the swap needs to replace
  // explicitly instead of trusting the plain rename.
  // posix-rename@openssh.com is the extension that replaces; for servers
  // without it, unlink the old name first and rename again.
  renamePartial = (cb) => {
    const tmp = this.tmpDstPath
    const dstPath = this.dstPath
    this.tmpDstPath = undefined
    if (!tmp || !this.dst || !this.dst.rename) {
      return cb()
    }
    const dst = this.dst
    const unlinkThenRename = () => {
      if (!dst.unlink) {
        return cb()
      }
      dst.unlink(dstPath, () => {
        dst.rename(tmp, dstPath, err => cb(err))
      })
    }
    if (typeof dst.ext_openssh_rename === 'function') {
      return dst.ext_openssh_rename(tmp, dstPath, err => {
        if (!err) {
          return cb()
        }
        // Some servers advertise the extension but still refuse; the unlink
        // path below is the last resort rather than a retry of the same call.
        unlinkThenRename()
      })
    }
    // No extension: a plain rename already works whenever the name is free,
    // so only pay for the unlink when the server actually refused.
    dst.rename(tmp, dstPath, err => {
      if (!err) {
        return cb()
      }
      unlinkThenRename()
    })
  }

  discardPartial = (cb) => {
    const tmp = this.tmpDstPath
    this.tmpDstPath = undefined
    if (!tmp || !this.dst || !this.dst.unlink) {
      return cb()
    }
    this.dst.unlink(tmp, () => cb())
  }

  onDstOpen = (err, destHandle) => {
    if (err) {
      return this.onError(err)
    }

    if (this.onDestroy) {
      return
    }

    let {
      concurrency,
      chunkSize,
      mode
    } = this
    const onstep = this.onData
    const { src, dst, dstPath } = this
    const th = this

    // internal state variables
    let pdst = 0
    let total = 0
    let bufsize = chunkSize * concurrency

    const { fsize } = this

    th.dstHandle = destHandle

    let hadError = false

    function onerror (err) {
      if (hadError) return
      hadError = true
      // Remember which step died: "Failure" on its own tells the user nothing
      // about whether the server refused the open, the write or the rename.
      if (err && !th.phase) {
        th.phase = 'write'
      }
      const canCloseSrc = th.srcHandle && (src === fs || (src.outgoing && src.outgoing.state === 'open'))
      const canCloseDst = th.dstHandle && (dst === fs || (dst.outgoing && dst.outgoing.state === 'open'))

      const finish = () => {
        if (err) {
          th.discardPartial(() => th.onError(err))
        } else {
          // The whole file is on the wire: only now may the destination name
          // be swapped in, so a half-written upload never looks like a result.
          th.renamePartial(renameErr => {
            if (renameErr) {
              th.phase = 'rename'
              return th.onError(renameErr)
            }
            th.onEnd()
          })
        }
      }

      const closeHandles = () => {
        let left = 0
        if (canCloseSrc) ++left
        if (canCloseDst) ++left
        const done = () => {
          if (--left === 0) {
            finish()
          }
        }
        if (left === 0) {
          finish()
          return
        }
        if (canCloseSrc) {
          src.close(th.srcHandle, () => {
            th.srcHandle = undefined
            done()
          })
        }
        if (canCloseDst) {
          dst.close(th.dstHandle, () => {
            th.dstHandle = undefined
            done()
          })
        }
      }

      // Do not preserve source file mtime on destination after transfer.
      // The uploaded/downloaded file should have the transfer time as both
      // create time and modify time, which is the common practice for
      // SFTP/FTP clients (e.g. OpenSSH sftp, FileZilla).
      closeHandles()
    }

    if (fsize <= 0) {
      return onerror()
    }

    // Use less memory where possible
    while (bufsize > fsize) {
      if (concurrency === 1) {
        bufsize = fsize
        break
      }
      bufsize -= chunkSize
      --concurrency
    }

    const readbuf = th.tryCreateBuffer(bufsize)
    if (readbuf instanceof Error) {
      return th.onError(readbuf)
    }

    if (mode !== undefined) {
      const chmodPath = th.openDstPath || dstPath
      dst.fchmod(th.dstHandle, mode, function tryAgain (err) {
        if (err) {
          // Try chmod() for sftp servers that may not support fchmod() for
          // whatever reason
          dst.chmod(chmodPath, mode, function (err_) {
            tryAgain()
          })
          return
        }
        beginWrite()
      })
    } else {
      beginWrite()
    }

    // Until the first byte is on the wire the failure is still an "open"
    // problem; from here on it is a write problem, and the report should say so.
    function beginWrite () {
      th.phase = 'write'
      startReads()
    }

    function onread (err, nb, data, dstpos, datapos, origChunkLen) {
      if (hadError) {
        return
      }
      if (err) {
        return onerror(err)
      }

      if (th.onDestroy) {
        return
      }

      datapos = datapos || 0

      dst.write(th.dstHandle, readbuf, datapos, nb, dstpos, writeCb)

      function writeCb (err) {
        if (hadError) {
          return
        }
        if (err) {
          return onerror(err)
        }

        total += nb
        onstep && onstep(total, nb, fsize)

        if (nb < origChunkLen) {
          return singleRead(datapos, dstpos + nb, origChunkLen - nb)
        }

        if (total === fsize) {
          return onerror()
        }

        if (pdst >= fsize) {
          return
        }

        const chunk = (pdst + chunkSize > fsize ? fsize - pdst : chunkSize)
        singleRead(datapos, pdst, chunk)
        pdst += chunk
      }
    }

    function makeCb (psrc, pdst, chunk) {
      return function (err, nb, data) {
        onread(err, nb, data, pdst, psrc, chunk)
      }
    }

    function singleRead (psrc, pdst, chunk) {
      if (th.onDestroy || hadError) {
        return
      }
      if (th.pausing) {
        th.timers[psrc + ':' + pdst] = setTimeout(() => {
          singleRead(psrc, pdst, chunk)
        }, 2)
        return
      }
      src.read(
        th.srcHandle,
        readbuf,
        psrc,
        chunk,
        pdst,
        makeCb(psrc, pdst, chunk)
      )
    }

    function startReads () {
      let reads = 0
      let psrc = 0
      while (pdst < fsize && reads < concurrency) {
        const chunk = (pdst + chunkSize > fsize ? fsize - pdst : chunkSize)
        singleRead(psrc, pdst, chunk)
        psrc += chunk
        pdst += chunk
        ++reads
      }
    }
  }

  onEnd = (data = null, id = this.id, ws = this.ws) => {
    ws?.s({
      id: 'transfer:end:' + id,
      data
    })
  }

  // SFTP has no "disk full" status: OpenSSH answers a write that runs out of
  // space with the generic SSH_FX_FAILURE, and so does a quota overrun or an
  // immutable file. The one question the user has -- is it my connection or
  // the server's disk? -- is answerable: statvfs@openssh.com reports free
  // bytes for the target filesystem. Ask it whenever a write fails, and ship
  // the numbers so the renderer can say "the disk is full" instead of
  // "common causes include...".
  probeServerSpace = (dirPath, report) => {
    const sftp = this.dst !== fs ? this.dst : this.src
    if (!sftp || !sftp.ext_openssh_statvfs) {
      return report(null)
    }
    // The path we care about often does not exist yet -- a folder upload lets
    // the server create the destination, and a file upload names a file that
    // is not there. statvfs on a missing path fails, so walk up to the first
    // ancestor that does exist; that is the filesystem the bytes land on.
    const candidates = []
    let current = dirPath || '/'
    for (let i = 0; i < 8; i++) {
      candidates.push(current)
      const parent = current.replace(/[\\/][^\\/]*$/, '')
      if (!parent || parent === current) {
        break
      }
      current = parent
    }
    const tryNext = (index) => {
      if (index >= candidates.length) {
        return report(null)
      }
      sftp.ext_openssh_statvfs(candidates[index], (err, stats) => {
        if (err || !stats) {
          return tryNext(index + 1)
        }
        const free = Number(stats.f_bavail) * Number(stats.f_frsize)
        const total = Number(stats.f_blocks) * Number(stats.f_frsize)
        if (!isFinite(free) || !isFinite(total) || total <= 0) {
          return tryNext(index + 1)
        }
        report({ freeBytes: free, totalBytes: total })
      })
    }
    tryNext(0)
  }

  onError = (err = '', id = this.id, ws = this.ws) => {
    if (!err) {
      return this.onEnd()
    }
    // The raw SFTP status string ("Failure", "Permission denied") has no room
    // for the one question a user actually has -- which file, and on which
    // side? Ship the code and the path so the renderer can say something
    // actionable instead of reprinting the stack.
    const isUpload = this.dst !== fs
    const send = (space) => {
      ws && ws.s({
        id: 'transfer:err:' + id,
        error: {
          message: err.message,
          stack: err.stack,
          code: err.code,
          remotePath: isUpload ? this.dstPath : this.srcPath,
          direction: isUpload ? 'upload' : 'download',
          phase: this.phase || '',
          // Files the folder scan had to drop before packing. Without this the
          // user gets an unrelated-looking failure with no hint that the folder
          // contained locked system files at all.
          skipped: err.skipped || 0,
          skippedFiles: err.skippedFiles || [],
          freeBytes: space ? space.freeBytes : err.freeBytes,
          totalBytes: space ? space.totalBytes : err.totalBytes
        }
      })
    }
    const failedWrite = err.code === 4 && this.phase === 'write'
    // A folder upload never speaks SFTP for the payload: the server's own
    // `mkdir -p && tar -xf -` does, so its stderr arrives as a plain Error
    // ("No space left on device") with no status code at all. Treat any
    // upload-side failure as worth a space probe -- it costs one round trip
    // and it is the difference between "Failure" and "the disk is full".
    const worthProbing = failedWrite || (isUpload && err.code === 4) || /no space left|disk full|quota/i.test(String(err.message || ''))
    // The pre-flight check already knows the numbers; do not ask twice.
    if (err.freeBytes !== undefined || !worthProbing || !isUpload) {
      return send(null)
    }
    const dir = this.dstPath ? this.dstPath.replace(/[\\/][^\\/]*$/, '') || '/' : ''
    this.probeServerSpace(dir, space => send(space))
  }

  pause = () => {
    this.pausing = true
    this.scpTransfer && this.scpTransfer.pause && this.scpTransfer.pause()
  }

  resume = () => {
    this.pausing = false
    this.scpTransfer && this.scpTransfer.resume && this.scpTransfer.resume()
  }

  kill = () => {
    if (this.src && this.srcHandle && this.src.close) {
      this.src.close(this.srcHandle, log.error)
    }
    if (this.dst && this.dstHandle && this.dst.close) {
      this.dst.close(this.dstHandle, log.error)
    }
    // Close the transfer-specific SFTP channel if we created one
    if (this.ownsSftp && this.sftp && this.sftp.end) {
      this.sftp.end()
    }
    this.src = null
    this.dst = null
    this.srcHandle = null
    this.dstHandle = null
  }

  destroy = () => {
    this.onDestroy = true
    this.scpTransfer && this.scpTransfer.destroy && this.scpTransfer.destroy()
    setTimeout(this.kill, 200)
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    if (this.timers) {
      Object.keys(this.timers).forEach(k => {
        clearTimeout(this.timers[k])
        this.timers[k] = null
      })
      this.timers = null
    }
  }

  // end
}

module.exports = {
  Transfer,
  transferKeys: [
    'pause',
    'resume',
    'destroy'
  ]
}
