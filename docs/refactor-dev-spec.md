# Meta 资产工作台：底层协议、队列与交互一体化重构开发规格（v2.3.0）

> **状态**：用户已确认全部业务决策（2026-12-29），进入多 Agent 并行开发与双独立验收阶段。
> **遵循原则**：严格遵守仓库根目录 [`agent.md`](../agent.md)（`# 全局工作原则` 一至五）。纯本地个人日常运维 Chrome MV3 扩展，拒绝过度防御与公网 SaaS 复杂架构，优先复用已有能力、先查明根因、做减法。

---

## 一、用户已确认的业务决策与验收口径

| 编号 | 决策项 | 用户已确认结论 |
| --- | --- | --- |
| **D1** | BM 邀请普通成员快捷接口（`inviteBmMember`）被拒 | 反对「直接让人工去原生页」和「退回弹 2FA 的网页接口」；必须透出完整 `error_subcode` 与 Graph REST 真实错误文案，并对快捷接口本身做优化（取消强制 `fallbackTokens: []`，支持 `EAAB` 回退与标准参数 `locale=en_US`，精简冗余核验）。 |
| **D2** | `doc_id` 过期热加载与无感更新 | 修好 `docid-self-heal.mjs` 正则并接入传输层：启动核验时按 `__rev` 变更做轻量后台热加载预热（优先单模块 `bootloader-endpoint` 捷径，回退路由页静态脚本）；运行中收到服务端确认未执行的 `1675004`/`1675012` 时静默自愈更新覆盖表并自动补发最多 1 次。不增加多余的手工 JSON 导入 UI。 |
| **D3** | 失败项点「刷新」回查仍未生效 | 保持 `status: 'failed'`，**保留原始失败原因**，仅更新 `checkedAt`（最近核验时间），不再用「结果待核验」覆盖原失败原因。 |
| **D4** | 认领/申请广告账户前列表读取失败或分页不完整 | **采纳选项 B**：不硬阻断，在核对页给出醒目警告（`listWarning`）提示列表未核对完整、存在重复或归属风险，仍允许用户手动确认继续；`request` 模式遇到已有共享广告账户（权限级别未核实）时不再静默跳过，明确标注并允许提交权限申请。 |
| **D5** | 执行面板结果分类统计 | **采纳 Codex 5 类细化版**：把「已跳过」从「成功」中拆出，明确区分 **`已生效`**、**`已提交`**（待审批/待接受）、**`已跳过`**、**`待核验`**、**`失败`**（另保留「全部」总览筛选）。 |

---

## 二、并行开发拆分（两波 6 路 Codex Worker，零文件重叠）

### 第一波（Batch 1 — 3 路并行，互不重叠）

#### Worker 1A：底层会话、报错透明化、凭证回退与评论 DNR 修复
- **独占文件**：
  - `extension/transports/session-base.mjs`
  - `extension/session-provider.mjs`
  - `extension/session-diagnostics.mjs`
  - `extension/net-rules.mjs`
  - `extension/transports/comment-hide.mjs`
  - `extension/background.mjs`
  - `tests/session-and-errors.test.mjs`（新建）
- **必做清单**：
  1. `session-base.mjs`：
     - `classifyMetaError()`：按优先级脱敏提取 `error_user_title`、`error_user_msg`、`summary`、`description_raw`、`message`；存在安全整数 `error_subcode` 时展示 `code <code>/<subcode>`；命中 `1675004`/`1675012` 时给出清晰接口过期提示。
     - 导出 `buildMetaErrorDiagnostic(response, operation, stage, error)`：允许所有安全整数范围内的 Meta `code` 与 `subcode`（`[-99_999_999, 99_999_999]`）进入诊断记录与返回对象的 `diagnostic`（直接解封 `1675004`/`1675012`/`1675030`/`4832002` 与 `100/subcode`）。
     - 导出共享 `resolveSessionToken({ sessionProvider, contract, bmId, signal, logWarning })`：统一兼容 `fallbackTokens` 与单数 `fallbackToken`；当首选令牌返回 `AUTH_MISSING` 或 `READ_FAILED` 时允许回退下一令牌；遇到 `LOGIN_REQUIRED`/`SECURITY_CHALLENGE`/`RATE_LIMITED`/`IDENTITY_UNVERIFIED` 严禁回退。
  2. `session-provider.mjs`：
     - `withCache()`：底层 `loader` 不再绑定第一个调用方的 `signal`（仅绑定会话级 `AbortController`，在 `changeSession`/`invalidate` 时中止），避免 1 个调用方切页取消打断其他并发调用方并误报 `fetch-exception`；等待完成后再检查调用方 `signal?.aborted`。
     - `invalidate(userId, bmId)`：保留原有行为并新增 `invalidateAccount(userId)`（或不传 `bmId` 清全账号），供 BM/Page 授权失效时彻底清除 `web:{uid}` 与 `eaab:{uid}`。
  3. `session-diagnostics.mjs`：确保合法 stage 字段正常记录（不吞合法诊断事件）。
  4. `extension/transports/comment-hide.mjs` + `extension/background.mjs`：请求前 `await ensureMetaNetRules()`，消除 Service Worker 冷启 alarm 竞态（Bug G）。
  5. 新增 `tests/session-and-errors.test.mjs` 覆盖上述全部行为与脱敏边界。

#### Worker 1B：批次队列状态机（Codex Bug 1–4 + D3 + D4 + D5 数据层 + Bug B/D）
- **独占文件**：
  - `extension/batch-queue.mjs`
  - `extension/features/bm-add-ad-account.mjs`
  - `extension/features/bm-workbench.mjs`
  - `extension/features/page-workbench.mjs`
  - `extension/features/pixel-workbench.mjs`
  - `extension/ui/ops-drawer.mjs`
  - `tests/batch-queue-and-ad-account.test.mjs`（新建）
- **必做清单**：
  1. **Codex Bug 1（单条重试不解除整批暂停）**：`batch-queue.mjs` 的 `retryFailedItem(id, itemKey)` 当目标批次当前为 `paused` 且存在其他 `queued` 项时，仅派发该单条重试项（例如标记单条重试模式），该条结束后若仍有其他 `queued` 项必须恢复为 `paused`，绝不自动派发其他未执行项。
  2. **Codex Bug 2（刷新回查与重试竞态隔离）**：`batch-queue.mjs` 给条目维护单调递增操作代次（内存 `Map` 或条目 `_opEpoch`），在 `dispatch`、`retryFailedItem`、`markRetriggerSubmitted`、`requeueChallengeItemAndResume` 时递增；`recheckItem` 在 `await invoke(check, ...)` 返回后若代次已变化或条目已进入 `in-flight`，丢弃过期回查结果，返回 `{ ok: false, stale: true, reason: '该项状态已更新，已忽略过期回查结果' }`。
  3. **Codex Bug 3（旧批次重试跨批次防重复）**：`retryFailedItem()` 复用 `pendingReason` / `pendingReasonByKey` 检查其他批次中是否已有同目标处于 `queued`/`in-flight`/`unknown`，冲突时拒绝重试并返回清晰提示。
  4. **D3（失败项刷新保留原失败原因）**：`recheckItem()` 对 `wasFailed` 项回查确认仍未生效（`result.kind !== 'success'` 且非全局/来源停止）时，保持 `item.status = 'failed'`、**保留原 `item.reason`**（仅当原 `reason` 为空时兜底），仅更新 `item.checkedAt = clock.now()`。
  5. **D5 数据层（`已生效` vs `已提交` 区分）**：`batch-queue.mjs` 的 `applyResult` 当 `result.kind === 'success'` 时写入 `item.subStatus = result.submitted === true ? 'submitted' : 'applied'`（非成功状态清除 `subStatus`）；在 `bm-workbench.mjs`、`page-workbench.mjs`、`pixel-workbench.mjs`、`bm-add-ad-account.mjs` 中对「待审批 / 待接受 / 待平台完整性审核 / 待对方批准」的成功结果标注 `submitted: true`。
  6. **Bug D（恢复按钮漏传 `batchId`）**：`bm-add-ad-account.mjs` 的 `resume(bmId, batchId)` 正确传递 `batchId`（缺省时恢复该队列所有 `paused` 批次）。
  7. **D4 选项 B（广告账户列表未核对完整警示放行）**：`bm-add-ad-account.mjs` `review()` 检查 `!listRes.ok || listRes.data?.complete === false`，返回 `listCheckIncomplete: true` 与 `listWarning` 警示文案，同时保持 `canConfirm: sendCount > 0`；在 `mode === 'request'` 下遇到已存在共享账户（`ownership !== 'owned'`）时不静默跳过，标为 `ready` 并写明「当前 BM 已存在共享访问，但现有权限级别未核实，可继续提交权限申请」（`owned` 仍跳过）。
  8. **Bug B（BM 增加主页 `request` 模式回查）**：`bm-workbench.mjs` 的 `bm_add_page` `check()` 兼容 `resolveBmPage` 返回的 `accessStatus` / `hasTargetBmAccess` / `pendingRequest` 字段，并在 `submitted` 时准确标记 `submitted: true`。
  9. 新增 `tests/batch-queue-and-ad-account.test.mjs` 完整离线复现并验证 Codex Bug 1–4、D3、D4、D5 数据层、Bug B、Bug D。

#### Worker 1C：前端视图工具栏修复、5 类结果面板与警示提示
- **独占文件**：
  - `ui-src/src/components/BmManagementView.tsx`
  - `ui-src/src/components/PageManagementView.tsx`
  - `ui-src/src/components/inspector/InlineExecutionPanel.tsx`
  - `ui-src/src/components/inspector/TaskQueuePanel.tsx`
  - `ui-src/src/components/inspector/BmInspectorFlows.tsx`
  - `ui-src/src/types/extension.d.ts`
- **必做清单**：
  1. **Bug F（顶栏窄屏零重叠）**：参照 `PixelManagementView.tsx` 修复 `BmManagementView.tsx`（L473–585）与 `PageManagementView.tsx`（L455–530）的顶部 `<header role="toolbar">`，使用 `min-h-[52px] flex-wrap py-2`、按钮组 `flex-wrap`、右侧搜索与更新区 `ml-auto flex-wrap`，确保右侧面板展开时永不重叠。
  2. **Codex Bug 2 前端互斥**：在 `InlineExecutionPanel.tsx` 和 `TaskQueuePanel.tsx` 中，当某条记录正在刷新回查（`isBusy`）时，同步禁用该条的「重试」按钮。
  3. **D5（Codex 5 类细化结果分类）**：
     - 抽出统一纯函数 `classifyExecutionItem(row)`（零重复判断），严格分为 5 类：
       - `applied` → **`已生效`**（`status === 'success'` 且非待审批/待接受）
       - `submitted` → **`已提交`**（`status === 'success'` 且 `subStatus === 'submitted'` 或 `pendingApproval === true` 或 `shareOutcome` 为 `new-pending`/`merged-pending` 或兼容旧持久化记录的待接受/待审批文案）
       - `skipped` → **`已跳过`**（`status === 'skipped'`，**不再计入成功**）
       - `unknown` → **`待核验`**（`status === 'unknown'` 或 `'in-flight'`）
       - `failed` → **`失败`**（`status === 'failed'`）
     - 更新 `InlineExecutionPanel.tsx` 筛选标签栏为：`全部` / `已生效` / `已提交` / `已跳过` / `待核验` / `失败`（紧凑美观，不溢出），并同步更新单行状态徽标文案与颜色（`TaskQueuePanel.tsx` 单行状态徽标与统计也使用同一套 5 类口径）。
  4. **D4 选项 B 界面提示**：在 `BmInspectorFlows.tsx` 的增加广告账户核对视图中，当 `lockedAdPlan.listWarning` 非空时展示清晰醒目的琥珀色警告条，同时保持「确认」按钮可点击。
  5. 运行 `npx tsc -p ui-src/tsconfig.app.json --noEmit` 确保 TypeScript 零错误（不直接覆盖 `ui-dist`，由主流程统一打包）。

---

### 第二波（Batch 2 — 3 路并行，基于第一波成果，互不重叠）

#### Worker 2A：`doc_id` 热加载与无感自愈 + `manifest.json` + `environment.mjs` + `session-contracts.json`
- **独占文件**：
  - `extension/transports/docid-self-heal.mjs`
  - `extension/environment.mjs`
  - `extension/manifest.json`
  - `extension/config/session-contracts.json`
  - `tests/docid-self-heal.test.mjs`（新建）
- **必做清单**：
  1. `docid-self-heal.mjs`：
     - 修复 `extractDocIdFromBundle` 正则（L255）：去掉 `[^;]*?`（允许 `"use strict";`，改用有界非跨模块匹配 `(?:(?!__d\()[\s\S]){0,450}?`），并将 `\be\.exports` 放宽为 `[a-zA-Z_$][\w$]*\.exports`。
     - 新增 `discoverDocIdBundleUrls({ friendlyName, origin, routePath, fetchImpl, signal })`：优先请求 `{origin}/ajax/bootloader-endpoint/?modules={friendlyName}_facebookRelayOperation&__a=1`（轻量单模块定位），若未返回可用 JS URL 再回退拉取路由页 HTML 提取 `<script src>` / `rsrcMap` 中的 `https://static.xx.fbcdn.net/rsrc.php/...js` 列表（带数量上限与去重）。
     - 扩展本地覆盖表结构支持可选 `rev` 字段（向后兼容 `version: 1`），导出 `createDocIdSelfHealer({ sessionAdapter, sessionProvider, storageArea, fetchImpl, now })`：
       - 提供 `healOperation({ operation, friendlyName, queryKey, origin, routePath, rev, signal })`：同操作并发去重（inflight 复用）+ 拉包提取 + 写入存储 + 立刻调用 `sessionAdapter.setOverrides(...)` 生效；
       - 提供 `prewarmIfRevChanged({ rev, operations, signal })`：启动/核验拿到新 `__rev` 时非阻塞后台静默预热核心高频操作，同一 `__rev` 不重复拉包。
  2. `extension/manifest.json`：在 `host_permissions` 中补充 `https://static.xx.fbcdn.net/*`。
  3. `extension/environment.mjs`：
     - 将 `challengeVault: twoStepVault` 传入 `createMetaSessionTransport`（**修复 Bug C**）；
     - 创建 `docIdSelfHealer` 并注入 `bmSessionTransport`、`pageSessionTransport`、`metaSessionTransport`；
     - 在 `verifyIdentity` 成功后触发非阻塞的 `prewarmIfRevChanged`（若可用且不阻塞主界面）。
  4. `extension/config/session-contracts.json`：
     - 统一 `fallbackToken` → `fallbackTokens`；
     - `inviteBmMember` 增加 `"fallbackTokens": ["EAAB"]`（解除仅限 `EAAI` 死锁）；
     - 保持 `listPixels` 为 `"token": "EAAB", "fallbackTokens": ["EAAI"]`。
  5. 新增 `tests/docid-self-heal.test.mjs` 验证 `"use strict";` + `f.exports` 正则、`bootloader-endpoint` 优先 + HTML 回退、并发去重、`setOverrides` 热生效与 `__rev` 缓存防重。

#### Worker 2B：BM & Page 传输层整合（快捷接口优化 + Bug A/B/E/I + 自愈接线）
- **独占文件**：
  - `extension/transports/bm-session-transport.mjs`
  - `extension/transports/bm-graph-member-transport.mjs`
  - `extension/transports/page-session-transport.mjs`
  - `tests/transports-bm-page.test.mjs`（新建）
- **必做清单**：
  1. `bm-session-transport.mjs` & `page-session-transport.mjs`：
     - 复用 `session-base.mjs` 的 `buildMetaErrorDiagnostic` 和 `resolveSessionToken`（**直接修复 Bug A：`removePagePersonalAdmin` `1675030` 审批分支恢复可达**，并透出 `claimBmPage`/`requestBmPageAccess` 真实 GraphQL 错误码）。
     - **修复 Bug E**：`bm-session-transport.mjs` 的 `onAuthFailure` 清除整个账号的会话缓存（调用 `sessionProvider.invalidate(bound.accountId)`），不再只传 `bmId` 导致坏 `EAAI`/`EAAB` 残留 10 分钟。
     - **修复 Bug B & `exclude_owned_pages` 陷阱**：`handleResolveBmPage` 在 Hop 1 带 `exclude_owned_pages: 'true'` 返回空时，自动去掉 `exclude_owned_pages` 再查 1 次，使本 BM 已拥有主页能走到友好「已归属当前 BM，已自动跳过」而非误报 `hop1-missing`；并在 Hop 3 返回体中解析输出 `accessStatus` / `hasTargetBmAccess`（若响应包含代理/访问状态字段）。
     - `page-session-transport.mjs`：`callBizGraphql` / `callWwwGraphql` 补齐 `__hs`、`__rev`、`__spin_r`、`__spin_b`、`__spin_t`；`handleReadPageAdminPermissions` 解析失败时附带安全诊断信息（HTTP status + 是否命中重定向/空壳）；删除 L1966–2030 的 65 行废弃重复函数 `handleRemovePagePersonalAdmin`（Bug I）。
     - 在 `callBizGraphql` / `callWwwGraphql` 中接入 `docIdSelfHealer`：当且仅当服务端明确返回 `1675004`/`1675012`（且未应用业务写入）时，静默自愈刷新 `docId` 并自动补发最多 1 次。
  2. `bm-graph-member-transport.mjs`（D1 快捷接口优化）：
     - 移除写死的 `fallbackTokens: []`，尊重契约 `fallbackTokens`（允许 `EAAI` 失败或返回认证/权限/参数级令牌错误时自动尝试 `EAAB`）；
     - `callWebGraph` 补充 `locale=en_US` 标准参数，移除冗余的重复 `c_user` 核验（保留发送前 1 次门禁 + 返回后 revision 校验即可），确保 `error_subcode` 与真实拒绝文案完整透出。
  3. 新增 `tests/transports-bm-page.test.mjs` 覆盖上述全部路径。

#### Worker 2C：Pixel 传输层整合（Bug C 2FA 闭环 + 取消语义修复 + 自愈接线 + 文档同步）
- **独占文件**：
  - `extension/meta-session-transport.mjs`
  - `docs/META-PROTOCOL-REFERENCE.md`
  - `tests/transports-pixel.test.mjs`（新建）
- **必做清单**：
  1. **Bug C（像素域 2FA 闭环）**：`createMetaSessionTransport` 接收 `challengeVault = null` 和 `docIdSelfHealer = null`；`readBusinessResponse` 复用 `buildMetaErrorDiagnostic` 并在命中 `2136001` / `hasReauthChallenge` 时解析 `encrypted_context` 注册进 `challengeVault`，把 `classified.challenge` 返回给上层。
  2. 复用 `session-base.mjs` 的 `resolveSessionToken`（修复 `listPixels` 在 `EAAB` 抛异常时不回退 `EAAI` 的问题）。
  3. 修复 `identityError(signal)`：区分 `request.signal.aborted`（正常切页/取消，记录 `stage: 'aborted'`）与真实账号/revision 变更（`stage: 'identity-changed'`）。
  4. `readBusinessResponse` 对所有 GraphQL 操作统一检查 `extensions.is_final === false`；删除 `verifyIdentity` 中过时的 `EAAG` 兜底；修复 `readShareEvidence` 上报的非法 `stage: "incomplete:scripts=..."`（Bug I，改为合法 stage 词如 `incomplete-scripts`）。
  5. 在 `callBizGraphql` 中接入 `docIdSelfHealer`（命中 `1675004`/`1675012` 静默自愈并最多补发 1 次）。
  6. 同步更新 `docs/META-PROTOCOL-REFERENCE.md`：修正 3 处已确认漂移（`assignPixel` 实际端点、`readPageAdsEligibility` 实际主机、2FA 现状与自愈接线状态）。
  7. 新增 `tests/transports-pixel.test.mjs` 覆盖上述全部路径。

---

## 三、集成构建、全量测试与双独立验收标准

1. **统一构建与验证（主控执行）**：
   - `npm.cmd --prefix ui-src run build` 零报错生成 `extension/ui-dist/`
   - `node --test tests/*.test.mjs` 100% 全部通过
   - `node scripts/pack-release.mjs` 打包自检通过（零泄露、零 `.map`、零外部 CDN）
2. **双独立子 Agent 验收**：
   - **验收子代理 1（协议、队列与自愈专项验收）**：独立审查所有 `extension/` 变更、跑全量测试、核查 Codex Bug 1–4、Audit Bug A–I、D1/D2/D3、脱敏边界与无回归。
   - **验收子代理 2（前端 UI、构建打包与需求对齐专项验收）**：独立审查所有 `ui-src/` 变更、核查 D4 选项 B、D5 5 类状态面板、Bug F 工具栏无重叠、打包构建产物，并按 `agent.md` 核查是否存在未经确认的新增行为或过度防御。
3. **交付诚实边界**：明确区分「已实现 + 已通过离线单测 + 已通过 UI 构建打包」与「待用户在真机 Facebook 浏览器环境复测验活项（如 `inviteBmMember` 实机子码、`bootloader-endpoint` 单模块捷径、`readPageAdminPermissions` 真机响应与 `v2.2.0` 评论隐藏）」。
