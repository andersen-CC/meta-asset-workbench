import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { openBatchQueue } from '../extension/batch-queue.mjs';
import { createBmWorkbench } from '../extension/features/bm-workbench.mjs';
import { createPageWorkbench } from '../extension/features/page-workbench.mjs';
import { createOpsQueueAggregator } from '../extension/ui/ops-drawer.mjs';

const bmId = '22';
const context = { mode: 'fixture', accountId: '11', bmId, businesses: [{ id: bmId, name: 'Test' }] };
const failure = { kind: 'item-error', reason: '平台拒绝了该项操作（code 100/1752206）' };
const success = { kind: 'success' };
const unknown = { kind: 'unknown', reason: '结果待核验' };

function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
}

function openQueue(t, options) {
  const queue = openBatchQueue({
    context, storage: memoryStorage(), kind: 'bm_invite', delayRange: [0, 0], ...options
  });
  t.after(queue.close);
  return queue;
}

test('暂停中失败的单项重试结束后保留暂停原因，手动恢复才派发第二项', async t => {
  const calls = [];
  const queue = openQueue(t, {
    submit({ itemKey }) {
      calls.push(itemKey);
      return calls.length === 1 ? failure : success;
    }
  });
  const id = queue.start([{ itemKey: 'a' }, { itemKey: 'b' }]);
  queue.pause(id, '等待操作员确认');
  await settle();
  assert.equal(queue.retryFailedItem(id, 'a').ok, true);
  await settle();
  const [batch] = queue.snapshot().batches;
  assert.deepEqual(calls, ['a', 'a']);
  assert.equal(batch.status, 'paused');
  assert.equal(batch.reason, '等待操作员确认');
  assert.deepEqual(batch.items.map(row => row.status), ['success', 'queued']);
  queue.resume(id);
  await settle();
  assert.deepEqual(calls, ['a', 'a', 'b']);
  assert.equal(queue.snapshot().batches[0].status, 'finished');
});

test('单条重试被提交前核对跳过时也不派发后续项', async t => {
  let first = true;
  const queue = openQueue(t, {
    beforeSubmit: () => first ? { ok: true } : { ok: true, skipReason: '已存在' },
    submit: () => failure
  });
  const id = queue.start([{ itemKey: 'a' }, { itemKey: 'b' }]);
  queue.pause(id);
  await settle();
  first = false;
  queue.retryFailedItem(id, 'a');
  await settle();
  const [batch] = queue.snapshot().batches;
  assert.equal(batch.status, 'paused');
  assert.deepEqual(batch.items.map(row => row.status), ['skipped', 'queued']);
});

test('单条重试收到平台暂停时保留平台原因', async t => {
  const results = [failure, { kind: 'global-error', reason: '平台要求暂停' }];
  const queue = openQueue(t, { submit: () => results.shift() });
  const id = queue.start([{ itemKey: 'a' }, { itemKey: 'b' }]);
  queue.pause(id);
  await settle();
  queue.retryFailedItem(id, 'a');
  await settle();
  const [batch] = queue.snapshot().batches;
  assert.equal(batch.status, 'paused');
  assert.equal(batch.reason, '平台要求暂停');
  assert.equal(batch.platformPaused, true);
  assert.deepEqual(batch.items.map(row => row.status), ['unknown', 'queued']);
});

test('单条重试期间明确恢复整批时继续执行排队项', async t => {
  const results = [failure, success, success];
  const queue = openQueue(t, { submit: () => results.shift() });
  const id = queue.start([{ itemKey: 'a' }, { itemKey: 'b' }]);
  queue.pause(id);
  await settle();
  queue.retryFailedItem(id, 'a');
  queue.resume(id);
  await settle();
  const [batch] = queue.snapshot().batches;
  assert.equal(batch.status, 'finished');
  assert.deepEqual(batch.items.map(row => row.status), ['success', 'success']);
});

test('重试成功后慢回查失效，既不覆盖结果也不触发保存通知', async t => {
  const slow = Promise.withResolvers();
  const results = [failure, success];
  const queue = openQueue(t, { submit: () => results.shift(), check: () => slow.promise });
  const id = queue.start([{ itemKey: 'a' }]);
  await settle();
  const pending = queue.recheckItem(id, 'a');
  assert.equal(queue.retryFailedItem(id, 'a').ok, true);
  await settle();
  assert.equal(queue.snapshot().batches[0].items[0].status, 'success');
  let saves = 0;
  queue.subscribe(() => saves++);
  slow.resolve(unknown);
  assert.deepEqual(await pending, { ok: false, stale: true, reason: '该项状态已更新，已忽略过期回查结果' });
  assert.equal(saves, 0);
  assert.equal(queue.snapshot().batches[0].items[0].status, 'success');
});

test('重试派发后才开始的回查也不能覆盖刚完成的写入', async t => {
  const slow = Promise.withResolvers();
  const results = [failure, success];
  const queue = openQueue(t, { submit: () => results.shift(), check: () => slow.promise });
  const id = queue.start([{ itemKey: 'a' }]);
  await settle();
  queue.retryFailedItem(id, 'a');
  const pending = queue.recheckItem(id, 'a');
  await settle();
  slow.resolve(unknown);
  assert.equal((await pending).stale, true);
  assert.equal(queue.snapshot().batches[0].items[0].status, 'success');
});

for (const [kind, row, key] of [
  ['share', { pixelId: '33', targetId: '44' }, '33.44'],
  ['bm_invite', { itemKey: 'a' }, 'a']
]) {
  test(kind + ' 新批次同目标待核验时拒绝旧批次重试', async t => {
    const results = [failure, unknown];
    const queue = openQueue(t, { kind, submit: () => results.shift() });
    const id = queue.start([row]);
    await settle();
    queue.start([row]);
    await settle();
    assert.equal(queue.snapshot().batches[1].items[0].status, 'unknown');
    const retry = queue.retryFailedItem(id, key);
    assert.equal(retry.ok, false);
    assert.match(retry.reason, /待核验/);
    assert.equal(queue.snapshot().batches[0].items[0].status, 'failed');
  });
}

test('失败项刷新未生效时仅更新核验时间并保留原始错误及子码', async t => {
  const queue = openQueue(t, {
    submit: () => failure, check: () => unknown, clock: { now: () => 1234, clearTimeout, setTimeout }
  });
  const id = queue.start([{ itemKey: 'a' }]);
  await settle();
  const { item } = await queue.recheckItem(id, 'a');
  assert.equal(item.status, 'failed');
  assert.equal(item.reason, '平台拒绝了该项操作（code 100/1752206）');
  assert.equal(item.checkedAt, 1234);
});

test('操作抽屉保留已提交与已生效标记，待核验清除标记，重新确认后恢复已生效', async t => {
  const queue = openQueue(t, {
    submit: row => ({ kind: 'success', submitted: row.itemKey === 'a' }),
    check: () => unknown
  });
  const ops = createOpsQueueAggregator();
  ops.setScope(context);
  ops.registerQueue({ context, kind: 'bm_invite', queue });
  const id = queue.start([{ itemKey: 'a' }, { itemKey: 'b' }]);
  await settle();
  const snapshot = ops.snapshot();
  assert.deepEqual(snapshot.entries[0].batch.items.map(row => row.subStatus), ['submitted', 'applied']);
  assert.equal(snapshot.counts.completed, 1);
  await queue.recheckItem(id, 'a');
  assert.equal(queue.snapshot().batches[0].items[0].subStatus, undefined);
  queue.markRetriggerResolved(id, 'a');
  assert.equal(queue.snapshot().batches[0].items[0].subStatus, 'applied');
  queue.markRetriggerSubmitted(id, 'a');
  assert.equal(queue.snapshot().batches[0].items[0].subStatus, undefined);
});

function workbench(t, execute) {
  const opsQueue = createOpsQueueAggregator();
  opsQueue.setScope(context);
  const session = new AbortController();
  t.after(() => session.abort());
  const bm = createBmWorkbench({
    context, opsQueue, sessionSignal: session.signal, storage: memoryStorage(),
    adapter: { availability: () => ({ ok: true }), execute }
  });
  return { bm, opsQueue };
}

for (const [list, warning] of [
  [{ ok: false, code: 'READ_FAILED' }, /读取失败/],
  [{ ok: true, data: { items: [], complete: false } }, /分页未完整/]
]) {
  test('广告账户列表' + warning.source + '时提示风险并允许手动确认', async t => {
    const { bm } = workbench(t, () => list);
    const plan = await bm.reviewBmAddAdAccounts({ bmId, rawInput: '33' });
    assert.equal(plan.listCheckIncomplete, true);
    assert.match(plan.listWarning, warning);
    assert.equal(plan.canConfirm, true);
  });
}

test('申请广告账户不跳过权限未核实的共享账户，跳过自有账户', async t => {
  const { bm } = workbench(t, () => ({ ok: true, data: { complete: true, items: [
    { adAccountId: '33', ownership: 'client' }, { adAccountId: '44', ownership: 'owned' }
  ] } }));
  const plan = await bm.reviewBmAddAdAccounts({ bmId, mode: 'request', rawInput: '33 act_44' });
  assert.deepEqual(plan.rows.map(row => row.status), ['ready', 'skipped']);
  assert.equal(plan.rows[0].existingSharedUnverified, true);
  assert.match(plan.rows[0].reason, /权限级别未核实/);
  assert.equal(plan.sendCount, 1);
  assert.equal(plan.listCheckIncomplete, false);
  assert.equal(plan.listWarning, '');
});

test('广告账户可指定批次恢复，省略批次 ID 时恢复其余所有暂停批次', async t => {
  const { bm, opsQueue } = workbench(t, () => ({ ok: true, data: { items: [] } }));
  const plan = await bm.reviewBmAddAdAccounts({ bmId, rawInput: '33' });
  const { batchId } = bm.confirmBmAddAdAccounts(plan);
  const active = opsQueue.snapshot().entries[0].queue;
  active.pause(batchId);
  await settle();
  for (const adAccountId of ['44', '55']) {
    const next = await bm.reviewBmAddAdAccounts({ bmId, rawInput: adAccountId });
    active.pause(bm.confirmBmAddAdAccounts(next).batchId);
  }
  const statuses = () => active.snapshot().batches.map(batch => batch.status);
  assert.deepEqual(statuses(), ['paused', 'paused', 'paused']);
  const second = active.snapshot().batches[1].id;
  await bm.resumeBmAddAdAccounts(bmId, second);
  assert.deepEqual(statuses(), ['paused', 'running', 'paused']);
  await bm.resumeBmAddAdAccounts(bmId);
  assert.ok(statuses().every(status => status !== 'paused'));
});

test('广告账户申请收到 requested 回执时标为已提交', async t => {
  const items = [];
  const { bm, opsQueue } = workbench(t, op => op === 'requestBmAdAccountAccess'
    ? { ok: true, data: { acknowledged: true, outcome: 'requested' } }
    : { ok: true, data: { complete: true, items } });
  bm.confirmBmAddAdAccounts(await bm.reviewBmAddAdAccounts({ bmId, rawInput: '33' }));
  await settle();
  const [{ queue, batch }] = opsQueue.snapshot().entries;
  const [item] = batch.items;
  assert.equal(item.status, 'success');
  assert.equal(item.subStatus, 'submitted');
  assert.equal((await queue.recheckItem(batch.id, item.itemKey)).item.subStatus, 'submitted');
  items.push({ adAccountId: '33', ownership: 'client', outcome: 'requested' });
  assert.equal((await queue.recheckItem(batch.id, item.itemKey)).item.subStatus, 'submitted');
  items[0].outcome = 'approved';
  assert.equal((await queue.recheckItem(batch.id, item.itemKey)).item.subStatus, 'applied');
});

test('共享账户原有访问记录不能证明新权限申请已生效', async t => {
  const { bm, opsQueue } = workbench(t, op => op === 'requestBmAdAccountAccess'
    ? { ok: true, data: { acknowledged: true, outcome: 'requested' } }
    : { ok: true, data: { complete: true, items: [{ adAccountId: '33', ownership: 'client' }] } });
  const plan = await bm.reviewBmAddAdAccounts({ bmId, rawInput: '33', accessLevel: 'full' });
  const { batchId } = bm.confirmBmAddAdAccounts(plan);
  await settle();
  const [{ queue }] = opsQueue.snapshot().entries;
  const { item } = await queue.recheckItem(batchId, plan.rows[0].itemKey);
  assert.equal(item.subStatus, 'submitted');
});

test('BM 邀请待完整性审核和待接受均为已提交', async t => {
  const email = 'test@example.com';
  const items = [];
  const { bm, opsQueue } = workbench(t, op => op === 'inviteBmMember'
    ? { ok: true, data: { outcome: 'pending_integrity_review' } }
    : { ok: true, data: { complete: true, page_info: { has_next_page: false }, items } });
  bm.confirmBmInvite(await bm.reviewBmInvite({ bmIds: [bmId], emailsText: email }));
  await settle();
  const [{ queue, batch }] = opsQueue.snapshot().entries;
  assert.equal(batch.items[0].subStatus, 'submitted');
  items.push({ email, kind: 'invite', roleRequestStatus: 'PENDING' });
  const { item } = await queue.recheckItem(batch.id, batch.items[0].itemKey);
  assert.equal(item.subStatus, 'submitted');
});

test('主页移除个人管理员待审批时透出已提交标记', async () => {
  const page = createPageWorkbench({
    context, storage: memoryStorage(),
    adapter: {
      availability: () => ({ ok: true }),
      execute: op => ({ ok: true, data: { pendingApproval: op === 'removePagePersonalAdmin' } })
    }
  });
  const result = await page.removePagePersonalAdmin({ profileId: '33', admin: { userId: '44' } });
  assert.equal(result.pendingApproval, true);
  assert.equal(result.submitted, true);
});

test('申请主页回查区分待批、已获批、已有访问和已归属，保留双 ID 校验', async t => {
  let evidence = { accessStatus: 'pending_approval' };
  const { bm, opsQueue } = workbench(t, (op, input) => op === 'requestBmPageAccess'
    ? { ok: true, data: { outcome: 'pending_approval' } }
    : { ok: true, data: {
        dualIdVerified: true, profileId: '123456789', pageInternalId: '987654321',
        variant: 'LEGACY_PAGE', ...(input.readback ? evidence : {})
      } });
  const plan = await bm.reviewBmAddPages({ bmId, mode: 'request', rawInput: '123456789' });
  const { batchId } = bm.confirmBmAddPages(plan);
  await settle();
  const [{ queue, batch }] = opsQueue.snapshot().entries;
  assert.equal(batch.items[0].subStatus, 'submitted');
  for (const [fields, expected] of [
    [{ accessStatus: 'pending_approval' }, 'submitted'],
    [{ pendingRequest: true }, 'submitted'],
    [{ accessStatus: 'approved' }, 'applied'],
    [{ hasTargetBmAccess: true }, 'applied'],
    [{ ownerBusiness: { id: bmId } }, 'applied'],
    [{ profileId: '999', accessStatus: 'approved' }, undefined]
  ]) {
    evidence = fields;
    const { item } = await queue.recheckItem(batchId, plan.rows[0].itemKey);
    assert.equal(item.subStatus, expected);
  }
});

test('单项重试在 beforeSubmit 失败后不会残留 singleRetryKey 锁死后续重试', async t => {
  let failGate = false;
  let attempts = 0;
  const queue = openBatchQueue({
    context, kind: 'bm_invite', storage: memoryStorage(), locks: null, delayRange: [0, 0],
    beforeSubmit: () => (failGate ? { ok: false, message: '前置门禁临时失败' } : { ok: true }),
    submit: async () => {
      attempts += 1;
      if (attempts === 1) return { kind: 'item-error', reason: '首次失败' };
      return { kind: 'success', reason: '重试成功' };
    },
    check: async () => ({ kind: 'unknown', checked: true })
  });
  t.after(() => queue.close());
  await queue.ready;
  const batchId = queue.start([
    { itemKey: 'a', email: 'a@example.com' },
    { itemKey: 'b', email: 'b@example.com' }
  ]);
  queue.pause(batchId, '手动暂停');
  await settle();
  const snap1 = queue.snapshot().batches.find(b => b.id === batchId);
  assert.equal(snap1.items[0].status, 'failed');
  assert.equal(snap1.status, 'paused');

  // Trigger single retry while beforeSubmit fails -> batch re-pauses without leaking singleRetryKey
  failGate = true;
  assert.equal(queue.retryFailedItem(batchId, 'a').ok, true);
  await settle();
  const snap2 = queue.snapshot().batches.find(b => b.id === batchId);
  assert.equal(snap2.status, 'paused');
  assert.equal(snap2.singleRetryKey, undefined);

  // Subsequent manual resume or retry is NOT deadlocked
  failGate = false;
  queue.resume(batchId);
  await settle();
  const snap3 = queue.snapshot().batches.find(b => b.id === batchId);
  assert.equal(snap3.items[0].status, 'success');
});

test('已有共享广告账户申请失败后点刷新不会误判为已生效', async t => {
  const { bm, opsQueue } = workbench(t, op => op === 'requestBmAdAccountAccess'
    ? { ok: false, code: 'ITEM_FAILED', message: '权限申请被拒（code 100）' }
    : { ok: true, data: { complete: true, items: [{ adAccountId: '33', ownership: 'client' }] } });
  const plan = await bm.reviewBmAddAdAccounts({ bmId, rawInput: '33', accessLevel: 'full' });
  const { batchId } = bm.confirmBmAddAdAccounts(plan);
  await settle();
  const [{ queue, batch }] = opsQueue.snapshot().entries;
  assert.equal(batch.items[0].status, 'failed');
  const rechecked = await queue.recheckItem(batchId, plan.rows[0].itemKey);
  assert.equal(rechecked.ok, true);
  assert.equal(rechecked.item.status, 'failed');
  assert.equal(rechecked.item.reason, '权限申请被拒（code 100）');
});

test('像素分享待 B 接受在回查中标记为 submitted，获批后转为 applied', async t => {
  const { openShareWorkbench } = await import('../extension/features/share-workbench.mjs');
  let state = 'missing';
  const shareCtx = { mode: 'live', accountId: '100', bmId: '200', role: 'A' };
  const wb = openShareWorkbench({
    context: shareCtx,
    storage: memoryStorage(),
    locks: null,
    adapter: {
      availability: () => ({ ok: true }),
      execute: async (op) => {
        if (op === 'sharePixel') {
          state = 'pending';
          return { ok: true, data: { sourceBmId: '200', targetBmId: '300', pixelId: '900', acknowledged: true, outcome: 'direct' } };
        }
        if (op === 'readShareEvidence') {
          return {
            ok: true,
            data: {
              sourceBmId: '200',
              targetBmId: '300',
              pixelId: '900',
              permissions: state === 'granted' ? { advertise: true, analyzeEvents: true } : { advertise: false, analyzeEvents: false },
              pendingAgreement: state === 'pending'
                ? { sourceBmId: '200', targetBmId: '300', agreementId: '777', status: 'pending', pixelIds: ['900'] }
                : null
            }
          };
        }
        return { ok: true, data: { items: [] } };
      }
    }
  });
  t.after(() => wb.queue.close());
  await wb.queue.ready;
  const id = wb.queue.start([{ pixelId: '900', targetId: '300', status: 'queued' }]);
  // Wait for share submission + check (note: share queue delayRange is [2000,5000] only after first item, first item dispatches immediately)
  await settle();
  const [batch1] = wb.queue.snapshot().batches;
  assert.equal(batch1.items[0].status, 'success');
  assert.equal(batch1.items[0].subStatus, 'submitted');

  state = 'granted';
  const r2 = await wb.queue.recheckItem(id, '900.300');
  assert.equal(r2.ok, true);
  assert.equal(r2.item.status, 'success');
  assert.equal(r2.item.subStatus, 'applied');
});
