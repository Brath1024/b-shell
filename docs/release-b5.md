# b-shell 5.11.8-bshell.5

用户报的第二个传文件问题：**把整个目录往服务器上传时，只要目录里有被系统锁定的文件，整次传输就失败。**

## 为什么会这样

报错是 `EBUSY: resource busy or locked, open 'C:\Users\2718\ntuser.dat.LOG2'`。`ntuser.dat` 是 Windows 用户注册表的日志文件，系统独占持有它，任何程序都打不开。

目录上传走的不是逐文件 SFTP 写，而是一条 tar 流：本地打包、远端 `tar -xf` 解包。`node-tar` 的设计是「任何一个条目读失败就让整条流报错」，于是锁定的那一个文件把整个目录的上传带走了——其余的几百个文件全都传不上去。

顺带修的另一处：这个错误是 Node 的 errno，原来的错误翻译表只认 SFTP 状态码，所以它落在兜底分支里，界面直接把 `EBUSY: ...` 原文弹出来，用户看不出「这是本地文件的读取问题、跟服务器无关」。

## 改了什么

- **跳过读不了的文件，继续传其余文件**：上传前先扫一遍源目录，实测每个文件能否 `open`，把打不开的（被占用、无权限、符号链接循环）记下来，然后把这批路径作为 tar 的过滤规则。传输正常完成，结束后弹一条提示：「已跳过 2 个无法读取的文件，包括 `C:\Users\2718\ntuser.dat.LOG2`」。
- **顺便排除一批永远不该传的系统文件**：`ntuser.dat` 系列、`usrclass.dat` 系列、`pagefile.sys`、`hiberfil.sys`、`swapfile.sys`、`System Volume Information`、`$Recycle.Bin` 等。这些既传不上去，也没有传输价值。
- **错误文案按 errno 分类**：文件被占用 →「本地文件 X 正被其他程序占用，无法读取」；无权限 →「没有权限读取本地文件 X」；磁盘满、只读文件系统、路径过长、符号链接循环各有对应说明。中英双语。
- **进度条不再超过 100%**：tar 归档字节数（含头部与填充）恒大于源文件解包大小，原来会出现「7.2 MB / 7.0 MB」，现在按源大小截断。

## 验证

用 `@electerm/ssh2` 起了一个可控的 SFTP 服务，并给它实现了 `exec` 通道（目录上传依赖 `mkdir -p && tar -xf -`），再用 Windows 的独占文件句柄真的锁住一个文件：

- 源目录：`a.py`(1 KB)、`b.py`(2 KB)、`sub/c.py`(4 KB)、`locked.bin`(512 B，被独占锁)、`ntuser.dat.LOG2`(128 B)
- 改动前的 tar 层行为：`{"errored":"EBUSY: resource busy or locked, open '...locked.bin'","entries":[]}` —— 整包 0 条目，完全复现用户报错
- 改动后：`{"transferred":10752,"size":7168,"skipped":2,"skippedFiles":["...locked.bin","...ntuser.dat.LOG2"]}`，远端实际落地 `a.py` 1024 B、`b.py` 2048 B、`sub/c.py` 4096 B
- 两个仓库（开源版与 Pro）各自跑通同一套验证

## 下载

| 平台 | 文件 |
| --- | --- |
| Windows x64（免安装） | `b-shell-5.11.8-bshell.5-win-x64-portable.7z`（84.0 MB） |

SHA256：

```
F2C7298FD1A1FB7C6F2E4DDD01348388ABA7E85AC7BB0DB24D8BF10E9F45AA1D
```

校验：

```powershell
certutil -hashfile b-shell-5.11.8-bshell.5-win-x64-portable.7z SHA256
```

macOS 包仍停在 `5.11.8-bshell.3`，本次只更新 Windows。