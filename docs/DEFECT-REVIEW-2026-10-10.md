# 2026-10-10 只读缺陷审查

> 对应应用：1.3.0
> 日期：2026-10-10
> 状态：**只读代码审查。下列条目均未改代码、未补回归测试、未做运行时复现。**
> 范围：Agent 运行时、ERP 对话报工、主动提醒、语音通话播放、发送界面、定时任务停机、凭据存储。

本文记录当次审查里能对上具体代码路径的问题。它不是修复计划，也不把“真实 ERP 尚未验收”这类已知缺口算成新缺陷。

审查方式：对照源码与相邻测试，核对失败场景是否由当前控制流产生。JavaScript 浮点结论用当前环境的 `node` 对 0.1 小时步进做了核对。没有启动应用，也没有跑 Vitest。

---

## 1. 结论

高优先级 5 条，集中在取消后的并发、ERP 身份键和合法工时被拒。中优先级 10 条，主要是状态显示、重复提交窗口和停机收口。

下面这些路径对过代码，**没有**写成缺陷：

- 审批拒绝或严格凭据保存失败后仍放行。
- 预算耗尽被标成整次运行成功。
- `outcome_unknown` 之后继续调度后续工具。
- 启动时把未完成运行标成已完成。
- 渲染进程绕过受信 IPC，或直接读取密钥与数据库句柄。
- RAG 错误缓存命中、只读 SQL 注入或数据源越权写入。

`protectSecret` 在系统加密不可用时回退明文，是既有取舍；ERP 密码已经走严格路径。数据源密码没有读取时升级，单独列在中优先级。

---

## 2. 高优先级

### 2.1 后台任务超时后门闩提前拆除

位置：`src/agent/session-background.ts` 的 `trackSessionWork` 与 `awaitPendingSessionWork`。

场景：同一会话的 `memory_extract` 或 `session_compress` 已启动。包装等待因 60 秒超时或取消先失败，`pendingBySession` 在包装 Promise 结束时被删除。底层 `underlyingPromise` 仍可能继续写库。下一条消息再调用 `awaitPendingSessionWork` 时，门闩已经不在，最多只再等 5 秒的逻辑也不会碰到这项工作。

后果：新对话与压缩、记忆提取并发，可能丢记忆、重复写入，或读到写了一半的会话状态。

测试缺口：现有测试覆盖串行排队，以及关机时等待 `underlyingPromise`。没有覆盖“包装超时清空门闩后，下一次等待直接返回”。

### 2.2 已知取消后仍会启动工具

位置：`src/agent/loop.ts` 在授权通过后调用 `executeAuthorizedTool`；`src/agent/abort.ts` 的 `awaitWithAbort`。

场景：审批返回时父级 `AbortSignal` 已经取消，或链接超时信号在创建时就已取消。`executeAuthorizedTool(...)` 作为参数先求值，工具因此启动；随后 `awaitWithAbort` 发现信号已取消，立刻拒绝。

后果：取消之后副作用仍可能落地。有副作用的工具会被标成 `outcome_unknown`，但外部写入或追加可能已经发生。用户按“已取消”理解后再试，容易重复执行。

测试缺口：超时用例使用永不完成的替身。没有“进入执行时信号已经取消”的回归。

### 2.3 更换 ERP 账号后互斥键不更新

位置：`src/tools/erp/erp-tools.ts` 的 `prepare_erp_report` 更新草稿时只提交 `items` 与 `erpUserId`；`src/db/repositories/erp-work-reports.ts` 的 `updateErpReportDraft` 不写 `connection_key`。未解决发送的查询使用 `connection_key + erp_user_id + work_date`。

场景：用户 A 的草稿已经存在。专用浏览器改登用户 B 后，同一草稿被修订。`erpUserId` 变成 B，`connectionKey` 仍是 `sha256(origin:A)`。

后果：认领互斥查的是“旧站点哈希 + 新用户”。它看不到 B 名下真正处于 `dispatching`、`verifying` 或 `unknown` 的批次，结果未知时仍可能再新增一条，造成重复报工。

测试缺口：集成测试固定同一用户和手工 `connectionKey`，没有“换账号后修订再提交”。

### 2.4 点击未发出却标成结果未知

位置：`electron/erp/service.ts` 的 `submitTimeEntry` 在调用提交前把 `submitAttempted` 设为 true；`electron/erp/taskboard-adapter.ts` 的 `submitFilledErpTimeEntryForm` 在点击失败时抛出 `dispatched === false`。

场景：表单已填好，确定按钮的点击被 Playwright 拒绝，请求没有发出。服务层只看 `submitAttempted`，不看 `dispatched`。

后果：本地账本记为 `unknown`，并要求先回查、不要重试。回查找不到新记录时不能证明“未写入”，当天该批次会卡住，需要人工处理才能继续报工。

测试缺口：`connection-service.test.ts` 用普通 `Error` 模拟提交函数拒绝，断言结果未知。没有断言 `dispatched === false` 时应得到 `known_not_written`。

### 2.5 4.1 小时被浮点误差拒绝

位置：`src/tools/erp/erp-tools.ts` 的 `parseToolDraftItems` 用 `hours * 60` 后检查 `Number.isInteger`；`src/erp/read-client.ts` 的 `hoursToMinutes` 同样检查。步长定义在 `src/erp/contracts.ts`：`ERP_REPORT_MINUTE_STEP = 6`，即允许 0.1 小时。

场景：工时为 4.1。当前 Node 中 `4.1 * 60` 等于 `245.99999999999997`，不是整数。0.1 到 8.0、步进 0.1 的其余值本次核对均为整数分钟。

后果：整理草稿失败，或读取 ERP 已有 4.1 小时记录时抛出工时无效。流程停住，不是静默记错账。246 分钟本身是 6 分钟步长的合法值。

测试缺口：现有用例覆盖了 `3.5` 和明显非法值，没有覆盖 4.1。

---

## 3. 中优先级

### 3.1 副作用成功后仍只报已取消

位置：`src/agent/loop.ts`。工具结果已经成功并计入 `summary.succeeded` 后，若信号已取消，且结果不是 `outcome_unknown`，运行只产出“已取消”。

后果：记账、创建定时任务等已经生效，界面却显示取消。用户重试会再做一次。此路径不保存检查点，检查点目前只在预算耗尽时保存。

测试缺口：取消测试多在工具挂起或尚未成功时断言，没有“成功返回后立即取消”。

### 3.2 同一轮重复的工具调用编号被静默丢弃

位置：`src/agent/loop.ts` 的 `normalizeRoundToolCalls`。同一个 `tool_call.id` 第二次出现时直接跳过，没有错误事件。

后果：模型在同一轮返回两个编号相同、工具或参数不同的调用时，后一个永不执行，该做的写入或清理可能漏掉。

测试缺口：有跨轮相同编号的重放测试，没有“同一轮重复编号、参数不同”。

### 3.3 部分完成批次可以走出两条提交路径

位置：`src/db/repositories/erp-work-reports.ts`。批次唯一约束是 `draft_id + draft_revision`，不禁止同一草稿的另一个未终态批次。未解决发送只拦截 `dispatching`、`verifying`、`unknown`，不拦截 `partially_verified` 的剩余条目。

场景：条目 A 已核验、条目 B 未发送，批次为 `partially_verified`，草稿仍是 `ready`。之后可以升版本，用新的 `draft_id` 修订再冻结一批只提交 B；也可以用原 `batch_id` 接续剩余的 B。

后果：两条路径的 `logical_operation_id` 不同，可以先后写入。内容完全相同仍会被当天记录的精确比对挡住；文案略有差别，或显式允许可能重复时，B 可能被报两次。

测试缺口：接续测试只走 `batch_id`。没有“部分完成后升版本再提交，并同时保留旧批次接续”。

### 3.4 批次核验完成后，修订过的草稿仍保持可提交

位置：`finishErpReportBatch` 与 `settleErpReportBatchAfterRecovery`。批次变为 `verified` 时，只有草稿 revision 仍等于冻结时的 revision，才会把草稿改成 `submitted`。

这是当前测试锁定的行为：`src/erp/__tests__/submission-service.test.ts` 在未知期间把草稿改到 revision 2，回查成功后仍期望草稿为 `ready`。因此这里不把它写成实现偏离。

残留风险：旧批次已经核验，新版本草稿仍占用该会话和日期。内容与已核验记录不完全相同，或允许可能重复时，可以再交一次。

### 3.5 主动弹窗成功后若周期中止，下一次会再弹

位置：`src/proactivity/service.ts`。`popup()` 成功返回后再次检查取消；若已取消，既不调用 `markDeliverySent`，catch 里又因取消而重新抛出，因此也不会 `markDeliveryFailed`。投递留在 `planned`。

后果：下一次 `replayDeferredDeliveries` 对到期的 `planned` 弹窗再投递一次。用户已经看过这条提醒。

测试缺口：中止测试断言投递仍为 `planned`，没有断言后续周期不再弹窗。

### 3.6 通话流式播放没有世代校验

位置：`src/renderer/hooks/useCallStreamPlayback.ts`，由 `src/renderer/call/CallStage.tsx` 调用。

场景：`startRound()` 在 `await` 语音设置期间被打断或开始新一轮；旧调用返回后仍把新句柄写入 `playbackRef`。或者上一轮 `markStreamEnd()` 在 `waitForPlaybackEnd()` 之后无条件执行 `playbackRef.current = null`。

后果：新的播放句柄被摘掉，或旧的等待覆盖新句柄。AudioContext 可能变成孤儿，打断失效，声音可能继续播放。

测试缺口：没有“打断或连续 thinking 与 `markStreamEnd` 交错”的生命周期测试。

### 3.7 主进程拒绝发送时，乐观消息不撤回

位置：`src/renderer/hooks/useAgentEvents.ts` 的 `send`；主进程返回在 `electron/ipc/agent.ts`。

场景：连点发送时，`isRunning` 还没被 `run_started` 置位。第二条得到 `{ ok: false }`，例如“上一条消息仍在处理中”或会话不存在。只有 IPC 传输本身失败才会 `removeMessageById`。

后果：界面留下从未落库的 `local-*` 消息，看起来像已经发出。

测试缺口：发送测试明确不回滚这类领域失败，也没有“忙碌或会话不存在”的界面回滚用例。

### 3.8 取消与正常结束几乎同时到达时，取消提示会被丢掉

位置：`src/renderer/hooks/useAgentEvents.ts`。`run_finished` 会清空 `currentRunIdRef`。随后的 `run_error` 要求 `event.runId === currentRunIdRef`，对不上就返回。主进程 `agent:abort` 会广播 `run_error(已取消)`，发送循环仍可能先广播 `run_finished`。

后果：取消状态丢失，流被当成正常结束，并可能触发 `onAssistantReplyFinished`，从而自动朗读。

测试缺口：渲染层没有 abort 与 `run_finished` 乱序的集成测试。

### 3.9 退出时不等待正在运行的定时任务

位置：`electron/scheduler/cron.ts` 的 `stopScheduler` 只停止 cron 和计时器，不取消、也不等待 `runningTaskIds` 中的 `runScheduledTask`。`electron/main.ts` 的 `before-quit` 先调用它，再进入运行时关机。主动服务有单独的关机等待，调度器没有对应的一步。

后果：退出宽限期内仍可能 `markTaskRun` 或 `markTaskFailure`。与关库竞态时，任务状态不一致，或写出异常。若该任务本身持有会话运行锁，会话关机等待可能覆盖一部分 Agent 定时任务；提醒等不走会话锁的写入不在这层保护里。

测试缺口：调度测试有重叠执行，没有关机与正在运行任务交汇。

### 3.10 数据源密码在加密不可用时保持明文

位置：`src/security/secret-storage.ts` 的 `protectSecret`。加密不可用时返回原文，并把这次探测缓存为不可用，进程内不再重试。`src/db/repositories/datasources.ts` 的 `getDataSourceCredentials` 只解密，不把明文回写成密文。模型配置在 `src/models/config.ts` 读取时会发现明文并重新保存。

后果：系统凭据存储在首次保存时不可用，MySQL 密码会明文留在 SQLite，之后加密恢复也不会自动升级。ERP 新密码使用 `protectSecretStrict`，失败时不保存，不在此列。

测试缺口：只有 ERP 和检查点覆盖“不可明文回退”。没有数据源在加密不可用时拒绝保存，或首次探测失败后加密又可用时的回归。

---

## 4. 本次不列入的事项

| 事项 | 原因 |
|------|------|
| 真实 ERP 登录、验证码样本、打包应用内完整确认链 | 实施计划已标明尚未验收，不是本次新发现的控制流错误 |
| `protectSecret` 对历史模型、语音、MCP 配置的明文回退 | 专项计划明确不借 ERP 改写全部历史配置；其中数据源不回写加密已单独列入 3.10 |
| 草稿在未知期间被修订后仍为 `ready` | 现有测试把该结果当预期；残留的再提交窗口写在 3.4 |
| sql.js 使用 `BEGIN IMMEDIATE`、native adapter 使用默认 `DEFERRED` | 双适配器锁语义不一致，单实例桌面路径上的实际影响未证实，不作为当前缺陷 |

---

## 5. 建议的修复顺序

尚未开始修复。若后续处理，建议先补失败样例，再改实现：

1. 2.2、2.3、2.4：取消后仍执行、换账号绕过互斥、点击未发出却锁死批次。这三项会重复写入或把当天报工卡住。
2. 2.1、2.5：后台门闩与 4.1 小时。前者影响记忆一致性，后者会挡住合法工时。
3. 3.1、3.5、3.6、3.8：已成功却显示取消、重复弹窗、播放句柄竞态、取消被正常结束吞掉。
4. 其余中优先级条目。
