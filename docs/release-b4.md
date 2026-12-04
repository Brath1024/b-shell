# b-shell 5.11.8-bshell.4

修掉了一个从上游带进来的传文件问题：**SFTP 上传失败时只弹一个 `Failure`，并且在服务器上留一个 0 字节或半截的文件。**

## 为什么会这样

`Failure` 是 `SSH_FX_FAILURE` 这个 SFTP 状态码的名字，`ssh2` 直接把它当成 `err.message` 抛出来。而 `transfer.js` 在把错误发给界面前，把 `err.code`、远端路径、传输方向、失败阶段全丢了，于是界面手里只有一个字符串 `Failure`，只能原样弹出来。

写窗口的问题更隐蔽：原来一次并发 64 个写请求（64 × 32 KB = 2 MB 缓冲）。不少服务器和 SFTP 网关扛不住这种密度，会回一个笼统的 `SSH_FX_FAILURE`。循环在文件小于缓冲时会自动收窄窗口，所以**小文件一直看起来是好的**，超过大约 2 MB 才稳定失败——这也是这个问题能一直藏着的原因。

## 改了什么

- **错误说人话**：状态码映射成「服务器拒绝写入文件 `FMC0640.py`／常见原因：磁盘空间不足、配额超限，或该目录是只读挂载」这样的句子，并带上方向与阶段（打开源文件 / 写数据 / 改名）。中英双语，跟随界面语言。
- **不再留残骸**：上传先写 `<目标名>.bshell-part`，成功才 `rename` 成正式名字，失败就 `unlink` 临时文件。中断不会再破坏服务器上已有的同名文件，也不会留 0 字节空壳。
- **并发 64 → 16**：降低单次在途写请求数，兼顾吞吐和服务器容忍度。
- **弹窗改成一行标题**：标题只取第一行，正文最多 3 帧栈，完整栈留给控制台。原来整段栈被当成标题。

## 验证

用本地 `@electerm/ssh2` 起了一个可控的 SFTP 服务，让它在偏移 65536 之后对 `WRITE` 返回 `SSH_FX_FAILURE`：

- 复现（改动前）：`{"message":"Failure"}`，远端留下 64720 字节的截断文件。
- 改动后：`{"message":"Failure","code":4,"remotePath":"write-fail.py","direction":"upload","phase":"write"}`，远端**目录为空，无 `.bshell-part` 残留**。
- 正常路径：307200 B、2 MB 多批次上传全部成功，覆盖已有文件也正常；`7za t` 校验通过。
- 解压包实测：`b-shell.exe` 起窗正常，标题 `b-shell - 新连接`，退出后无残留进程。

## 下载

| 平台 | 文件 |
| --- | --- |
| Windows x64（免安装） | `b-shell-5.11.8-bshell.4-win-x64-portable.7z`（84.0 MB） |

SHA256：

```
462BEF7FF1CD220A540D93976BB0931172E58DF277FC4D099BFB18ECE30FBA28
```

校验：

```powershell
certutil -hashfile b-shell-5.11.8-bshell.4-win-x64-portable.7z SHA256
```

macOS 包仍停在 `5.11.8-bshell.3`，本次只更新 Windows。