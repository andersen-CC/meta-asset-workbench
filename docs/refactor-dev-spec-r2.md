# 第二轮线上实测问题修复规格（Round 2 Dev Spec）

> 基于 Test-A Chrome 真实环境实测与抓包结果整理，严格遵循 `agent.md` 原则（最小改动、根因修复、不引入无必要复杂度、不改动未经要求的功能）。

## 范围总览（4 项已确认修复）

| 编号 | 模块 | 实测根因 | 修复要求 |
|---|---|---|---|
| **R2-1** | `readPageAdminPermissions`（公共主页管理员名册） | ① `fetch` 缺少 `Accept: text/html,...` 导航头，Meta 返回 913KB 无 SSR 预载壳页（补齐后实测返回 1.19MB 完整数据含 3 名管理员）；② 真实 Profile+ 预载中 `actor.id` 为公开 Profile ID（`<PUBLIC_PROFILE_ID>`），`actor.profile_business_id` 与 `delegate_page.pageID` 均为内部 Page ID（`<INTERNAL_PAGE_ID>`），原代码拿 `input.profileId` 比对 `actor.profile_business_id` 导致误判 `scope-mismatch` | ① 请求头补齐 `Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8`；② 当 `profile_business_id === delegate_page.pageID` 且 `actor.id` 为不同数字 ID 时，以 `actor.id` 作为公开 `profileId` 完成双轨互证（保留原有旧 fixture 形态与 fail-closed 缺失/不匹配校验） |
| **R2-2** | `inviteBmMember` `415/2859009` 错误提示 | 实测 `EAAI` 与 `EAAB` 均返回 HTTP 500、`code: 415, error_subcode: 2859009`（`Two-Factor Authentication Required`），目标 BM 要求当前 FB 账号开启 2FA | 在 `session-contracts.json`（`writes.inviteBmMember.errors`）与 `session-base.mjs`（`DIAGNOSTIC_META_CODES` + `classifyMetaError`）明确映射 `415/2859009`（及 `415`）为 `ITEM_FAILED` 清晰中文提示，告知用户目标 BM 要求账号开启 2FA；诊断日志保留 `code: 415` 与 `subcode: 2859009` |
| **R2-3** | `doc_id` 失效 404 探测与启动预热清理 | 实测 `/ajax/bootloader-endpoint/?modules=..._facebookRelayOperation&__a=1` 在 `business.facebook.com` 与 `www.facebook.com` 均返回 404；`verifyIdentity` 每次启动触发 `prewarmContracts` 发起无效 404 及 302 重定向请求 | ① 移除 `docid-self-heal.mjs` 中已失效的 `/ajax/bootloader-endpoint/` 请求；`discoverDocIdBundleUrls` 直接拉取 `origin + routePath`（带 `Accept: text/html,...` 与 `redirect: 'follow'`），若重定向至异源或登录/2FA 重验页（`/login`, `/checkpoint`, `/security/twofactor`, `/reauth`）则平滑 fail-closed 返回 `READ_FAILED` 不抛异常；② 移除 `environment.mjs` 中 `verifyIdentity` 的主动后台 `prewarmContracts` 扫描（保留启动时热加载 `chrome.storage.local` 契约覆盖 `readContractOverrides` -> `setOverrides`，以及 `1675004`/`1675012` 按需触发的自愈能力） |
| **R2-4A** | `loadPageAdminRoster` 2FA 暂停期误导报错 | 当存在 2FA 熔断暂停或运行中的主页授权批次时，读取管理员列表不应切走 `i_user` 破坏验证上下文，也不应把阻断结果表现为误导性的「未能解析服务端预载数据」 | `page-workbench.mjs` 的 `loadPageAdminRoster` 在需要自动 `switchPageProfile` 前检查 `hasRunningOrChallengePausedAuthBatch()`：若存在待完成 2FA 安全验证的主页授权批次，禁止切换并返回清晰 `SECURITY_CHALLENGE` 中文提示；若存在运行中批次，禁止切换并返回清晰 `READ_FAILED` 中文提示 |
| **R2-4B** | 接收方 BM 待接受像素协议识别 | 实测两条已分享但接收方 BM 尚未接受的像素，在 `BizKitSettingsBusinessAssetsListPaginationQuery` 中返回 `relationshipToBusiness: "NONE"`（`viewer_permission_request_status: "GRANTED"`），且 `BizKitSettingsPendingAssetNoticeQuery` 正面返回 `data.asset`（含源 BM `owningBusiness`）；原代码硬过滤 `relationshipToBusiness === 'AGENCY' && viewerPermissionRequestStatus !== 'GRANTED'` 导致 `listPendingAgreements` 返回 0、`readAgreementStatus` 误报非代理关系 | ① `listPendingAgreements` 将 `row.relationshipToBusiness === 'NONE'` 也纳入待核验候选，并继续严格通过 `verifyPendingAssetNotice`（正面返回非空 `asset` 且 `ownerId !== bmId`）+ `verifyDatasetBanner` 双重互证；② `resolveSingleAssetAgreement` 允许 `AGENCY` 或 `NONE`，仅当 `AGENCY && GRANTED` 判定 `accepted`，`NONE` 走 `verifyPendingAssetNotice` 正面核实为 `pending`；③ `readReceiverPermissions` 保持严格 fail-closed（`NONE` 仍判定未具备投放权限） |

## 并行开发分工（文件严格互斥）

- **Worker R2-A**：`extension/transports/page-session-transport.mjs`、`extension/features/page-workbench.mjs`、`tests/transports-bm-page.test.mjs`
- **Worker R2-B**：`extension/config/session-contracts.json`、`extension/transports/session-base.mjs`、`extension/meta-session-transport.mjs`、`tests/session-and-errors.test.mjs`、`tests/transports-pixel.test.mjs`
- **Worker R2-C**：`extension/transports/docid-self-heal.mjs`、`extension/environment.mjs`、`tests/docid-self-heal.test.mjs`
