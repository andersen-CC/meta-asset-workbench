# Meta 资产工作台：底层协议迁移与现网问题现状汇编（供 Codex 独立审查与给建议）

---

## 零、给 Codex 的审查前提声明（必读）

1. **当前文档均不作为权威**：仓库内现有全部历史文档（包括 `docs/META-PROTOCOL-REFERENCE.md`、`GLOSSARY.md`、`README.md`、`Meta资产工作台-版本兼容问题整理.zip`、备份分支 `audit/v22-snapshot` 中的历史 ADR 与票据）以及本文档自身，**均不构成权威约束，不作为既定设计前提**。实际盘点已发现现有文档与源码存在多处漂移。
2. **本文档不做任何方案建议**：本文档**仅客观汇编**：用户的全部原始需求与明确表态、本次故障的完整现场证据、历史底层迁移的真实落差，以及基于源码实查的客观问题清单。**不预设重构路线、不提供倾向性技术方案。**
3. **审查立足点与原则**：
   - 请严格遵循仓库根目录 [`agent.md`](../agent.md)（`# 全局工作原则` 一至五）。
   - **请完全基于“纯本地个人日常运维 Chrome 扩展”这一项目定位，从第一性原理独立给出你的重构与修改建议**。
   - **严禁过度防御**：不要按多人公网 SaaS 的标准堆砌重型分层、冗余校验、过度白名单或形式主义架构；请直面个人工具的核心可用性与维护成本，该做减法就做减法。

---

## 一、用户原始需求与全部明确表态（原样保留，零删减改写）

### 1.1 历史对话中关于「底层开发逻辑迁移」与「项目定位」的用户原话

1. **最初痛点与目标（2026-12-07，历史对话 `faebae31-ad88-4ea5-a53d-0fd9150609cb`）**：
   > 3. 参考图3，我可以很明确告诉你，fbspider不会出现这种弹窗，fbspider可以真正做到“脱离fb的原生界面去进行授权主页/bm/像素”这些操作，而不是想现在一样，只是基于fb原生页面去进行一个操作，每一步甚至还需要进到fb界面去进行操作。
   > 我想要的是基于插件，可以完全执行我所有的操作，而不是在fb的网页上做一个工作台。另外关于docid腐烂的问题也有着手准备，不要羞于借鉴fbspider的长处，我测试a的窗口为你开放，这个窗口可以用于完善你所有的想法，我授权你所有权限。

2. **底层协议路线对比与 Graph 迁移诉求（2026-12-11，历史对话 `c8f07f85-3936-4dd9-8544-2b37d8b9fc3e`）**：
   > 1.bm/主页/像素支持换行输入。2：需要跳转到fb原生页面所进行的验证收缩到插件内部完成。同时参考fbspider，在插件内部不会出现这种2fa提示。同步检查哪些步骤可以同步优化.
   > BizKit GraphQL和 Graph的区别，在业务操作上主要体现什么地方
   > 当时选择GraphQL 承担的原因是什么，但是gpt跟我说BizKit GraphQ更符合这个项目一些
   > 使用ask-matt技能完整规划一下,哪些部分可以迁移上Graph，并且标注原因和依据。补充一点：fbspider保留了fb老版本的页面和代码，可以稳定持续的通过老页面来执行Graph，是不是fbspider不会经常面临docid腐烂和fb发版的原因

3. **个人日常工具定位与反过度防护/反臃肿原话（2026-12-14，历史对话 `72fca5cb-61af-4ee7-be22-700133cf873e`、`c60b1d88-55cd-4574-b87e-817a393043ed`）**：
   > 这只是一个日常工作的插件，需要这么深的防护么
   > 直接进行封装定为v2.1版本，有关测试之类的文件删除，只保留项目核心内容，目的是把插件推送给别人使用，同时上传GitHub完整版本。
   > 为什么无论是meta资产管理还是tt mcp，总是会把项目越做越臃肿

### 1.2 本轮对话中的用户原话与明确决策

1. **第 1 轮（排障诉求）**：
   > 排查一下什么问题
   - 附带原始诊断 JSON（见 2.1）及 2 张真机界面截图（见 2.2）。
2. **第 2 轮（重构文档与全局原则）**：
   > 回顾一下最初有关底层开发逻辑迁移的那个事情，就是为了解决这些问题。再整理一份重构文档。基于下方规则进行，同时把这份文档写入agent.md。开发文档整理成markdown，我会让codex审核，需要写明我的原始需求。
   - 附带 `# 全局工作原则`（已原样写入根目录 [`agent.md`](../agent.md)）。
3. **第 3 轮（对关键问题的明确态度与审查指令）**：
   > 1：你应该优化为什么快捷接口会被拒绝，这两个方法我都不认可。2：再每次打开插件加载的时候，是否能够做到热加载自动补发的内容，确保无感更新。3:确认。重新给我一轮更改方案。同时派子agent回顾历史对话是否有遗漏项，比如迁Graph 接口是否全面维持了，只有你列出的那几个小问题么。交给codex审查的方案里也需要明确写明当前文档做不了权威，不做出任何建议，让他基于一个本地个人项目给出建议，不做过度防御

> **用户本轮明确态度摘要（对照第 3 轮原话）**：
> - **关于 BM 邀请普通成员快捷接口（`inviteBmMember`）被拒**：用户明确**否定**“报错让人工去原生页处理”和“退回会弹 2FA 的网页版 BizKit GraphQL 接口”两种妥协方案，要求**追查并优化快捷接口本身为什么被拒绝**。
> - **关于接口编号（`doc_id`）过期与无感更新**：用户关注**能否在每次打开插件加载时实现热加载 / 自动补发，确保无感更新**。
> - **关于失败项点「刷新」回查仍未生效的展示**：用户已**确认**保持「失败」状态、保留原失败原因、仅更新「最近核验时间」。
> - **关于全面排查遗漏**：要求核查历史对话与全量代码，确认 Graph 迁移是否全面维持，除初步 5 个问题外是否还有其他遗漏项。

---

## 二、本次故障完整现场证据（原样保留）

### 2.1 原始诊断日志（JSON 全文，未删减）

```json
{
  "schemaVersion": 1,
  "generatedAt": 1798548818926,
  "credentialsIncluded": false,
  "runtime": {
    "mode": "live",
    "channel": "browser-session",
    "identityVerified": true,
    "throttled": false,
    "retryAt": null,
    "loadedCounts": {
      "businesses": 3,
      "pages": 3,
      "pixels": 0,
      "adAccounts": 0,
      "pendingAgreements": 0
    },
    "batchCounts": {
      "total": 8,
      "running": 0,
      "paused": 0,
      "completed": 8,
      "abandoned": 0,
      "pendingItems": 0,
      "unverifiedItems": 1,
      "failedItems": 6
    }
  },
  "diagnostics": {
    "maxEvents": 50,
    "totalEvents": 18,
    "okCount": 3,
    "errorCount": 15,
    "throttledCount": 0,
    "byOperation": {
      "verifyIdentity": 2,
      "readShareEvidence": 1,
      "readPageAdminPermissions": 2,
      "eaab": 1,
      "listPixels": 3,
      "claimBmPage": 5,
      "requestBmPageAccess": 1,
      "resolveBmPage": 1,
      "inviteBmMember": 2
    },
    "byErrorCode": {
      "READ_FAILED": 3,
      "IDENTITY_UNVERIFIED": 3,
      "ITEM_FAILED": 8
    },
    "byStage": {
      "done": 2,
      "verified": 1,
      "invalid-response": 2,
      "fetch-exception": 1,
      "identity-changed": 3,
      "response": 8,
      "hop1-missing": 1
    },
    "recentEvents": [
      {
        "operation": "verifyIdentity",
        "stage": "done",
        "channel": "browser-session",
        "mode": "live",
        "durationMs": 10615,
        "itemCount": 3,
        "ok": true,
        "identityVerified": true,
        "timestamp": 1798546479986
      },
      {
        "operation": "verifyIdentity",
        "stage": "verified",
        "channel": "browser-session",
        "mode": "live",
        "itemCount": 3,
        "ok": true,
        "identityVerified": true,
        "throttled": false,
        "timestamp": 1798546479995
      },
      {
        "operation": "readShareEvidence",
        "stage": "done",
        "channel": "browser-session",
        "mode": "live",
        "durationMs": 6961,
        "ok": true,
        "timestamp": 1798546487055
      },
      {
        "operation": "readPageAdminPermissions",
        "stage": "invalid-response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "READ_FAILED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546517506
      },
      {
        "operation": "readPageAdminPermissions",
        "stage": "invalid-response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "READ_FAILED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546518757
      },
      {
        "operation": "eaab",
        "stage": "fetch-exception",
        "ok": false,
        "timestamp": 1798546695211
      },
      {
        "operation": "listPixels",
        "stage": "identity-changed",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "IDENTITY_UNVERIFIED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546695216
      },
      {
        "operation": "listPixels",
        "stage": "identity-changed",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "IDENTITY_UNVERIFIED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546695217
      },
      {
        "operation": "listPixels",
        "stage": "identity-changed",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "IDENTITY_UNVERIFIED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546695217
      },
      {
        "operation": "claimBmPage",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546743081
      },
      {
        "operation": "requestBmPageAccess",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546787881
      },
      {
        "operation": "claimBmPage",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546832532
      },
      {
        "operation": "claimBmPage",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546835945
      },
      {
        "operation": "claimBmPage",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546874345
      },
      {
        "operation": "resolveBmPage",
        "stage": "hop1-missing",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "READ_FAILED",
        "ok": false,
        "throttled": false,
        "timestamp": 1798546900834
      },
      {
        "operation": "claimBmPage",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 200,
        "ok": false,
        "throttled": false,
        "timestamp": 1798546938759
      },
      {
        "operation": "inviteBmMember",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 500,
        "code": 100,
        "ok": false,
        "throttled": false,
        "timestamp": 1798548672943
      },
      {
        "operation": "inviteBmMember",
        "stage": "response",
        "channel": "browser-session",
        "mode": "live",
        "errorCode": "ITEM_FAILED",
        "status": 500,
        "code": 100,
        "ok": false,
        "throttled": false,
        "timestamp": 1798548682477
      }
    ]
  }
}
```

### 2.2 两张真机界面截图的客观事实记录

- **截图 1（BM 管理 → 增加授权）**：
  - 已勾选 1 个未认证管理员 BM（`<BM_ID_1>`）；列表另有两个未认证管理员 BM（`<BM_ID_2>`、`<BM_ID_3>`）。
  - 右侧面板「增加授权」：执行结束（已判定 1/1 项），顶部提示「已重新加入队列」，筛选：全部(1) / 成功(0) / 失败(1) / 待核验(0)。
  - 条目：`<TEST_EMAIL> · 基本权限 (普...`，状态红字「失败」，原因：`平台拒绝了该项操作 (code 100)`，按钮：`刷新`、`重试`。
  - 顶部工具栏：`删除授权` 与 `搜索 BM 名称或 ID` 搜索框文字重叠。
- **截图 2（BM 管理 → 增加资产）**：
  - 选中同一 BM `<BM_ID_1>`。
  - 右侧面板「增加资产」：执行结束（已判定 1/1 项），顶部提示「已完成单条状态回查」，筛选：全部(1) / 成功(0) / 失败(1) / 待核验(0)。
  - 条目：`<PAGE_NAME> (Profile <PROFILE_ID>...`，状态红字「失败」，原因：`写后回查尚未确认该主页归属当前 BM，结果待核验`，最近核验 `2026/12/29 04:22:29`，按钮：`刷新`、`重试`。
  - 顶部工具栏：`删除授权` 与搜索框同样文字重叠。

---

## 三、历史协议迁移与仓库代码全景实查事实（纯事实，无预设建议）

> 以下全部来自对当前工作区代码（`extension/`、`ui-src/`）及备份分支 `audit/v22-snapshot` 的只读核对，严格区分【已证实代码/日志事实】与【未验证事项】。

### 3.1 当前全量 44 项契约 + 评论隐藏的实际协议分布

| 实际底层协议 / 主机 | 数量 | 具体操作 | 代码承载位置 |
| --- | --- | --- | --- |
| Graph REST（`adsmanager-graph.facebook.com`） | 13 项 + 评论隐藏 | 读(10)：`verifyIdentity`、`listPixels`、`listAdAccounts`、`checkShareSource`、`readAssignmentAccount`、`readAssignmentRelation`、`listBusinesses`、`readSelfBusinessUsers`、`listBmAdAccounts`、`listPages`<br>写(3)：`acceptAgreement`、`assignPixel`、`claimBmAdAccount`<br>未入契约：`extension/transports/comment-hide.mjs`（`v25.0`） | `meta-session-transport.mjs`<br>`bm-session-transport.mjs`<br>`bm-ad-account-write-transport.mjs`<br>`pixel-accept-transport.mjs`<br>`page-session-transport.mjs`<br>`transports/comment-hide.mjs` |
| Graph REST（`graph.facebook.com`） | 2 项（其中 1 项混合） | `inviteBmMember`（仅 `EMPLOYEE` 走 `v25.0/{bmId}/business_users`，`ADMIN` 走 BizKit GraphQL `39532083969769717`）；`cancelBmInvite`（`v19.0/{pendingInviteId}` `POST method=delete`） | `bm-graph-member-transport.mjs` |
| BizKit GraphQL（`business.facebook.com/api/graphql/`） | 16 项 | 读：`readShareEvidence`（实际含 SSR HTML 抓页）、`listPendingAgreements`、`listAgreementAssets`、`readAgreementStatus`、`readReceiverPermissions`、`listBmPeopleAndInvites`、`resolveBmPage`（实际含 2 个旧 AJAX Typeahead）、`readPageAdsEligibility`<br>写：`sharePixel`、`inviteBmMember(ADMIN)`、`removeBmMember`（+2 预审查询）、`requestBmAdAccountAccess`、`removeBmAdAccount`、`claimBmPage`、`requestBmPageAccess` | `meta-session-transport.mjs`<br>`bm-session-transport.mjs`<br>`bm-graph-member-transport.mjs`<br>`bm-ad-account-write-transport.mjs`<br>`page-session-transport.mjs` |
| `www` GraphQL（`www.facebook.com/api/graphql/`） | 7 项 | 读：`resolvePageTargetUser`<br>写：`switchPageProfile`、`reauthPagePassword`、`invitePagePersonalAdmin`、`cancelPageAdminInvite`、`removePagePersonalAdmin`、`removePagePartnerBm` | `page-session-transport.mjs`<br>`page-admin-removal-transport.mjs` |
| 2FA 双域 GraphQL | 4 项 | `readTwoStepChallenge`、`listTwoStepMethods`、`sendTwoStepCode`、`validateTwoStepCode` | `two-step-verification.mjs` |
| SSR HTML 预载抓取 | 2 项（+1 隐式） | `readBmInvitation`（`GET /invitation/`）、`readPageAdminPermissions`（`GET /settings/?tab=profile_access`）；另 `readShareEvidence` 第 3 步抓 `/latest/settings/events_dataset_and_pixel` HTML | `bm-session-transport.mjs`<br>`page-session-transport.mjs`<br>`meta-session-transport.mjs` |
| 表单 POST / 本地校验 | 2 项 | `acceptBmInvitation`（表单 POST）、`checkShareTarget`（纯本地校验） | `bm-session-transport.mjs`<br>`meta-session-transport.mjs` |

### 3.2 历史承诺与当前代码落地的客观落差

1. **Graph 迁移并未全面完成，且代码层发生分裂**：
   - `removeBmAdAccount`（M1）、`removeBmMember`（M4）、`inviteBmMember(ADMIN)` 及 3 组 Tier 2 项在历史对话中因缺少可销毁测试资产而暂缓，至今仍走 BizKit GraphQL。
   - `callAdsGraph`（3 份拷贝）、`callBizGraphql`（4 份拷贝）、`readMetaJsonResponse`（4 份拷贝）、`resolveToken`（3 份拷贝）分散在不同文件，行为已漂移：
     - `page-session-transport.mjs:769-900` 的 `callBizGraphql`/`callWwwGraphql` 漏传 `__hs`、`__rev`、`__spin_r`、`__spin_b`、`__spin_t`；
     - `meta-session-transport.mjs:100` 仅对 `sharePixel` 查 `extensions.is_final === false`，其余 3 个 transport 对所有操作检查；
     - `meta-session-transport.mjs:536-545` 在 `verifyIdentity` 中仍残留旧的 `EAAG` 兜底；
     - `session-contracts.json` 混用单数 `fallbackToken`（L19、L161）和复数 `fallbackTokens`，且 `bm-graph-member-transport.mjs:251,342` 强行覆写 `fallbackTokens: []`。
   - `docs/META-PROTOCOL-REFERENCE.md` 至少 3 处与源码不符：`assignPixel` 文档写 `graph.facebook.com/v25.0` 而代码打 `adsmanager-graph.facebook.com/v16.0`；`readPageAdsEligibility` 文档写 `www` GraphQL 而代码打 `business.facebook.com`；文档 §4.4 称 BM/Page 6 处漏接 2FA，实际 BM/Page 已接完，反而是像素域 `meta-session-transport.mjs` 彻底未接入 `challengeVault`。
2. **第 2/3 层 `doc_id` 抗腐烂机制为半成品（未接线且正则有 Bug）**：
   - `extension/transports/docid-self-heal.mjs` 编写了 462 行，但 `executeWithDocIdSelfHeal`、`healDocIdFromBundles`、`isDocIdExpiredError`、`importContractOverrides`、`resetContractOverrides` 在全仓**零调用**；仅 `extension/environment.mjs:174-179` 在启动时读取一个从未被写入的存储键 `meta.workbench.contract-overrides.v1`。
   - `docid-self-heal.mjs:255` 的提取正则 `[^;]*?\be\.exports\s*=\s*["'](\d{6,})["']` 存在两个客观缺陷：遇到 Meta 模块开头必带的 `"use strict";` 会因 `[^;]*?` 直接匹配失败；且写死 `e.exports`，不兼容压缩后的其他变量名（如 `f.exports`）。
   - `extension/manifest.json:21-28` 未声明 `https://static.xx.fbcdn.net/*`。
3. **版本发布与测试现状**：
   - 本地未提交工作区已包含 Chrome 116–125 兼容修复（`extension/storage-access.mjs`、`session-base.mjs` `parseAbsoluteUrl`）和评论隐藏功能（`v2.2.0`），但 GitHub 公开库仍停在 `main@a09be59`（`v2.1.0`）。
   - `docs/comment-moderation-acceptance.md` 明确标注 `v2.2.0` 评论隐藏模块**尚未真机验证**。
   - `v2.1.0` 封版时删除了原协议/传输回归测试套件与 `scripts/check.mjs`（完整备份在 `audit/v22-snapshot` 分支）。

### 3.3 与本次现场直接相关的代码事实

1. **`inviteBmMember`（HTTP 500 + `code 100`）**：
   - 请求定义：`extension/transports/bm-graph-member-transport.mjs:31-98, 201-298` + `session-contracts.json:421-451` + `net-rules.mjs:31`。
   - 实际请求：`POST https://graph.facebook.com/v25.0/{bmId}/business_users`，Form body 仅 `email`、`role=EMPLOYEE`、`access_token={EAAI}`；**不带** `suppress_http_code=1` 和 `locale=en_US`；携带 `credentials: 'include'`；DNR 规则 `1005` 设 `Origin/Referer: https://www.facebook.com`、`Sec-Fetch-Site: same-site`。
   - 与全库其余 4 个 Graph 写操作（`acceptAgreement`、`assignPixel`、`claimBmAdAccount`、`cancelBmInvite`）对比：这是**唯一使用 `EAAI` 做 Graph 写操作**的接口（其余全用 `EAAB`），且 `bm-graph-member-transport.mjs:251` 写死 `fallbackTokens: []`。
   - 错误吞咽：`session-base.mjs:402` 的 `classifyMetaError()` 只读 `error?.summary` / `error?.description_raw`（漏读 Graph REST 的 `error_user_title` / `error_user_msg` / `message`）；`bm-session-transport.mjs:785` 丢弃未在 `contract.errors` 登记的 `error_subcode`。
   - 历史先例：备份分支 `audit/v22-snapshot:.scratch/v2-workbench/wave8-live-diagnosis.md` Probe B 曾在测试 BM 观测到 `code: 4832002` + `api_error_code: 100`（`用户无法加入业务账户`）。
2. **`claimBmPage`（×5）与 `requestBmPageAccess`（×1）HTTP 200 失败无错误码 + `resolveBmPage` `hop1-missing`**：
   - `session-base.mjs:16-20` 的 `DIAGNOSTIC_META_CODES` 仅放行 16 个旧 Graph REST 整数码，未放行 `1675004`、`1675012`、`1675030`、`1357004`、`1357031`、`4832002` 等 GraphQL 错误码，导致 `bm-session-transport.mjs:780-788` 把 6 次报错的 `code` 全部丢弃。
   - 历史先例：备份分支 `wave7-live-diagnosis.md` 曾实抓到 `1675012`（`doc_id` 失效）。
   - `bm-session-transport.mjs:2784, 2823` 的 `resolveBmPage` Hop 1/Hop 2 传 `exclude_owned_pages: 'true'`，导致输入本 BM 已拥有主页时直接报 `hop1-missing`，无法走到 `bm-workbench.mjs:3260` 的跳过逻辑。
   - `batch-queue.mjs:651-656` 的 `recheckItem()` 对已 `failed` 项回查未生效时，保持 `status: 'failed'` 但直接用 `result.reason`（「写后回查尚未确认该主页归属当前 BM，结果待核验」）覆盖原失败原因，造成截图 2 矛盾文案与报错现场丢失。
3. **`listPixels`（`eaab: fetch-exception` + 3 次 `identity-changed`，`pixels: 0`）**：
   - `session-provider.mjs:309-325` 的 `withCache()` 将第 1 个调用方的 `signal` 绑定到共享 `inflight` 请求，并发 3 个 BM 共用该请求，且 `.catch()` 不区分 `AbortError` 一律记 `eaab: fetch-exception` 并返回 `code: 'READ_FAILED'`。
   - `meta-session-transport.mjs:346`（及 `bm`/`page` 同理）的 `resolveToken()` 仅在 `res.code === 'AUTH_MISSING'` 时才尝试 `fallbackToken`，因此 `EAAB` 返 `READ_FAILED` 时不会回退到已获取成功的 `EAAI`。
   - `meta-session-transport.mjs:320-326, 2631-2641` 的 `identityError(signal)` 将 `signal.aborted`（如切页卸载 `PixelManagementView.tsx:167`）直接归类为 `stage: "identity-changed", errorCode: "IDENTITY_UNVERIFIED"`。
4. **`readPageAdminPermissions`（连续 2 次 `invalid-response`）**：
   - `page-session-transport.mjs:1194-1255` 抓 `GET https://www.facebook.com/settings/?tab=profile_access&profile_id=...` 并用 `extractPageAdminPermissionsPreload(text)` 提取 `viewer.actor`。
   - 历史先例：备份分支 `wave6-9d-retro.md` 记录该页面忽略 `&profile_id=` 参数、仅认 `i_user` Cookie；且 `wave7-live-diagnosis.md` 曾记录设置页 302 跳转 `/security/twofactor/reauth/` 壳页返回 HTTP 200 但 0 预载块。本次在自动 `switchPageProfile` 后第 2 次仍返 `invalid-response`，且无 HTTP/URL/结构诊断信息。

### 3.4 全量源码审计额外发现的 9 项客观 Bug（不在最初 5 项内）

| 编号 | 位置（文件 + 行号） | 客观代码事实 |
| --- | --- | --- |
| **Bug A** | `extension/transports/page-admin-removal-transport.mjs:54` + `page-session-transport.mjs:511-518` + `session-base.mjs:16-20` | `removePagePersonalAdmin` 通过 `Number(res.diagnostic?.code) === 1675030` 判定「待对方批准移除」，但 `1675030` 不在 `DIAGNOSTIC_META_CODES` 中已被提前剥离，该分支**永远不可达**。 |
| **Bug B** | `extension/features/bm-workbench.mjs:3022-3036, 3269-3274` + `extension/transports/bm-session-transport.mjs:2696-2722` | `bm_add_page`（`mode: 'request'`）写后回查依赖 `data.accessStatus` 与 `data.hasTargetBmAccess`，但 `handleResolveBmPage` **从未返回这两个字段**，导致申请主页访问权限即使自动获批也必然在回查中落为 `unknown`。 |
| **Bug C** | `extension/environment.mjs:135` + `extension/meta-session-transport.mjs:40-104` | `createMetaSessionTransport` 未传入 `challengeVault: twoStepVault`，且 `readBusinessResponse` 未提取 `encrypted_context`，导致像素域触发 `2136001` 时无法弹出插件内 2FA 验证窗。 |
| **Bug D** | `extension/features/bm-add-ad-account.mjs:430-434` + `extension/batch-queue.mjs:637-639` | `resume(bmId)` 调用 `queue.resume()` 未传 `batchId`，`batches.get(undefined)` 直接返回，暂停恢复按钮彻底无效。 |
| **Bug E** | `extension/transports/bm-session-transport.mjs:3275-3278` + `extension/session-provider.mjs:222-227` | BM 传输层 `onAuthFailure` 传入 `bmId` 调用 `invalidate(accountId, bmId)`，而 `invalidate` 有 `bmId` 时仅清 `eaag`/`biz`/`dtsg:{uid}:{bmId}` 即 `return`，导致失效的账号级 `web:{uid}`（`EAAI`）和 `eaab:{uid}`（`EAAB`）残留缓存最长 10 分钟。 |
| **Bug F** | `ui-src/src/components/BmManagementView.tsx:473-585` & `PageManagementView.tsx:494, 521` | 本地未提交改动已修复 `PixelManagementView.tsx` 顶栏折行，半修了 `PageManagementView.tsx`（按钮组缺 `flex-wrap`、右侧区缺 `ml-auto`/`min-w-0`），唯独漏改 `BmManagementView.tsx`（仍为固定 `h-[52px]` 无换行，右侧分栏展开必重叠）。 |
| **Bug G** | `extension/background.mjs:6` + `extension/transports/comment-hide.mjs:36-62` | `background.mjs` 的 `syncNetRules()` 未 `await`，Service Worker 被 alarm 唤醒执行评论隐藏前未 `await ensureMetaNetRules()`，存在 DNR 请求头规则未就绪竞态。 |
| **Bug H** | `extension/meta-session-transport.mjs:1825` + `extension/transports/pixel-accept-transport.mjs:120-130` | `listPendingAgreements` 将 `agreementId` 赋值为像素 ID `p1`，而 `acceptAgreement` 直接向 `POST adsmanager-graph.facebook.com/v16.0/{agreementId}` 提交 `request_status=APPROVE`（需核实真机协议是否确实接受像素 ID 作为端点）。 |
| **Bug I** | `extension/meta-session-transport.mjs:1214` + `extension/session-diagnostics.mjs:53-57` & `page-session-transport.mjs:1966-2030` | `readShareEvidence` 上报的 `stage: "incomplete:scripts=..."` 因含 `:`/`=` 被 `sanitizeStage` 静默丢弃；`page-session-transport.mjs` 残留 65 行已被覆盖的重复函数 `handleRemovePagePersonalAdmin`。 |

### 3.5 当前代码中客观存在的死代码与重型防御清单（供评估是否做减法）

1. **Official Graph 双通道相关代码（全仓 UI 零调用）**：`extension/graph-transport.mjs`（90 行）、`extension/runtime-config.mjs`（127 行大部分）、`extension/config/live-reads.json`、`live-writes.json`、`contract-adapter.mjs:17-39, 480-496`。
2. **传输层未启用死分支**：`bm-session-transport.mjs` 的 `listBmPeopleAndInvites` SSR 分支（L1500–1565）、`acceptBmInvitation` `b-graph` 分支（L2152–2240）、`removeBmMember` Graph DELETE 分支（L2450–2476）、`removeBmAdAccount` Graph DELETE 分支（L2527–2556）；`bm-graph-member-transport.mjs:305-332` 的 `cancelBmInvite` GraphQL 分支；`session-contracts.json:534-538` 从未调用的 `roleTasks`。
3. **重复校验与重型约束**：单次 `inviteBmMember` 执行 3 次 `c_user` 核验；单次 GraphQL 调用执行 2 次 `verifyScopeAndGate`；`DIAGNOSTIC_META_CODES` 严格 16 码白名单导致排障与正常分支受损；`live` 模式仍默认加载全部 `*-fixtures.mjs`。
4. **关于 `doc_id` 热加载的客观基础条件**：`session-provider.mjs:62-66` 已在抓取 Meta 网页壳时提取 `__rev` / `__spin_r`；`extension/environment.mjs:174-179` 仅在 `verifyIdentity` 时调用 `setOverrides()` 一次。

---

### 3.6 Codex 补充审查发现的 5 项重要问题（原样保留 + 源码二次核实）

> 以下 5 项由 Codex 独立离线审查补充提出，本仓库已逐条核对源码，**5 项事实全部属实**。遵循 [`agent.md`](../agent.md) 第一条与第四条，**Codex 提出的改进建议不直接等同于用户授权**，其中涉及业务边界与界面展示口径的项已单列为待用户确认事项。

#### Codex 问题一：单条重试可能导致暂停的整个批次继续执行（高｜源码已核实）
- **Codex 原文**：
  > 假设你有一个包含两项邀请的批次。
  > 1. 第一项正在发送。
  > 2. 你点击暂停。
  > 3. 第一项返回失败。
  > 4. 你只想重试第一项。
  > 我使用现有队列代码进行模拟，得到的实际提交顺序为：
  > 第一次提交 → 第一项
  > 单条重试 → 第一项
  > 自动继续 → 第二项
  > 原因是单条重试直接把整个批次改回了运行状态。
  > 见 `extension/batch-queue.mjs` 第 719–748 行。
  > 如果后续加入自动补发机制，这个问题会进一步放大。
- **源码二次核实**：属实。`extension/batch-queue.mjs:733-747` 的 `retryFailedItem()` 将目标项置为 `queued` 后，无条件把 `batch.status` 改为 `'running'` 并调用 `schedule()`，导致同批原本因暂停而冻结的其他 `queued` 项被一并自动继续派发。

#### Codex 问题二：重试已经成功，旧的刷新结果却能把它改回失败（高｜源码已核实）
- **Codex 原文**：
  > 原操作失败 → 点击刷新，回查尚未返回 → 点击重试 → 新操作成功 → 之前的回查结果返回 → 成功状态被重新覆盖成失败。
  > 当前两个操作面板在刷新时禁用了刷新按钮，但仍允许点击重试，底层队列也没有充分隔离两次操作结果。
  > 这比截图中失败原因被覆盖的问题更加严重。
- **源码二次核实**：属实。
  - 底层：`extension/batch-queue.mjs:685-717` 的 `recheckItem()` 在 `await invoke(check, ...)` 前快照 `wasFailed = item.status === 'failed'`，未做条目版本/代次校验或互斥锁；旧回查晚返回时，`if (wasFailed && result.kind !== 'success' ...)` 直接把已重试成功的 `item.status` 覆写回 `'failed'`。
  - 前端：`ui-src/src/components/inspector/InlineExecutionPanel.tsx:464-486` 与 `TaskQueuePanel.tsx` 在单条刷新 `isBusy` 期间仅禁用「刷新」按钮，未禁用「重试」按钮。

#### Codex 问题三：旧批次重试可能绕过跨批次防重复（源码已核实）
- **Codex 原文**：
  > 当一个旧批次失败后，你又针对相同目标创建一个新批次，新批次处于结果待核验状态。
  > 此时返回旧批次点击重试，现有代码仍然允许再次提交。
  > 新建批次时已有的防重复判断，没有完整复用到单条重试中。
- **源码二次核实**：属实。`extension/batch-queue.mjs:592` 的 `start()` 调用了 `checkOverlap(confirmed)`（内部走 `pendingReason` / `pendingReasonByKey`），但 `batch-queue.mjs:719-748` 的 `retryFailedItem()` 完全未做跨批次冲突检查。

#### Codex 问题四：广告账户列表读取失败或分页不完整，仍然可以进入确认认领（高｜源码已核实）
- **Codex 原文**：
  > 我分别模拟了三种情况：
  > - 广告账户列表读取失败 → 允许确认认领
  > - 广告账户列表分页不完整 → 允许确认认领
  > - 已存在共享账户，但无法确认权限级别 → 直接跳过新的权限申请
  > 对应 `extension/features/bm-add-ad-account.mjs` 第 343 行。
  > 普通查询失败可以允许用户重新读取，但涉及资产归属变更的操作，至少应让操作者明确知道当前是否完成了必要核对。
- **源码二次核实**：属实。`extension/features/bm-add-ad-account.mjs:341-365` 在执行 `listBmAdAccounts` 后仅判断 `if (listRes.ok && Array.isArray(listRes.data?.items))` 填充 `existingIds`，完全忽略 `!listRes.ok` 与 `listRes.data?.complete === false`，仍返回 `ok: true, canConfirm: sendCount > 0`；且 `mode === 'request'` 时仅凭 `Boolean(existing)` 直接跳过，未区分现有权限级别。

#### Codex 问题五：插件的成功统计把跳过项并入「成功」，可能产生误解（源码已核实｜分类口径待用户确认）
- **Codex 原文**：
  > 现有操作面板中：`if (filter === 'success') return row.status === 'success' || row.status === 'skipped';`（见 `ui-src/src/components/inspector/InlineExecutionPanel.tsx` 第 73 行）。
  > 这导致所有跳过项都被统计进成功分类。而跳过的原因可能包括：已经具备权限、已经存在待处理邀请、权限暂时无法核实、原批次仍在处理中、目标广告账户不可操作。这些情况的业务意义完全不同。
  > Codex 建议至少明确区分以下五类结果：
  > - `已生效`（已经核实最终业务结果）
  > - `已提交`（等待对方接受或平台审批）
  > - `已跳过`（本次无需提交或不满足提交条件）
  > - `待核验`（暂时无法确认实际结果）
  > - `失败`（已明确确认操作失败）
- **源码二次核实**：属实，`InlineExecutionPanel.tsx:73` 确实将 `skipped` 并入了 `success` 筛选与计数。具体最终采用几类状态及文案口径属于产品行为决策，须由用户确认后再实现。

---

## 四、交由 Codex 独立评估并给出建议的开放问题（不预设答案）

请基于**纯本地个人日常工具、拒绝过度防御、优先解决真实可用性痛点**的原则，对以下问题独立给出你的架构判断与改造建议：

1. **整体架构做减法**：作为一个纯本地个人 Chrome 扩展，当前 4 套平行传输层拷贝、Official Graph 死通道、16 码诊断白名单、多层重复门禁中，哪些应该直接删减合并，最小可长期维护的底层结构应该长什么样？
2. **`inviteBmMember` 快捷接口优化**：面对 `POST graph.facebook.com/v25.0/{bmId}/business_users`（`EAAI`）报 HTTP 500 `code 100`，且用户明确不接受「失败去原生后台」和「退回弹 2FA 的网页接口」，应如何设计取证与快捷接口本身（Token / Host / Version / Params / Headers）的排查与优化路径？
3. **打开插件时的热加载与无感更新**：针对用户希望“每次打开插件加载时做到热加载自动补发，确保无感更新”，在纯本地无服务端前提下，从工程复杂度、启动耗时、风控特征与命中率权衡，应如何设计最简单可靠的 `doc_id` 刷新与补发机制？
4. **全量 Graph 迁移与历史遗漏收口**：当前 44 项操作及上述 9 项隐藏 Bug（含 `claimBmPage`、`requestBmPageAccess`、`listPixels`、`readPageAdminPermissions`、Bug A–I），你建议按怎样的最小闭环优先级分批修复与真机验证？哪些操作值得继续迁 Graph、哪些不值得折腾？
5. **诚实标注不确定项**：请明确区分哪些改造可以直接编码验证，哪些必须先做最小真机抓包取证后才能拍板，以及哪些需要再次向用户确认业务边界（遵守 [`agent.md`](../agent.md)）。
