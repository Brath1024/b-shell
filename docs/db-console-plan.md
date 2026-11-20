# b-shell 数据库控制台 —— 开发方案 v2.1（专家评审后修订）

> 起草 2026-11-20 ｜ v1 → v2 经三位专家评审（架构/并发、驱动/方言、前端/交付）｜ v2 → v2.1 补入 `tedious` 体积裁决与开发前置清单｜ 状态：**未开工，待评审**
> v2 取代 v1，改动集中在：帧协议、引擎接口、进程与内存预算、安全模型、体积/依赖、信息架构、排期。
> v2.1 增量：§7.2 依赖闭环、§7.3 `tedious` A′ 裁决（实测体积）、§9.5 `readOnly` 默认只读落地、§16 清空、§17 开发前置 gate。
> 所有「实测」数字来自 2026-11-20 本机测量（Node 24.9.0 / 仓库现态 / npm registry tarball 逐文件复算），非估算。

---

## 0. 已锁定决策（用户 2026-11-20 确认）

| # | 决策 |
|---|---|
| 1 | 允许新增驱动依赖：`ioredis` / `mysql2` / `pg` / `tedious` / `oracledb`（全纯 JS） |
| 2 | **六引擎 + SQLite 同一版本一次发**，不拆批 |
| 3 | SQL 编辑器上 **CodeMirror** |
| 4 | Oracle 尽量做全（Thin 为主，Thick 做引导） |
| 5 | 带 SQLite |
| 6 | 不做达梦 / 人大金仓 |
| 7 | **追加依赖已批准**：`pg-cursor`、CodeMirror 组件集、`@tanstack/react-virtual`（见 §7.2） |
| 8 | **新建数据库书签默认 `readOnly = true`**（只读）；写操作需用户显式打开 |

> 决策 7 使依赖清单最终定格为 **5 个驱动 + 2 个流式/虚拟化小包 + 1 组编辑器包**，全部 MIT / Apache-2.0。
> 决策 8 的落地细节见 §9.5。

---

## 1. 专家评审后的结论变化

| 主题 | v1 说法 | v2 结论 | 依据 |
|---|---|---|---|
| 工期 | 39–58 人日 | **64–82 人日** | 漏算：pg 流式缺口、7 套类型映射、7 套真库环境、安全轨道、可编辑网格自研 |
| 并发 | 一条 ws 一次一个请求 | **必须支持 qid 并发 + 信用窗口** | 现有 `ws.once(cb,id)` 单次匹配，两个查询会互相吃 ack（`session-server.js:656-667`） |
| pg 大结果集 | 流式分页 | **`pg` 不能流式，必须加 `pg-cursor`** | `client.query()` 物化全部结果，无 cursor API |
| 内存 | 每批 1–4MiB 无问题 | **爆点在驱动缓冲与渲染端全量数组，不在批大小** | 10 万×50 列推演：JS 值图 ≈245MB，见 §4.3 |
| 进程 | 一 tab 一子进程 | **保留，但要减重 + 懒连接** | 实测空会话子进程基线 **65.7MB**（顶层 require sftp 带进 ssh2 全链） |
| 类型注册 | 6 触点 | **17 个必需触点**，且 schema 有**两套** | v1 漏 `bookmark-form/bookmark-schema.js`、`session-control.jsx`、`parse-quick-connect` 双副本、`applyProfile`/`updateHistory` |
| 结果网格 | antd `Table virtual` | **只能显示，要可编辑必须自研行×列双虚拟** | antd 虚拟化是行级；1000 行×50 列 ≈5 万 cell/帧 ≈100ms 必掉帧；且无列宽拖拽公开 API |
| tedious | +3MB | **解包 47.38 MiB / 71 包**，硬依赖 `@azure/identity`；**剪枝后进包仅 4.96 MiB** | 不剪枝就冲爆体积预算（§7.3 裁决 A′） |
| 安全 | 前端二次确认 | **服务端拒写 + 一次性 nonce + Origin 校验** | `/db/:pid` 若沿用 `session-server.js:48-53` 的 `verify()` 则**无 requireAuth** |

---

## 2. 总体架构（骨架不变，协议重做）

```
渲染进程                       主进程                                    会话子进程（每连接 1 个）
┌──────────────┐  dbCreateTerm ┌──────────────────────┐   fork        ┌─────────────────────────┐
│ DbConsole    │ ────────────► │ session-process.js   │ ────────────► │ session-db-server.js    │
│ ├ ObjectTree │ ◄────{pid,port}                      │  env:{wsPort, │   └ session-db.js       │
│ ├ QueryTabs  │               │ activeTerminals      │   type}       │       └ driver-*.js     │
│ └ ResultTabs │ ◄══ ws://host:port/db/:pid ═══════════════════════════►│           └ ioredis/pg… │
└──────────────┘   帧协议 v2（qid/seq/credit/ack）    └──────────────────┴─────────────────────────┘
```

**保留 v1 的判断**：原生 React 面板、驱动放会话子进程、6+1 个对外类型 + 1 张内部注册表、ES 走裸 HTTP、不 vendor 任何 GPL/SSPL。专家一致认可，不改。

**改掉的**：① 帧协议；② 引擎接口；③ 加一条安全轨道；④ 加一个「结果网格」的独立工作量。

---

## 3. 帧协议（v2，替换 v1 的裸 JSON-RPC）

现有 `session-server.js:642-711` 的 IPC 与 ws 都是「一个 action 一个 promise、按 id 单次回写」，**同一条 ws 上并发两个查询必然串流**。新协议：

```ts
// 所有帧
{ v:1, t:'req'|'res'|'evt'|'ack'|'ping', sid, qid?, seq?, ok?, data?, err? }

// req:   { t:'req', qid, method:'connect'|'introspect'|'execute'|'cancel'|'fetchCell'|'ping' }
// res:   { t:'res', qid, ok:true, data } | { t:'res', qid, ok:false, err:{code,msg,retryable} }
// evt:   { t:'evt', qid, seq, evt:'rows'|'fields'|'end', ... }     // seq 每 qid 单调递增
// ack:   { t:'ack', qid, seq, credit }                              // credit = 还可接收的批数
```

规则（每条都对应一个真实故障）：
1. **qid 由客户端生成**，`seq` 每流单调；`evt:'end'` 携带 `{reason:'done'|'cancelled'|'error'|'truncated', lastSeq}`，客户端丢弃 `seq > lastSeq` 的在途帧。
2. **信用窗口**：服务端按 qid 独立维护 `credit`（初始 2–3），发一批扣 1，收到 ack 归还。**不做严格 stop-and-wait**（RTT 会砍吞吐 3 倍）。
3. **并发度**：同一 ws 内同时只允许 1 个「写类」qid（`execute` 非只读语句），读查询与 `introspect` 可并发。理由是同一连接上的事务语义——用户会以为两个 tab 是一个事务。
4. **心跳**：15s `ping`；30s 无 ack 判半开连接 → 杀查询、标 `CONN_LOST`。
5. **错误码封闭枚举**：`AUTH / CONN_LOST / TIMEOUT / CANCELLED / TOO_LARGE / DRIVER / UNSUPPORTED / DENIED`，禁止把驱动原文直接抛给 UI（但 `err.detail` 保留原文供「复制详情」）。
6. 取消：`{method:'cancel', qid}` → 驱动取消 + `evt:'end'{reason:'cancelled',lastSeq}`，见 §5.2。

---

## 4. 引擎抽象（v2，替换 v1 的 `listDatabases/listTables`）

v1 的接口预设了统一层级，七个引擎一周内全都会绕过它。改为**路径寻址 + 单一 execute**：

```ts
type EngineId = 'redis'|'mysql'|'postgres'|'sqlserver'|'oracle'|'sqlite'|'elasticsearch'
type NodePath = string[]           // 引擎自解释，长度 0..4
type NodeKind = 'catalog'|'schema'|'table'|'view'|'matview'|'column'|'index'
              | 'sequence'|'routine'|'keyNode'|'esIndex'|'esField'

type DbValue =
  | null | boolean | number | string
  | { __t:'int'|'dec', text:string }                  // 任意精度，禁转 number
  | { __t:'ts', text:string, tz:string|null }          // tz=null 即墙钟时间
  | { __t:'json', text:string }                        // 原文，禁 JSON.parse
  | { __t:'bin'|'trunc', size:number, cellRef:string } // 占位，双击 fetchCell 回取
  | { __t:'array', dims:number[], items:DbValue[] }
  | { __t:'err'|'unknown', text:string, dbType:string }

interface EngineCaps {
  namespaceModel:'none'|'schema'|'catalog.schema'|'file.schema'|'index'
  ident:{ quote:'"'|'`'|'['; escape:'""'|'``'|']]'; caseFold:'lower'|'upper'|'preserve'; maxLen:number }
  paging:'limit-offset'|'offset-fetch'|'rownum'|'search-after'|'scan-cursor'|'none'
  cancel:'cancel-request'|'kill-query'|'req-cancel'|'break'|'socket'|'worker-terminate'|'none'
  streaming:'cursor'|'driver-stream'|'resultset-batches'|'stmt-iterate'|'push-buffer'
  supports:{ txn:boolean; savepoint:boolean; multiStatement:boolean; ddlInTxn:boolean;
             generated:boolean; rowIdEdit:boolean }
}

interface Engine {
  readonly id: EngineId
  readonly caps: EngineCaps
  connect(cfg: ConnCfg, signal: AbortSignal): Promise<ServerInfo>
  getSessionState(): SessionState                    // catalog/schema/search_path/nls/timeZone
  setSessionState(p: Partial<SessionState>): Promise<SessionState>   // USE / search_path
  listChildren(p: NodePath, q?: { kinds?:NodeKind[]; pattern?:string; limit?:number; cursor?:string })
    : Promise<{ items:NodeInfo[]; next?:string }>
  describe(p: NodePath): Promise<ObjectDetail>       // 列/索引/主键/注释/可编辑性
  preview(p: NodePath, n: number): Promise<ResultSetBatch>
  execute(req: ExecRequest): QueryHandle             // 唯一执行入口
  fetchCell(cellRef: string): Promise<DbValue>
  cancel(h: QueryHandle): Promise<CancelOutcome>
  ping(): Promise<void>
  close(): Promise<void>
}

interface QueryHandle {
  queryId: string
  batches: AsyncIterable<ResultSetBatch>   // 纯 pull，消费方 ack 施加背压
  done: Promise<ExecSummary>
  cancel(reason: string): Promise<CancelOutcome>    // 'none'|'requested'|'honored'|'failed'
}
```

**四条硬规则**：
1. **不区分 `ddl` / `dml`**：`WITH..INSERT..RETURNING`、返回结果集的 `CALL`、真执行的 `EXPLAIN ANALYZE` 全都不是二元可分。统一 `execute`，以驱动回报的 `hasResultSet` 为准。
2. **`AsyncIterable` 是 pull，不配 `onBatch` 回调**（v1 那句是矛盾的）。
3. **方言只能是纯函数**：`dialect/{mysql,pg,mssql,oracle,sqlite}.js` 各导出 5 个无 IO 函数 `quoteIdent / qualify / buildPage / splitStatements / mapValue`。**一旦 `if (engine === 'oracle')` 出现在 UI、协议层或会话层，就是抽象泄漏**，review 直接打回。
4. **禁止在驱动层做静默转换**（见 §4.2）。

### 4.1 七引擎的命名空间模型差异（决定树的形状）

| 引擎 | 层级 | 关键差异 |
|---|---|---|
| MySQL | database = schema | 无 catalog 层；`information_schema` 全局 |
| PostgreSQL | catalog.database → schema → table | `search_path` 决定无前缀名解析，同名表会答错 |
| SQL Server | catalog.database → schema → table | 默认 schema 来自登录名映射，**不必然 dbo** |
| Oracle | schema = user | 无 catalog；大小写敏感；`ALL_*` 只显示有权限的对象 |
| SQLite | file → schema → table | schema 集合动态（`ATTACH`），路径要带 `main.`/`x.` 前缀 |
| Redis | 无 | 键空间靠 `SCAN` 游标 + `:` 前缀树 |
| ES | index → field | 无 schema，靠 `_mapping` / `_field_caps` |

### 4.2 三条正确性红线（不可协商）

1. **精度与时间绝不在驱动层被静默转换**。`BIGINT / DECIMAL / NUMERIC / NUMBER / MONEY` 一律字符串 + 类型信封；**时区无关类型（PG `timestamp`、MySQL `DATETIME`、MSSQL `datetime2`、Oracle `DATE/TIMESTAMP`）永不产出 `Date`**，只产 `{__t:'ts', tz:null}`。`Date` 一旦生成就已失真，事后无法还原。
2. **取消是有句柄、可超时、失败可见的状态机**（`none|requested|honored|failed`）。执行前先登记引擎侧标识（pg pid / mysql threadId / mssql request / oracle conn / workerId）；取消可能早于标识就绪，必须挂起补发。任何引擎 2s 超时后退化为「丢弃并重建连接」；**严禁 UI 显示已取消而服务端仍在跑**。
3. **引擎差异只能活在 `dialect/*.js` 的 5 个纯函数与 `caps` 表里**，配套表驱动单测（不连库）。

### 4.3 大结果集的内存边界（实测推演）

`SELECT * FROM t100k`（10 万行 × 50 列 × 平均 20 字节）：
- 原始字节 100MB；
- 驱动转成 JS 值图：5M 个短字符串 ≈ 40B/个 + 10 万个 50 元数组 ≈ 432B/个 = **≈245MB**；
- 单批 4000 行 → stringify ≈4.8MB 字符串 + 4.8MB Buffer（主进程与渲染进程各一份）；
- 渲染端若全量保留再 +245MB。

**结论：爆点是「驱动缓冲」和「渲染端全量数组」，不是批大小。** 硬上限：
```
maxRows  = 10_000
maxBytes = 64 MiB
cellMaxBytes = 1 MiB        // 超长 TEXT/JSON/CLOB 只回 {__t:'trunc', size, cellRef}
windowBatches = 3           // 渲染端只留 3 个窗口批（≤12MiB），滚出即释放
```
触限即 `close cursor` + `end{truncated:true}`，**不要 drain**（drain 等于把 245MB 全拉一遍）。

---

## 5. 七引擎的坑表（取消 / 类型 / 元数据）

| 引擎 | 取消 | 类型与精度 | 元数据 |
|---|---|---|---|
| **Redis** | 服务端**无取消机制**：`CLIENT KILL` 仅标记 CLOSE_ASAP，命令跑完才释放；Lua 写过数据只能 `SHUTDOWN NOSAVE`。实用做法：长命令独占连接 + `socket.destroy()` | 值一律 string/Buffer，语义由 `TYPE` 决定；`SCAN` 会返回重复 key，`COUNT` 只是提示；大 hash 用 `HSCAN` | 无元数据。`DBSIZE` 精确 O(1)，`INFO keyspace` 是**估算值**；键树靠 `SCAN MATCH p* COUNT 1000`，**禁用 `KEYS`** |
| **MySQL** | `KILL QUERY <threadId>` 必须从**另一条**连接发；杀自己无需权限，杀他人需 `CONNECTION_ADMIN`（5.7 是 `SUPER`）；stream 中被杀则连接状态残缺需 `destroy()` | `DECIMAL` 默认 string ✓；`BIGINT` 要 `supportBigNumbers+bigNumberStrings`；`BIT(n)`→Buffer；`JSON` 默认被解析（丢键序）→ `typeCast` 保原文；`DATETIME(6)` 微秒被截 → `dateStrings:true`；`0000-00-00` 得 Invalid Date | `information_schema`（8.0 走 data dictionary 快一个量级）；`SHOW CREATE TABLE` 是权威 DDL；**最慢是不带 `TABLE_SCHEMA` 谓词扫 `STATISTICS`**；`COLUMN_TYPE` 的 `unsigned/zerofill` 要保留 |
| **PostgreSQL** | **不要用 SQL `pg_cancel_backend`**（云上常无 `pg_signal_backend`，报 42501）。正确做法：手工发 CancelRequest 协议包（`Int32(16)+80877102+pid+secret`，取自 `client.connection.processID/secretKey`，新开裸 TCP 发完即断），无需权限 | `int8/numeric` 默认 string ✓；`jsonb` 默认 parse →`setTypeParser(3802, v=>v)`；**`timestamp(1114)` 被当本地时间塞进 Date（最大失真源）**；`timestamptz` 瞬时对但丢原 offset；`bytea`→Buffer；数组维度下界丢失 | `pg_catalog` 比 `information_schema` 快 3–10 倍（后者每列调 `pg_get_expr`）；要滤 `attnum<0`、`attisdropped` |
| **SQL Server** | `request.cancel()` 后 `done` 回调返回 `RequestError`，判据 `error.code==='ECANCEL'`；连接可复用（服务端会 drain），要防 cancel/done 重复回调 | `decimal/numeric/money` 被解析成 JS number（>15 位丢）且**驱动无 decimal-as-string 开关** → 只能结果列 `CAST(col AS varchar(50))`；`datetimeoffset` 丢 offset；`uniqueidentifier`→string；`xml`→string | `sys.*` 首选；`INFORMATION_SCHEMA.COLUMNS` 不暴露 `is_identity/is_computed`/扩展属性；必须按 `db_id` 过滤，别跨库扫 `sys.objects` |
| **Oracle** | `connection.break()`。**Thin 不支持 OOB 连接断开**（官方原文），过丢 OOB 的防火墙会长时间不返回 → 2s 超时后退化 `close({drop:true})` 重连；break 后事务仍在，需先 `rollback()` 再 `isHealthy()` | `NUMBER` 38 位 → 必须 `fetchInfo:{col:{type:STRING}}`；`DATE` 含时分秒；`TIMESTAMP WITH TIME ZONE` 默认转 Date 丢 offset → 取 string 并设 `NLS_TIMESTAMP_TZ_FORMAT`；CLOB/BLOB 不设 `fetchAs*` 会变 LOB 流 | `ALL_TAB_COLUMNS/ALL_TABLES` 是公开同义词无需额外授权；完整 DDL 只能 `DBMS_METADATA.GET_DDL`，跨 schema 需 `SELECT_CATALOG_ROLE` 否则 `ORA-31603`；大库必须带 `OWNER` 谓词 |
| **SQLite** | **`db.interrupt()` 不存在**：Node 24 的 `DatabaseSync` 原型只有 `open/close/prepare/exec/function/aggregate/createSession/applyChangeset/loadExtension/location/createTagStore`。且 `DatabaseSync` **全同步**，长查询堵死事件循环连 `cancel` 都收不到 → **查询必须放 `worker_threads`，取消 = `worker.terminate()`** | 声明类型只是 affinity，真实类型逐行不同 → 同时给 `declType` 与 `valueType`；`INTEGER>2^53` 默认丢精度，`setReadBigInts(true)` 后要按安全范围回填；`BLOB` 是 `Uint8Array`（`Buffer.isBuffer` 为 false）；无日期类型 | `sqlite_schema` + `PRAGMA table_xinfo`（`table_info` 漏 generated/hidden）；批量用表值函数 `pragma_table_info(?)` 一次 join，比逐表 PRAGMA 快一个量级 |
| **Elasticsearch** | `AbortController` 只断本地 socket，服务端 search 仍跑；真停要 `POST /_tasks/<id>/_cancel`（秒级语义）。实用的是 `terminate_after` / `timeout` | 无类型；`_id/_score/_routing/_seq_no/_primary_term/sort/highlight` 是元字段，**不能与 `_source` 平铺成列**；`date` 可能存 epoch_millis 或 string，**只有读 mapping 才知道**；`text` 不可聚合（要 `.keyword`） | `_cat/indices?format=json&bytes=b`（不加 `bytes=b` 返回 `"1.2gb"` 字符串）、`_mapping`、**`_field_caps?fields=*`（跨索引列类型并集的唯一正解）**；`_cat` 列名随版本增删，必须显式 `h=` |

**每个引擎的三个必踩坑（一行一条）**

- **Redis**：① Cluster 下 `SCAN` 只覆盖一个节点，须 `cluster.nodes()` 逐节点扫，多键命令受 `CROSSSLOT` 限制；② `MONITOR` 独占连接且只能 `QUIT`/`RESET`，会拖慢服务器并泄露全部命令；③ Cluster 只有 db0，`SELECT` 失效，代理模式下不支持 `SCAN`。
- **MySQL**：① 8.0 `caching_sha2_password` 非 TLS 需 `allowPublicKeyRetrieval`，否则 `ER_NOT_SUPPORTED_AUTH_MODE`；② `DELIMITER` 是纯客户端语法；③ `ANSI_QUOTES`/`NO_BACKSLASH_ESCAPES` 改变引号与转义语义。
- **PostgreSQL**：① `search_path` 决定无前缀名解析；② `pg` 无游标，需 `pg-cursor`；③ `idle_in_transaction_session_timeout` 会掐断忘 commit 的会话。
- **SQL Server**：① `GO` 是 SSMS 客户端批分隔符，`CREATE PROCEDURE` 必须是批内首条；② 默认 schema 来自登录名映射；③ 2019 及以前只允许 TLS1.0/1.1，tedious 16+ 强制 TLS1.2 → 老 Windows 上必现 `ESOCKET`。
- **Oracle**：① <12.1 的 Thin 直接 `NJS-116/NJS-120`，只能给「装 Instant Client 或升库」文案；② Thin 只认 `host:port/service`，SID 要写 `(CONNECT_DATA=(SID=...))`；③ 密码含 `@/:` 或 `NLS_LANG` 非 UTF-8 时中文列名乱码，Thin 无 `sqlnet.ora` 可调。
- **SQLite**：① WAL 下仍只有一个 writer，必须 `PRAGMA busy_timeout=5000`，而 `journal_mode=WAL` 会写进用户库文件头；② `node:sqlite` 仍是 experimental（Electron 44 = Node 24.21.0，可用），打包后 stderr 带 `ExperimentalWarning`；③ **必须禁止用户以读写方式打开 b-shell 自己的 `bshell.db`**，会破坏应用数据。
- **ES**：① 6.0+ 强制 `Content-Type: application/json`，缺了 406；② `index.max_result_window` 默认 10000，`from+size` 超了报 `illegal_argument_exception`；③ `scroll` 有 TTL 且吃堆，忘 `DELETE /_search/scroll` 能把集群拖死。

---

## 6. 语句切分规则（客户端概念，不能 `split(';')`）

① 单遍状态机，状态集 `normal | ' | " | \` | [ | -- | # | /* | $tag$ | q'x'`；注释嵌套仅 PG/MSSQL 支持，MySQL/Oracle 不支持。
② 分隔符可切换：`;` / `DELIMITER`（MySQL，不发送服务端） / 整行 `GO`（MSSQL，可带 `GO 5`） / 行首单独 `/`（Oracle）。
③ 跟踪 `BEGIN...END` 深度决定块内 `;` 是否算结束（`END IF/LOOP/WHILE` 不减深度，`IF..THEN` 不加）。
④ 输出 `{text, startLine, endLine}`；空段丢弃但保留行号；CRLF 先归一化；只对选中区域切分。

| # | 输入 | 期望 |
|---|---|---|
| 1 | `SELECT ';'` | 1 段 |
| 2 | `SELECT "a;b"` / `` `a;b` `` / `[a;b]` | 1 段 |
| 3 | `SELECT 1 -- ;`⏎`; SELECT 2` | 2 段 |
| 4 | `SELECT /* ; /* x ; */ ; */ 1;` | PG/MSSQL 1 段，MySQL 2 段 |
| 5 | `DO $$ BEGIN PERFORM 1; END $$; SELECT 1;` | 2 段 |
| 6 | `DELIMITER $$ CREATE PROCEDURE p() BEGIN SELECT 1; END$$ DELIMITER ; SELECT 2;` | 2 段 |
| 7 | `SELECT 'GO'`⏎`GO`⏎`CREATE PROC p AS SELECT 1`⏎`GO` | MSSQL 2 段 |
| 8 | `q'[it's ;]';`⏎`/` | Oracle 2 段 |

---

## 7. 依赖、体积与发版

### 7.1 依赖清单（实测解包体积，非估算）

| 位置 | 包 | 实测 | 备注 |
|---|---|---|---|
| dependencies | `ioredis@6` | 1.42MB / 8 包 | 有 `monitor()`/`scanStream`/Cluster NAT mapping |
| dependencies | `mysql2@3` | 1.39MB / 10 包 | 不用 `mysql`（停更） |
| dependencies | `pg@8` | 0.39MB / 14 包 | — |
| dependencies | **`pg-cursor`** | 极小 | **v1 漏项，pg 流式唯一途径** |
| dependencies | `tedious@20.3.9` | 解包 47.38 MiB / 71 包；**剪枝后进 asar 仅 4.96 MiB** | 见 §7.3（A′ 裁决）；`engines.node>=22` |
| dependencies | `oracledb@26` | 3.90MB（`build/Release/*.node` 四平台 2.47MB） | Thin 不需要 `.node`，剪掉 |
| devDependencies | CodeMirror 组件集（view/state/language/autocomplete/commands/search + lang-sql + lezer） | 源码 ≈1.18MB，min 后 **≈520–620KB** | `@codemirror/lang-sql` 已内置 MySQL/PG/MSSQL/PLSQL/SQLite 方言，不必自建 |
| devDependencies | `@tanstack/react-virtual` | ≈30KB | 自研可编辑网格用（antd 虚拟是行级） |

### 7.2 依赖批准状态（已闭环，2026-11-20）

| 包 | 许可证 | 用途 | 状态 |
|---|---|---|---|
| `ioredis@6` | MIT | Redis | ✅ 批 |
| `mysql2@3` | MIT | MySQL / MariaDB | ✅ 批 |
| `pg@8` | MIT | PostgreSQL | ✅ 批 |
| `pg-cursor` | MIT | **PG 流式唯一途径**（`pg` 自身物化全部结果） | ✅ 批 |
| `tedious@20` | MIT | SQL Server | ✅ 批（体积方案见 §7.3） |
| `oracledb@26` | Apache-2.0 / UPL | Oracle Thin | ✅ 批 |
| `node:sqlite` | Node 内置 | SQLite | ✅ 免安装（Electron 44 = Node 24.21.0 可用） |
| CodeMirror 组件集 | MIT | SQL 编辑器 | ✅ 批 |
| `@tanstack/react-virtual` | MIT | 自研可编辑网格 | ✅ 批 |

**不引入**：`monaco-editor`（+5MB 且拖慢启动）、`better-sqlite3`（原生模块，需 rebuild，`node:sqlite` 已够）、`msnodesqlv8`（原生，Windows-only）、`@elastic/elasticsearch`（会拒 OpenSearch）、任何 GPL/SSPL 代码。

### 7.3 tedious 体积问题 —— **已裁决：A′ 方案（剪 `@azure/*` + 路径 stub，保留 `@js-joda`）**

`tedious@20.0.0` 的 `dependencies` 里 `@azure/core-auth ^1.10.1`、`@azure/identity ^4.13.1`、`@azure/keyvault-keys ^4.10.2`、`@js-joda/core ^6.0.1`、`@types/node >=22` **全部是硬依赖，没有 `optionalDependencies` 可跳过**；`engines.node = ">=22"`（Electron 44 = Node 24.21.0，满足）。

**为什么必须剪**：整棵树 71 包、解包 **49,677,911 B (47.38 MiB)**，进 asar 后 **17.27 MiB**；其中 `@azure/*` 子树占 **12.31 MiB**（打包后），对「用户名密码 + SQL 认证」零贡献。不剪则 asar 35.4 MiB、`portable.7z` ≈87.7 MiB，**只剩 3.7 MiB 余量，再加任何一个驱动就破线**。

**为什么保留 `@js-joda/core`**：它被 `lib/data-types/{date,datetime,datetime2,datetimeoffset}.js:7-8` 引用，而 `data-type.js → tedious.js` 在 `require('tedious')` 时**即刻加载** → 删了不是降级，是**一 require 就崩**。它只占打包后 2.54 MiB，必须留。

**为什么否掉另外三个选项**：
- **B 降级老版本：无解。** `@azure/identity` 自 **11.0.9（2021-05-26）** 引入；最后一个不含 Azure 的是 **6.2.1（2019-07-31）**，依赖早已废弃的 `adal-node`，对 SQL Server 2019 的 TLS1.2/加密协商无现行支持。14–20 **无一例外**都有 Azure 硬依赖。
- **C 接受并分卷：本版勉强过关，但下个驱动就破。** 本版还要加 mysql2/pg/ioredis/oracledb，剩 3.7 MiB 不够。
- **D 换驱动：无路。** `mssql@12.7.16` 的依赖就是 `tarn, debug, tedious, commander, @tediousjs/connection-string`（tedious 的封装，一样）；`msnodesqlv8` 是原生 ODBC，需装 msodbcsql，违背「解压即用」的便携定位；npm 上无第三个纯 JS TDS 实现。

**剪枝后体积核算（实测复算，按 `.yarnclean` + `!**/*.map` 模拟打包）**：

| 项 | 剪枝前 | 剪枝后 | 差值 |
|---|---|---|---|
| `tedious` 依赖树（进 asar） | 17.27 MiB | **4.96 MiB** | −12.31（`@azure/*`） |
| `app.asar` | 18.16 MiB (19,045,036 B) | **23.1 MiB** | +4.96 |
| `portable.7z` | 83.77 MiB (87,846,806 B) | **≈85 MiB (≈89 MB)** | 距 95 MiB 目标 **余 ≈10 MiB**；距 Gitee 100 MB **余 ≈11 MB** |

> 校验依据：现 `app.asar` 内 `.d.ts` 条目数 = **0**，证明 `.yarnclean` 的 `*.ts` 规则真实生效，故 47 MB 里约 2.5 MB 的 `@types/node` 本来就不进包。

**实施步骤（精确）**：
1. `package.json` dependencies 加 `"tedious": "20.3.9"`（dist-tag latest；20.4.0 还在 next 通道）。
2. 新建 `src/build/bin/prune-tedious.js`：若 `work/app/node_modules/tedious/package.json` 不存在则直接返回（幂等）；否则删 `work/app/node_modules/@azure`、`@azure-rest`、`@typespec`，以及只服务 Azure 的 `open` / `default-browser*` / `bundle-name` / `is-wsl` / `is-inside-container` / `is-in-ssh` / `is-docker` / `define-lazy-prop` / `run-applescript` / `powershell-utils` / `wsl-utils`。
3. 同脚本写两个 **同路径 stub**：`@azure/identity/index.js`（导出 4 个构造即抛 `Error('b-shell 未打包 Azure AD 认证…')` 的类 + Proxy 兜底）、`@azure/core-auth/index.js`（`module.exports = { isTokenCredential: () => false }`），各配最小 `package.json`。
4. `src/build/bin/prepare.js:111`（`clean-empty-folders` 之后）插入 `require('./prune-tedious').main()`，避免被 autoclean 二次处理。
5. 脚本结尾**硬校验**：`require('tedious')` 成功、`node_modules/@azure` 下只剩 2 个 stub，否则 `process.exit(1)` 中止发版。
6. 驱动层对 `authentication.type` 以 `azure-` 开头的配置直接返回 `err.code = 'UNSUPPORTED'`，不发起连接。

**风险与兜底**：
- 风险 1：tedious 小版本改动 require 方式 → stub 按**模块路径**替换、与源码行号无关；构建末尾 `require('tedious')` 断言失败即中止。
- 风险 2：Always Encrypted + Azure Key Vault（`keystore-provider-azure-key-vault.js` 全仓无人 require，本就是死重）→ 不在功能清单；将来要做单独加回。
- 风险 3：有人在 `work/app` 手动 `npm i` 把 Azure 装回 → `dist:win` 每次重跑 `prepare`，脚本幂等删除。
- **AAD 用户出现时**：UI 不提供该选项；手改配置被驱动层 `UNSUPPORTED` 拦截或 tedious 抛中文错误，**不会启动崩溃**（stub 只在构造凭据时抛）。
- **禁止**在 `electron-builder.json` 的 `files` 里加 `!**/node_modules/@azure/**` —— 那会把 stub 一起删掉，应用启动即崩。

### 7.4 体积预算（实测基线 + 按 §7.3 裁决推算）

现状：`app.asar` **18.16 MiB (19,045,036 B)**；`work/app/assets` 9.74 MiB；`installer.exe` **113.4 MiB**；`portable.7z` **83.77 MiB (87,846,806 B)**；`dist/` 里已有 `*.7z.001=95 MiB / .002=9.7 MiB` —— **installer 分卷已是既成事实**。

| 项 | 现状 | +本方案（tedious 剪枝后） | 结论 |
|---|---|---|---|
| `app.asar` | 18.16 MiB | +4.96(tedious+js-joda) +1.42(ioredis) +1.39(mysql2) +0.39(pg) +1.43(oracledb 去 `.node`) +0.6(CodeMirror) ≈ **28.4 MiB** | 可接受 |
| `portable.7z` | 83.77 MiB | ≈ **86–87 MiB**（LZMA 对 JS 约 4–5:1） | 距 95 MiB 目标余 8–9 MiB；Gitee 100 MB 限内 |
| `installer.exe` | 113.4 MiB | ≈ **116–118 MiB** | 继续分卷 |

降级顺序（仍超时按序执行）：① `tedious` 剪枝（§7.3，**必做**）；② 删 `oracledb/build/Release/*.node` 只留 win32-x64（Thin 模式本不需要）；③ 驱动/`.node` 走 `asarUnpack` 或 `resources/drivers`（纯 JS 在 asar 内可 require，`.node` 必须解包）；④ 兜底分三卷。

**合规提示**：`.yarnclean` 会删 `LICENSE`/`*.md`/`*.ts`，等于分发时剥离第三方许可证正文 → 必须另出 `THIRD-PARTY-NOTICES`（含 ioredis/mysql2/pg/pg-cursor/tedious/oracledb/CodeMirror 原文）。

---

## 8. 前端信息架构（v2 改动最大处）

**问题不在单面板，在「以 tab 为粒度建连接」。** `sessions.jsx` 用 `tabs.map` 全量挂载、`session.styl` 只 `display:none`，12 个查询 tab = 12 个进程 + 12 套连接池 ≈ 400–600MB。

改为**两级**：

```
[ MySQL-prod ] [ Redis-cache ]              ← 一级 tab = 连接（bookmark，1 进程 / 1 套连接）
┌────────────────┬──────────────────────────────────────────┐
│ ObjectTree     │ QueryTabs:  q1 │ q2 │ q3                  │ ← 二级 = 纯客户端状态，不建进程
│  ▸ schema      │ ┌ vertical Splitter ───────────────────┐ │
│    ▸ table     │ │ SQL editor (CodeMirror)              │ │
│                │ ├ ResultTabs: rs1 │ rs2 ────────────────┤ │
│                │ │ 虚拟网格（各自保留，切换不重跑）      │ │
└────────────────┴──────────────────────────────────────────┘
StatusBar: 连接 / 耗时 / 行数 / 取消
```

- 新增 store `dbLinks = { id: { bookmarkId, pid, port, pools } }`；query tab 只存 `{linkId, sql, resultRef}`。
- **一次执行多个结果 → 结果区 tab 化并保留最近 N 份**，不要覆盖。
- Redis 与 SQL 复用外壳（连接管理/Splitter/状态栏/错误条/虚拟网格）≈35%；**不复用树**（SCAN 游标 vs schema 快照）与编辑器配置。
- 树必须支持**跨连接全局搜索**（Ctrl+K 模糊匹配 连接+表+列），否则 5000 张表只能翻树。

**结果网格**：`antd Table virtual` 是**行级**虚拟化（`@rc-component/table/es/VirtualTable/index.js`：`flattenData + listItemHeight`），40 行×50 列 ≈2000 cell/帧 ≈4ms 可用；1000 行×50 列 ≈5 万 cell/帧 ≈100ms 必掉帧。且 `scroll.x/y` 必须为数字、行高取自主题 token、**无公开列宽拖拽 API**。→ **只读展示用 antd virtual；要「可编辑 + 拖列 + 冻结列」必须自研行×列双虚拟网格**（工作量已计入 C 轨道）。

**CodeMirror 集成**：非受控——`onChange` 只写 store，外部插入表名用 `view.dispatch({changes, annotations})`（否则 IME 合成期光标跳）。补全源在主进程算：introspect 后建 `db→table→columns` + 扁平前缀索引（5000 表×20 列 ≈10 万项，构建 <100ms、内存 10–20MB），失效 = 建连全量 / DDL 后增量 / 10min 惰性刷新；**千万别把 schema 放进 mobx store**（observable 代理 10 万项会卡死）。

---

## 9. 安全模型（v2 新增轨道）

现有 `session-server.js:48-53` 的 `verify()` **只比 token，没有 requireAuth**（`globalState.authed` 只在 `dispatch-center.js:33-35` 检查）。DB 比终端值钱，必须补：

1. `/db/:pid` 用带 `requireAuth` 的 verify；`verifyClient` 校验 `Origin`（`file://` / app scheme）。
2. token 一次性、启动 10 分钟内有效；不再长期停留在 URL query。
3. **写操作独立 action**：`db.mutate` 必须带主进程签发的一次性 nonce —— 先 `db.preview` 返 `{nonce, sqlHash, affected}`，5 分钟有效、一次一用。
4. **pg 一律 `query({text, values:[]})` 强制扩展协议** → `SELECT 1; DROP TABLE t` 直接报错。
5. 书签加 `readOnly` 开关，只读连接上 `db.mutate` **由服务端拒绝**（不是前端灰按钮）。

### 9.5 `readOnly` 默认值 = true（决策 8）

**新建数据库书签默认只读**，用户必须在书签编辑页显式关闭才可写。落地要求：

| 层 | 行为 |
|---|---|
| 表单 | `bookmark-form/config/*.js` 的 `initValues` 里 `readOnly: true`；字段放在「高级」页签，附一句「关闭后可执行写入、DDL 与破坏性命令」 |
| 状态栏 | 只读时显示 `🔒 只读` 徽标；点击可直接打开该开关（避免用户找不到） |
| 会话层 | `db.connect` 后若 `readOnly`，会话子进程把引擎包一层「只读闸」：拦 `execute` 里判定为写的语句（`INSERT/UPDATE/DELETE/MERGE/TRUNCATE/ALTER/DROP/CREATE/GRANT/REVOKE/CALL` 写库过程、Redis 的 `SET/DEL/FLUSHALL/...`、ES 的 `POST/PUT/DELETE`），**直接返回 `err.code='DENIED'`，不发给服务端** |
| 缓存 | 只读连接不做「schema 缓存失效」以外的写操作；`db.preview` 直接拒绝，不进 nonce 流程 |
| 逃生门 | 提供「本次会话临时解锁」——需在弹窗里输入书签标题确认，仅当次有效、关 tab 即失效、且**记入审计日志** |

> 与 `pg` 扩展协议配合：即使前端被绕过，`query({text, values:[]})` 也拒绝多语句，`SELECT 1; DROP TABLE t` 直接报错。

---

## 10. 进程与内存治理

- **保留一 tab 一进程**（隔离 + 复用现有生命周期）。**不做「服务端连接池进程 + 逻辑复用」**：`session-server.js:751-759` 任意 ws close 就 `process.exit(0)`、`:770-776` 2 分钟无 ws 自杀，做共享池等于重写生命周期，而内存瓶颈不在连接数。
- 但要做减重：① `db.connect` **懒执行**（首次 query 才连）；② 新增 `session-db-server.js` 只 require express-ws + driver，基线从 **65.7MB 回落到 ≈60MB**；③ 空闲 10 分钟断物理连接、保进程；④ `testConnection` 加全局并发上限 2（每次「测试连接」当前都 fork 一个完整子进程）。
- **僵尸治理**：主进程持 `Set<pid>`，30s 巡检 `!child.connected` 或 60s 无帧 → SIGKILL；子进程写 `%APPDATA%\b-shell\run\db-<pid>.json`，启动清陈旧项；DB 类型**不注册全局 `uncaughtException → cleanup()` 兜底**（`session-server.js:778-785` 会把一次网络抖动升级成整会话退出），改逐请求 try/catch；断开前 `ROLLBACK`（pg 加 `idle_in_transaction_session_timeout`）。
- **`session.js` 的 `tail` 是模块名**：直接加 `'redis'` 会 `require('./session-redis')` 失败。必须 `tailMap = {redis:'db', mysql:'db', …}`，`tail = tailMap[type] ?? (白名单.includes(type) ? type : 'ssh')`。

---

## 11. 必改触点（v2 最终清单：17 个必需）

| # | 文件:行 | 说明 |
|---|---|---|
| 1 | `constants.js:65-75, 145-153` | `connectionMap` + 7 个类型常量 |
| 2 | `common/bookmark-schemas.js:170-180` **和** `bookmark-form/bookmark-schema.js` | **两套 schema**，v1 只列了一套；`fix-bookmark-default.js:1` 读第二套 |
| 3 | `bookmark-form/config/` 7 个新配置 + `config/session-config.js:13-23` | 每个需 `initValues/layout/tabs` |
| 4 | `bookmark-form/index.jsx:33-43` | 非 ssh 白名单是硬编码数组，漏了**静默落回 ssh** |
| 5 | `fix-bookmark-default.js:3-57` | `defaultValues` + `requiredFields` |
| 6 | `session/session.jsx:34-37, 223-368` | lazy 组件 / `renderTerminals` / `isNotTerminalType` |
| 7 | `session/session-control.jsx:59, 152` | 复用 6 的判定，否则 DB tab 走错分支（v1 漏） |
| 8 | `store/store.js:200-208` | `inActiveTerminal` 白名单 |
| 9 | `app/server/session.js:22-31` | `tail` → **需要 tailMap**，不是加数组 |
| 10 | `app/server/session-process.js:233-241, 288-296` | `isSsh` 排除 + testConnection 超时改 15s |
| 11 | `app/server/session-server.js:94-141` | else 分支只认终端 UTF-8/zmodem 协议；新增 `/db/:pid` **含 requireAuth** |
| 12 | `bookmark-export-filter.js:17-38, 76-94` | `getBookmarkType` 是「有 host 无 url → ssh」，DB 书签不登记会被**导出成 ssh** |
| 13 | `credential-provider-utils.js:7` | `PASSWORD_TYPES` |
| 14 | `common/parse-quick-connect.js` **双副本**（client + app/common） | v1 漏；`unit-ci/quick-connect-deeplink.spec.js:246` 断言两副本一致 |

**建议同步**（不崩但功能缺失）：`store/common.js:333-392 applyProfile`（否则 profile 整包合并污染 DB tab）、`store/tab.js:620-670 updateHistory` 的 `tabPropertiesExcludes`、`widgets/widget-mcp-server.js:822-960`（**手写工具表，不会自动派生**，v1 说错了）、`bookmark-form/common/fields.jsx:123-242`（加 catalog 选择器需新 case，否则 `console.warn` 静默丢字段）。

**可延后**：`constants.js syncDataMaps`（整包同步，不用改）、batch input、`dangerous-session-fields.js`、`setting-panel`（实测 0 处类型分支）。

**PR 切分**：① 1/2/3/4/5/13/14 共同决定「能不能建连接、能不能打开」→ 必须同 PR；② 6/7/8/9/10/11 决定渲染与 WS → 第二个 PR；③ Redis 面板独立 PR。

---

## 12. 首版砍掉的功能（专家一致）

| 砍掉 | 理由 |
|---|---|
| DDL 图形化建表 | 7 套类型系统 × 默认值/生成列/注释/索引，是元数据查询的 3 倍工作量，写错代价最高。只留只读 DDL 展示 |
| 结果网格直接编辑 | 改成「生成带全列乐观锁的 `UPDATE ... WHERE pk=? AND 原值...` 到编辑器」。无 PK/唯一键的表无法安全定位行，视图与 join 结果不可写 |
| 事务控制 UI | 一旦暴露 begin/commit 就要回答「关 tab 时未提交事务怎么办」，首版恒 `autocommit=on` |
| 数据导入向导（CSV/Excel→表） | 编码、类型推断、分批提交、失败续跑，独立 5 人日以上 |
| 连接池 | 一 tab 一个子进程就是一个会话；唯一例外是 pg 取消要另开裸连接 |
| Redis pub/sub 与 Lua 编辑器、ES bulk 写入 | 后置；MONITOR 默认关、开启即只读 30s 自动断 |

**首版最小集**：连接测试 → 懒加载树 → SQL 分段执行（流式、可取消）→ 只读网格 + CSV 导出 → Redis 六类型查看 + 命令台。

---

## 13. 排期（v2，含安全与测试）

| 轨道 | 内容 | 依赖 | 人日 |
|---|---|---|---|
| **A 协议与骨架** | db-engines 注册表、tailMap、`/db/:pid`、帧协议 v2、`driver-base`、上限策略、懒连接、进程减重 | — | 8–10 |
| **G 安全与写防线** | requireAuth/Origin、一次性 nonce、readOnly、pg 扩展协议、审计日志 | A | 5–6 |
| **B Redis** | SCAN 树、6 类型值、TTL、命令台、MONITOR、Cluster/Sentinel | A | 9–12 |
| **C SQL 公共层** | 结构树、CodeMirror、**双虚拟可编辑网格**、结果分页、取消、CSV | A | 12–15 |
| **D MySQL + PG** | 驱动 + 方言 + `pg-cursor` | C | 9–12 |
| **E SQL Server + ES** | tedious 剪枝 + 分页 + DSL + OpenSearch | D 的 driver-base | 7–9 |
| **F Oracle + SQLite** | Thin + `OFFSET..FETCH`/`ROWNUM` + 11g 提示；`node:sqlite` → worker | D | 7–9 |
| **H 联调出包** | 7 引擎 × 版本矩阵、体积、分卷、回归、NOTICES | 全部 | 7–9 |
|  | **合计** |  | **64–82** |

- **A 与 H 是硬串行段**（A 未定帧协议则 B–G 全部返工）。
- A 之后 B/C/D/E/F 可全并行；D 是 E、F 的前置。
- 人力换算：2 人 ≈ 9–10 周；3 人 ≈ 6–7 周（压不动 A 与 H）；4–6 人边际收益递减。
- 联调窗口至少留 6 天，按引擎分 flag 灰度，同版本一次发。

---

## 14. 测试分层

| 层 | 内容 | 方式 |
|---|---|---|
| **L1 纯函数** | 语句切分、方言转义/引用符、类型映射（BIGINT/DECIMAL/DATE/bytea）、introspect→树转换、分帧边界（2000 行/1MiB/ack 背压）、快捷串新协议、export filter、schema 校验 | 现成 `node --test src/test/unit-ci/*.spec.js`（131 个） |
| **L2 驱动契约** | `driver-base` 注入假 conn + 假 ws，断言帧序 | 同上，零真库 |
| **L3 真库** | docker compose 起 mysql8/pg16/redis7；mssql 与 oracle 放条件 job（镜像 1.5GB+） | 扩 `src/test/integration/*.spec.js`（已有 mcp/session-ssh 先例），`DB_IT=1` 开关 |
| **L4 e2e** | 开面板→连 docker 库→查询→结果渲染→取消 | Playwright（现有 72 个） |

---

## 15. 上线前必须过的 5 条红线

1. **并发与取消**：同一 ws 同时发 `SELECT pg_sleep(30)` 与 `SELECT count(*) FROM t100k`；断言两 qid 的 seq 各自单调、行数匹配、无串流；cancel 后 3s 内收到 `end{cancelled}`，且 `pg_stat_activity` 中该 backend 消失。
2. **内存**：`SELECT * FROM t100k`（10 万×50）；子进程每批打 `rss`，断言子进程 <300MB、渲染进程 heap 增量 <120MB，且 ≥1 万行处收到 `truncated:true`；再用 `--max-old-space-size=512` 复测不崩。
3. **僵尸**：任务管理器强杀 `b-shell.exe` 并同时挂 3 个 DB tab；5s 后无残留进程、`netstat -ano | findstr :<wsPort>` 无 LISTEN、DB 侧连接数回基线。
4. **鉴权与只读**：`requireAuth=yes` 下不带 token 连 `/db/:pid` 被拒；带 token 但 `Origin: http://evil` 被拒；`readOnly` 书签发 `db.mutate` 执行 `DROP TABLE` **被服务端拒绝**；pg 发 `SELECT 1; DROP TABLE t` 报错且表仍在。
5. **七引擎真库矩阵**：Redis 7 + Cluster、MySQL 8、PG 16、MSSQL 2019、ES 8 + OpenSearch 2、Oracle 19c Thin、SQLite 3.45，各跑「连→结构树→查 10 万行→取消→改一行回读→断网重连」六动作全绿；`.7z` 实测 <95MB。

---

## 16. 决策闭环总表（无剩余待决）

| # | 事项 | 状态 |
|---|---|---|
| 1 | `pg-cursor` + CodeMirror 集 + `@tanstack/react-virtual` 追加依赖 | ✅ **已批**（m00343），见 §7.2 |
| 2 | 新建 DB 书签 `readOnly` 默认值 | ✅ **定为默认只读**（m00343），见 §9.5 |
| 3 | `tedious` 体积方案（A 剪枝 / B 降级 / C 分卷） | ✅ **已裁决：A′**（剪 `@azure/*` + 路径 stub，保留 `@js-joda`），见 §7.3 |

> **§16 已清空，无剩余待决项。** 方案进入「可开工」状态，剩余动作只有 §17 的提交前置。

---

## 17. 开发前置检查清单（开工 gate）

用户要求（m00343）：「开发之前确保将本地修改都提交到 gitee 和 github」。因此 A 轨道开工前必须完成：

| # | 动作 | 命令 / 判据 |
|---|---|---|
| 1 | 确认仓库状态 | `cd D:\DeskStop\BrathInfo\brath-shell\b-shell` → `git rev-parse --abbrev-ref HEAD`（= `main`）、`git status --short`（只应剩 `?? docs/db-console-plan.md`） |
| 2 | 提交本方案 | `git add docs/db-console-plan.md` → `git commit -m "docs(db): 数据库控制台开发方案 v2（三位专家评审后修订）"` |
| 3 | 推送主远端 | `git push origin main`（gitee） |
| 4 | 同步镜像 | `git push github main`（github） |
| 5 | 双端核验 | `git ls-remote origin main` 与 `git ls-remote github main` 的 SHA 必须相同且 = `git rev-parse HEAD` |
| 6 | 开发分支 | 从 `main` 切 `feat/db-console`，A 轨道及后续轨道均在其上；每个轨道一个 PR |

**注意**：
- 本机 Git 是 **2.8.1**，`git branch --show-current` 不可用，用 `git rev-parse --abbrev-ref HEAD`。
- npm 必须走 `node D:\software\nvmbin\nodejs\node_modules\npm\bin\npm-cli.js`（`npm.ps1` 被执行策略拦截）。
- 本机 `node_modules/electron` **缺二进制**（无 `dist/`、无 `path.txt`），开工前需跑一次 `pnpm/npm run postinstall` 或 `npm rebuild electron` 才能 `npm run app` 调试。
- VtestAll 总仓的 `AGENTS.md` §0.1（b-shell 关联说明）是**另一个仓库**的改动，是否一并提交待用户确认；按该仓既有策略（只读不动 git）默认**不提交**。
