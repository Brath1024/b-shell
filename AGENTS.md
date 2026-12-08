# AGENTS.md — 接手 b-shell 二次开发前请先读这篇

本文件写给 AI agent（也写给人类开发者）：读完可以直接开始改代码、跑测试、出包。
用户可见的说明在 [README.md](README.md)，Xshell 迁移细节在 [docs/xshell-import.md](docs/xshell-import.md)，
**本次交付做到哪一步、证据与遗留项**在 [docs/handover.md](docs/handover.md)（接手先看那一篇，再看本篇的规范）。

---

## 1. 这个项目是什么

- **b-shell** 是基于 [Electerm](https://github.com/electerm/electerm) **5.11.8** 源码的 Windows / macOS 终端管理工具，品牌、协议、数据目录、可执行文件名都已改为 b-shell。
- 仓库：`git@gitee.com:Guoqing-Li/b-shell.git`（分支 `main`，主仓），GitHub 镜像 `git@github.com:Brath1024/b-shell.git`，本地路径 `D:\DeskStop\BrathInfo\brath-shell\b-shell`。**两边保持同一提交进度**，每次推送 Gitee 后同步推 GitHub。
- 上游源码快照在 `D:\DeskStop\BrathInfo\brath-shell\electerm-master`，只用于对照，**不要在那边改代码**。
- 已经在 Electerm 之上新增的核心能力：
  - **Xshell 一键导入**（会话 + 分组 + 密码 + 私钥，支持 `.xts` 备份；支持拖拽与首屏引导弹窗）；
  - **AI 供应商预设**：DeepSeek 官方（`https://api.deepseek.com`，`deepseek-flash` / `deepseek-v4-pro`，请求体默认 `thinking: { type: 'disabled' }`）与 OpenCodeGo（`https://opencode.ai/inference/go/openai/v1`，需真实 UA + `x-opencode-session`）；
  - **终端矩阵水印** `Brath Shell`（canvas，常驻背景，不拦截鼠标）；
  - 品牌图标是自绘的「荔枝红底 + 终端窗口 + 绿色提示符」，由 `_tools/gen-terminal-icon.py` 生成 PNG/ICO/ICNS 与手写 `bshell.svg`（改图标只改这个脚本，不要再拿荔枝原图）。

技术栈：Electron + React + Vite + Ant Design（渲染进程）、Node.js（主进程）、NeDB / SQLite（本地库）、`@electerm/ssh2`（SSH）、node-pty（终端）。

---

## 2. 命名约定（最容易踩坑的地方）

改名不是简单全局替换，**品牌用 `b-shell`，JS 标识符用 `bshell`**：

| 场景 | 用法 | 例子 |
| --- | --- | --- |
| 产品名、窗口标题、安装包、CLI 命令 | `b-shell` | `b-shell.exe`、`npm i -g b-shell`、`pnpm b-shell` |
| 协议、URL scheme | `b-shell` | `b-shell://`、`b-shell-widget` |
| 用户数据目录、环境变量 | `b-shell` / `BSHELL_` | `%APPDATA%\b-shell`、`BSHELL_CONFIG` |
| appId / identityName | `b-shell` | `com.brath.bshell`、`Brath.b-shell` |
| **JS 全局对象、包内字段、源文件名** | `bshell` | `window.bshell`、`pkg.bshell`、`src/client/entry/bshell.jsx`、产物 `js/bshell-5.11.8.js` |
| manifest 键 | `bshell` | plugin `manifest.bshell` |

**有意保留 `electerm` 字样的地方**（不要“修正”）：`@electerm/*` npm 依赖、`@electerm/electerm-icons`、`@electerm/electerm-sync`、AI 默认端点 `electerm.org`、指向上游的 wiki / issues 链接、`package-lock.json` 里的包名。判断标准：**它是否指向上游真实存在的资源**——指向上游就保留，指向我们自己就该是 b-shell/bshell。

改名遗留检查（应当只输出上面那些保留项）：

```bash
git grep -n -i electerm -- ':!package-lock.json' ':!node_modules'
```

---

## 3. 目录地图

```text
src/app/            Electron 主进程
  lib/              业务模块（ipc、db、menu、ssh-config、xshell-import、zip-read …）
  server/           session / sftp / 终端服务（session-ssh.js 是 SSH 连接的主入口）
  widgets/          内置 widget（含 widget-ssh-server.js：本地 SSH 服务，可用于联调）
src/client/         渲染进程（React）
  components/       UI（xshell-import/ 是导入向导）
  store/            mobx store（bookmark.js 处理书签读写与导入落库）
  common/           schema、常量、i18n 工具
  views/images/     品牌图（bshell*.png/svg）
src/build/          构建脚本（vite-build、copy、pug、prepare、electron-builder.json）
src/build/resources/ 图标资源（icons-win.ico、icons.icns、build-res/…）
src/test/unit-ci/   node --test 单测（xshell-import.spec.js 在这里）
docs/               用户文档（xshell-import.md）与演示材料（ppt/b-shell-guide.pptx|pdf）
work/               构建中间产物（work/app），不要提交
dist/               electron-builder 输出，不要提交
```

---

## 4. 常用命令（Windows 上请照抄）

```powershell
# npm 必须走真实路径：npm.ps1 会被 PowerShell 执行策略拦截
$npm = 'node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js'

node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js install   # 首次
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js run b      # clean + compile + prepare，最常用
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js run compile
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js start      # 开发模式
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js run dist:win   # 出安装包 → dist/
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js run lint
node --test src/test/unit-ci/xshell-import.spec.js
```

- 打包前的 `npm run lint`（standard）必须干净，`.git/hooks/pre-push` 会强制跑它。
- 只改 JSX/JS 想快速验证语法，可用 `_tools/check-jsx.js`（esbuild 单文件校验，见第 9 节）。
- `npm install` 后 `package-lock.json` 常有噪声变更，提交前 `git checkout -- package-lock.json`。

---

## 5. Xshell 一键导入：数据流与关键文件

```text
渲染层 UI            src/client/components/xshell-import/index.jsx
   ↓ mobx store      src/client/store/bookmark.js  loadXshellSessions / importXshellSessions
   ↓ IPC 白名单      src/app/lib/ipc.js            asyncGlobals 里注册 loadXshellSessions
   ↓ 主进程实现      src/app/lib/xshell-import.js  loadXshellSessions(opts)
   ↓ ZIP 支持        src/app/lib/zip-read.js       .xts / .zip 读取与解压
```

**`loadXshellSessions({ root })` 的行为**

- `root` 可以是：Xshell 数据目录、`…\8`、`…\Xshell`、`…\Xshell\Sessions`、`.xts`/`.zip` 备份文件，或不传（自动扫描 5–9 各版本目录与 OneDrive / `%APPDATA%`）。
- `findSessionsRoot()` 会向下探 3 层、按 `.xsh` 数量选最像 Sessions 的目录，保证同一个备份从任何层级进入都得到**同一个**结果，不会多出一个 `Xshell` 组。
- 返回：
  ```js
  { root, roots, source: { type: 'dir'|'archive', file }, error, identity: { username, sid, canDecrypt },
    stats: { sessions, imported, ssh, telnet, other, withPassword, lockedPassword, withKey, unsupported },
    groups: [{ id, title, parentId, path }],
    bookmarks: [ /* 已按 schema 组装的载荷，见下 */ ],
    unsupported: [{ title, protocol }],
    keys: [{ name, type, comment, publicKey }], keyStats: { total, imported, encrypted, unsupported },
    meta: { masterPassword, archiveVersion, lockedPasswords } }
  ```
- 书签里的内部元数据字段（**不写库**，导入后由 store 剥离）：`passwordStatus`、`xshellPath`、`folderPath`、`xshellGroupId`、`xshellUserKey`、`xshellColorScheme`、`xshellFont`。见 `XSHELL_META_FIELDS`。
- id 由会话相对路径哈希生成（`xshell-b-<hash>`），因此**重复导入天然去重**；分组 id 是 `xshell-g-<hash>`，根组固定 `xshell-g-root`。

**必须遵守的格式事实**（都已踩过坑）

1. `.xsh` 是 **UTF-16LE + BOM**（部分环境是 UTF-8 BOM / GBK），解码顺序：BOM → UTF-8 严格 → GBK 回落。
2. `.xts` 是 **普通 ZIP**，条目名 **没有 UTF-8 标志位**，中文名是 **GBK**，读不出来要回落 GBK。
3. Xshell 密码 = `Base64( RC4(SHA256(明文) 附在尾部) )`，RC4 key = `SHA256(SID字符串)`；SID 字符串候选 `反转(SID)+用户名`（Xshell 7/8）与 `用户名+SID`（≤6）。**必须用尾部 32 字节 SHA-256 校验**，通过才算解密成功，否则标 `locked`。
4. 用户密钥 `.pri` 是 NSSSH 容器：`---- BEGIN NSSSH PRIVATE KEY ----`（4 个短横线）、`Comment:`、`Key: n, <type>`，base64 = SSH 公钥 blob + `nsssh-key-v6\0` 私有载荷。私有载荷 = `checkint`×2 + `string(私钥 64 字节 = seed||pub)` + `string(注释)` + 填充；**kdf 字段必须从载荷区（`rest`）读取，不是整个 buffer**（这是曾经导致“密钥不可用”的 bug）。
5. 转 OpenSSH 时必须写标准结构（`openssh-key-v1\0` + cipher/kdf/options + 1 个 pubBlob + 私钥段 + `1,2,3…` 填充到 8 字节倍数），`@electerm/ssh2` 会校验尾部填充序列，`ssh-rsa/ssh-dss` 的 NSSSH 载荷结构不同，直接标 `unsupported` 别硬解。

**渲染层约束**：向导必须走 `window.pre.runGlobalAsync`（IPC 白名单在 `src/app/lib/ipc.js` 的 `asyncGlobals`），新增主进程能力要同步在那里注册，否则打包后静默失败。文案用组件内 `DICT` + **`window.store.config.language`** 判断中英文（值形如 `zh_cn`）；**不要用 `window.getLang()` 判断语言**——它返回的是语言字典对象，不是语言码，早期这里导致中文环境永远显示英文向导。仓库里已有 i18n 目录但本功能刻意做成自带双语，避免动多语言文件。

---

## 6. 书签数据模型要点

- schema 在 `src/client/common/bookmark-schemas.js`（zod）。新增字段前先确认 schema 允许，否则会被过滤掉。
- 分组：`bookmarkGroups` 用 `bookmarkIds` / `bookmarkGroupIds` 双向引用；`level` 1 顶层、2 子级。导入后必须调用 `store.fixBookmarkGroups()` 修正引用。
- 私钥可以直接存在书签的 `privateKey` 字段（PEM 文本），也可以存 `privateKeyPath`；密码在 `password`。
- 导入时若 `authType === 'privateKey'` 但拿不到私钥，要回退成 `'password'`，否则连接会直接失败。

---

## 7. 测试与验证

```powershell
node --test src/test/unit-ci/xshell-import.spec.js   # 11 例：解码 / INI / 密码 / 密钥转换 / .xts / zip 安全
node --test src/test/unit-ci/*.spec.js               # 全量，正常 3 分钟内
```

- 全量 `unit-ci` 里有一批 **上游自带的** Windows 失败/挂起（`x11` 监听权限、`system-ca-args` 含空格路径、`install-command` 路径分隔符、需要联网的 `session-ssh*` / `zmodem` …）。判断标准：**在 `electerm-master` 干净副本上同样失败**，就不是我们的回归，别去改。
- 真实链路验证（推荐每次动导入逻辑后跑）：`node _tools/e2e-xts.js <备份.xts>`。它会启动一个只接受备份内凭据的本地 SSH 服务，再用导入出的书签连接，验证密码与私钥**真的能登录**。
- 改 UI 后至少 `npm run b` 通过，并检查 `work/app/assets/images` 里出现 `bshell*.png`。

---

## 7.3 磁盘满：SFTP 没有这个状态码，要自己问（5.11.8-bshell.4 起）

- **症状**：界面只写「服务器拒绝写入文件 … 常见原因：磁盘空间不足、配额超限，或该目录是只读挂载」，用户只能自己猜。真实原因常常是第一条，而且是 100%——`statvfs` 实测 `free = 0`。
- **为什么协议帮不上忙**：SFTP 的 `SSH_FX_FAILURE`（code 4）是 OpenSSH 对所有写入失败的统一回答，磁盘满、配额、只读挂载共用这一个码。想区分只能自己查。
- **`src/app/server/transfer.js` 的 `probeServerSpace(dirPath, report)`**：调 `sftp.ext_openssh_statvfs`，`freeBytes = f_bavail * f_frsize`、`totalBytes = f_blocks * f_frsize`；**从 `dirPath` 向上最多 8 层祖先**，落到第一个 statvfs 成功的目录——远端目录常常还没创建，直接在它上面查会失败。回调参数名必须是 `report`，叫 `cb` 会撞 `standard` 的 `n/no-callback-literal`。
- **两处接入**：`tryStat` 拿到源大小后先比一次（不装得下就 `phase='preflight'` 直接拒，不白跑一趟）；`ssh2ScpFolderTransfer` 在打包前用 `scan.size` 比。
- **`worthProbing` 要放宽**：目录上传走服务器端 `mkdir -p && tar -xf -`，它的 stderr（`No space left on device`）**没有 status code**，光看 `code === 4` 会漏。现在的条件是 `failedWrite || (isUpload && err.code === 4) || /no space left|disk full|quota/i.test(message)`，且 `err.freeBytes` 已有值时不重复探测。
- **前端 `src/client/common/transfer-error.js`**：`NEARLY_FULL_BYTES = 1 MB`、`free / total < 0.005` 才算「满」，否则退回原来那句并列原因——**空间充足时绝不能误报磁盘满**。新 key：`diskFull`/`diskFullHint`/`diskFullNoPath`/`diskFullNoPathHint`/`phasePreflight`，中英双语。
- **验证**：文本层 `_tools/check-diskfull.mjs`（四条用例 × 两种语言，含「空间充足不许报满」）；真机 `work/app/probe-upload.js` 与 `work/app/probe-folder.js`（真实 `Transfer` 类，打印 `error.freeBytes`）。
- **排查现场的工具**：`_tools/diag-sftp.js`（`realpath`/`stat`/`readdir`/`id`/`df -h .`/一次真实 `open+write`）与 `_tools/diag-statvfs.js`。用户凭据在 `%APPDATA%\b-shell\users\default_user\bshell.db`，用 electron 主进程 + `safeStorage.decryptString` 解。
- **已知边界**：`statvfs@openssh.com` 是 OpenSSH 扩展，少数网关不支持（此时 `freeBytes` 为空，退回通用文案）；配额超限时报的是整个文件系统的剩余空间，不反映用户配额。

## 8. 发布到 Gitee

当前已发布版本：`v5.11.8-bshell.7`（单文件 90.2 MB：`b-shell-5.11.8-bshell.7-win-x64-portable.7z`，SHA256 `C6C583F3EBF31292DAB2348D6A761E9031E9CD2A04D84C702F09F54A90AA58CC`，见 [docs/release-b7.md](docs/release-b7.md)）。上一版 `v5.11.8-bshell.6`（84.0 MB）仍保留；**.7 之前所有的 SFTP 覆盖同名文件都会失败**，别让用户继续用旧包。
> .7 体积涨到 90.2 MB 是因为本机 64 位 7-Zip（`%TEMP%\7z24`）已丢失，改用了 32 位 7-Zip + `-md=64m`（90.2 MB vs 87.8 MB）。重装 64 位包可回到 ~88 MB。
完整复现步骤、耗时与踩坑记录见 [docs/handover.md](docs/handover.md) 第 3 节。

```powershell
# 1. 改版本号（package.json + package-lock.json），同步 README 下载表
node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js run dist:win
# 产物在 dist/：b-shell-<version>-win-x64-installer.exe / .tar.gz / .blockmap（appx 已移除）
# 2. 打 tag 并一次推送 main + tag（pre-push 只跑一次 lint）
git tag -a v<version> -m "b-shell <version>"
git push origin main v<version>
# 3. Gitee API v5 创建发行版 + 上传资产，见下
```

- Gitee 的「发行版」需要在网页或 API 里创建并上传 `dist/` 里的安装包；仅推 tag 不会自动生成发行版。
- API 创建：`POST https://gitee.com/api/v5/repos/Guoqing-Li/b-shell/releases`，表单 `access_token` / `tag_name` / `target_commitish=main` / `name` / `body`。
- API 上传：`POST .../releases/{id}/attach_files`，multipart 字段名 `file`，**`access_token` 必须放 query string**（放表单里会 401 `登录失效`）。
- Token 在 Git Credential Manager 里（`git credential fill` 可取出 32 位 token），**不要打印、不要提交**。
- `src/build/electron-builder.json` 里每个平台的 `publish` 都请用 `--publish never`（或已移除 provider），**不要**让 electron-builder 往 GitHub 推。
- 版本号在 `package.json`，上游是 5.11.8；发版用 `5.11.8-bshell.<N>` 并在 `README.md` 的下载表里同步。
- 在 PowerShell 里跑 `dist:win` 时 stderr 的 DeprecationWarning 会让任务以 exit code 1 收尾，但产物完整；判断成功以 `dist/` 产物与 `b-shell.exe` 文件版本为准。
- 出包前清空 `dist/`，否则旧版本产物会混在一起，上传时容易传错文件。
- **Gitee 发行版单个资产上限 100 MB**：installer 119 MB / tar.gz 151 MB 会被 400 拒绝。按需压成 `.7z` 或 `-v95m` 分卷后上传；改发行版说明用 `PATCH /releases/{id}`，`tag_name` 必填。

### 8.1 出「单文件 ≤100 MB」的精简包（5.11.8-bshell.3 起采用）

```powershell
# 0. 只出 win-unpacked，不跑 nsis/tar.gz；注意配置要先复制到仓库根
Copy-Item src\build\electron-builder.json .\electron-builder.json -Force   # pb 做的事
$env:NODE_OPTIONS='--use-system-ca'
node node_modules/electron-builder/cli.js --win --x64 --dir

# 1. 删运行时里用不到的东西（省约 40 MB 原始体积）
cd dist\win-unpacked
Remove-Item dxcompiler.dll,dxil.dll,vk_swiftshader.dll,vk_swiftshader_icd.json,vulkan-1.dll -Force
#   → 已不再需要手删 app.asar 内的 arm64/sourcemap/RDP wasm：
#     electron-builder.json 的 files 里已排除（见下）

# 2. 用 64 位 7-Zip 压，命名同一个顶层目录，用户解压后就是一个文件夹
& "$env:TEMP\7z24\7z.exe" a -t7z -mx=9 -md=256m -mfb=273 -mmt=on <产物>.7z b-shell-<version>-win-x64
```

- `src/build/electron-builder.json` 的 `files` 已排除：`**/*.map`、`node-pty/prebuilds/win32-arm64/**`、`@serialport/bindings-cpp/prebuilds/darwin-*/**`、`assets/assets/rdp_client_bg-*.wasm`（4.9 MB，只有 RDP 会话才用）。**改 `files` 后必须重新 `--dir`**，否则 asar 不变。
- **本机 `D:\software\7-Zip\7z.exe` 是 32 位的 9.20**，`-md=256m` 会报 `Can't allocate required memory!`；用官方 64 位包静默装到 `%TEMP%\7z24`：`& "$env:TEMP\7z2409-x64.exe" /S "/D=$env:TEMP\7z24"`。
- 压缩参数实测（311 MB 输入）：`-md=64m` 91.6 MB → `-md=256m` **87.8 MB** → `-md=512m` 87.85 MB（无收益）；`-mlc=0 -mlp=0 -mpb=0` 反而 88.6 MB；BCJ2 比默认 BCJ 差。
- **体积下限**（实测单文件压缩后）：`b-shell.exe` 60.8 MB + `resources.pak` 11.75 MB（几乎不可压缩，raw 11.86）+ `icudtl.dat` 3.21 + `app.asar` 3.07 + 各种 pak/DLL ≈ **84 MB**。所以 Electron 44 的单文件包做不到 80 MB，别围着这个数字反复试。
- 精简后必须冒烟：`python _tools\ppt\verify_b3_slim.py`（支持 `BSHELL_EXE` / `BSHELL_UD`），确认能起窗、26 条书签全部有标题；RDP 背景图与软件渲染回退在这版是**有意缺失**的，报障时先排除这两点。

---

## 9. 辅助脚本（仓库外的 `_tools/`，不提交）

`D:\DeskStop\BrathInfo\brath-shell\_tools\` 下有这些一次性工具，改导入功能时很有用：

| 脚本 | 作用 |
| --- | --- |
| `e2e-xts.js` | 端到端：真实备份 → 导入 → 本地 SSH 服务验证密码/私钥 |
| `test-xshell-import.js` | 打印导入统计与前几条书签，快速看有没有解析崩 |
| `parse-pri.js` | 逐字段 dump NSSSH 密钥，排查密钥格式 |
| `check-jsx.js` | esbuild 单文件语法校验（`node check-jsx.js <相对路径…>`） |
| `run-unit-each.mjs` | 逐个 spec 跑单测，用来区分“挂起”是哪个文件 |
| `gen-icons.py` / `wire-icons.mjs` | 品牌图生成与接线（重做图标时才需要） |

---

## 10. 提交约定与常见坑

- 提交身份：`git -c user.name=Brath -c user.email=brath@126.com commit …`。
- HTTPS 远端在这台机器上是坏的，**全部用 SSH**（`git@gitee.com:Guoqing-Li/b-shell.git`）。
- `.git/hooks/pre-push` 由 `postinstall` 安装，会跑 `npm run lint`；hook 里用 `git rev-parse --show-toplevel` 定位仓库根（早期版本上跳三级会跑到父目录，直接卡死推送）。
- `standard` 无分号、2 空格缩进；JSX 用单引号；不要引入新依赖除非必要（导入功能刻意做到零新依赖：ZIP 用 zlib，密钥转换用 Node crypto）。
- Windows 上写文件注意 BOM 与编码：用 `[IO.File]::WriteAllText(path, text, UTF8Encoding($false))`，别写出 BOM。
- `git status` 里出现 `work/`、`dist/` 属正常（已 ignore）。

---

## 10.1 SFTP 传输失败的正确姿势（5.11.8-bshell.4 起，.5 补目录上传）

- 上传先写 `<目标>.bshell-part`，成功才 `rename`，失败 `unlink`。**不要改回直接 `dst.open(dstPath,"w")`**：那样失败会留 0 字节空壳，还会在开始瞬间截断服务器上已有的同名文件。
- **覆盖已有文件必须走 `posix-rename@openssh.com`（5.11.8-bshell.7 起）**。OpenSSH 自带的 `sftp-server` 对 `SSH_FXP_RENAME` 做了 `RENAME_NOREPLACE` 语义：目标名已存在就回 `SSH_FX_FAILURE`（code 4），用户看到的是「服务器拒绝写入…常见原因：磁盘空间不足」，而权限和空间一切正常。判据是**只有重复上传同一个文件名才复现**，首发上传全部成功。`renamePartial` 现在优先 `dst.ext_openssh_rename`（`posix-rename`，会替换）；服务器没这个扩展时先试普通 `rename`（新文件本来就成功），失败才 `unlink` 旧名再 rename。验证：`work/app/probe-rename-upload.js`（真 `Transfer` 类，先写 12 字节旧文件再覆盖 200 KB，两种路径各跑一次，断言内容一致且没有 `.bshell-part` 残留），跑法 `electron work/app/probe-rename-upload.js`，`FALLBACK=1` 走无扩展分支。
- 错误必须带 `code`/`remotePath`/`direction`/`phase` 四件套（`src/app/server/transfer.js` 的 `onError`），前端 `src/client/common/transfer-error.js` 负责翻译成人话。只发 `message` 会让用户看到 `Failure` 这种状态码名字。
- 并发写窗口 16（原 64）。64 × 32 KB 的密度会让不少服务器/网关回 `SSH_FX_FAILURE`，且**小文件因为窗口自动收窄而看不出来**，只在 2 MB 以上暴露。
- 复现/验证：`_tools/sftp-srv.js`（`REJECT_WRITE=65536` 让服务器从该偏移起对 WRITE 回 FAILURE）+ `work/app/repro-upload.js`。**`repro-upload.js` 必须放在 `work/app` 跑**，因为它 require 的 `runtime-constants.js` 需要同目录 package.json。
- `notification.error` 的 `message` 只放一行标题，`description` 放最多 3 帧栈（`src/client/common/error-handler.jsx`）。
- **目录上传是一条 tar 流，不是逐个文件**：`shouldUseFolderTransfer` 命中后走 `FolderTransfer`，本地 `tar.c` 打包、远端 `tar -xf` 解包。`node-tar` 只要有一个条目读失败就整条流报错，所以 Windows 上被独占的 `ntuser.dat.LOG2` 会让整个目录上传失败。上传前必须先 `scanFolder(localPath)`（`src/app/server/transfer-scan.js`），把打不开的路径交给 `tar.c` 的 `filter`，并把这批路径随 `onEnd` 带给界面。**不要试图 catch 那个错就完**——用户真正想要的是其余文件照常传上去。
- **系统文件直接在扫描阶段排除**：`ntuser.dat*`、`usrclass.dat*`、`pagefile.sys`、`hiberfil.sys`、`swapfile.sys`、`System Volume Information`、`$Recycle.Bin` 等既不值得传也不该传。
- **Windows 的独占锁只有在 `open` 时才报 EBUSY**，`stat` 会正常返回大小。判断可读性必须真的 `openSync` 一次，别用 `access` 或 `stat` 推断。
- **Node errno 也要翻译**（`EBUSY`/`EACCES`/`ENOSPC`/`EROFS`/`ELOOP`…）。`transfer-error.js` 的 `ERRNO` 表负责这件事，并且优先取 `message` 里那个本地路径——本地读失败的场景里，远端路径对用户没有意义。
- **进度条要按源大小截断**：tar 归档字节数含头部与填充，恒大于源文件解包大小，不 `Math.min` 会出现「7.2 MB / 7.0 MB」。
- 目录上传的复现比单文件麻烦：`_tools/sftp-srv.js` 必须实现 `exec`（`mkdir -p && tar -xf -`），命令在 `session.emit('exec', accept, reject, { command })` 的**第三个参数**里，不在 `stream._command`；`uname -s` 这类探针要立即回包，否则 `getRemotePlatform()` 等不到 stdin EOF 会挂死。验证脚本 `work/app/repro-folder-upload.js`（`REMOTE_DIR` 传相对路径，绝对路径会被 `confine()` 二次拼接）。

## 10.2 磁盘满：见 §7.3（同一条经验，两个仓库共用）

## 11. 已知限制 / 后续可做

1. `.xts` 解压目录在 `%TEMP%\b-shell-xshell-<hash>`，目前**不自动清理**（可加启动时清理）。
2. 不支持 Xshell 的端口转发、登录脚本、快捷命令集（`QuickCommandSet`）、配色/字体；导入时在 `description` 里说明。
3. Xshell 5 及更早的密码算法、设置了口令的 `.pri`、`ssh-rsa` NSSSH 载荷都只能导入元信息，需用户补一次凭据。
4. 自动更新已刻意关闭（`disableUpgradeCheck: true`），要恢复需同时补 `baseUpdateCheckUrls` 的发布源。
5. 目前只验证 Windows 出包；macOS 的 `icons.icns` 已生成，但未在真机跑 `dist:mac`。
