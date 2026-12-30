import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as base from '../extension/transports/session-base.mjs';
import { clearDiagnostics, getDiagnosticEvents, logLiveWarning } from '../extension/session-diagnostics.mjs';
import { createSessionProvider } from '../extension/session-provider.mjs';

test('Graph REST keeps the refusal title, message and subcode without user data', () => {
  const result = base.classifyMetaError(null, {
    code: 100, error_subcode: 1752206,
    error_user_title: 'Invitation refused jane+test@example.org',
    error_user_msg: 'Verify permissions 123456 EAABexampleSecret https://example.org/private',
    summary: 'lower priority', message: 'raw response'
  }, { method: 'POST' });
  assert.equal(result.code, 'ITEM_FAILED');
  assert.match(result.message, /code 100\/1752206.*Invitation refused.*Verify permissions/);
  assert.doesNotMatch(result.message, /jane|example|123456|EAAB|https|private|lower priority|raw response/);
});

test('all summary fields are sanitized before selecting the first useful text', () => {
  for (const field of ['error_user_title', 'error_user_msg', 'summary', 'description_raw', 'message']) {
    const result = base.classifyMetaError(null, {
      code: 100, error_user_title: 'user@example.org', summary: '123456',
      [field]: 'Denied "access_token":"hidden" password=secret Bearer abc.def www.example.org/a 123456'
    });
    assert.match(result.message, /Denied/);
    assert.doesNotMatch(result.message, /hidden|secret|abc|example|123456/);
  }
  const same = base.classifyMetaError(null, { code: 10, error_user_title: 'Denied', error_user_msg: 'Denied' });
  assert.equal(same.message.match(/Denied/g)?.length, 1);
  const long = base.classifyMetaError(null, {
    code: 10, error_user_title: 'Title'.repeat(20), error_user_msg: 'Details'.repeat(20)
  });
  assert.match(long.message, /Title.*Details/);
  assert.ok(long.message.length <= base.classifyMetaError(null, { code: 10 }).message.length + 81);
});

test('redaction preserves adjacent Chinese text and hides cookie values and link paths', () => {
  const { message } = base.classifyMetaError(null, {
    error_user_title: '无法邀请：user@example.org，请重试',
    message: 'not selected'
  });
  assert.match(message, /无法邀请.*请重试/);
  assert.doesNotMatch(message, /user|example|not selected/);
  for (const detail of [
    'Cookie: ' + 'c_user' + '=42; other=private', 'example.org/path?key=private',
    'https%3A%2F%2Fexample.org%2Fprivate', 'person%40example.org', 'fb_dtsg' + '=`private`'
  ]) {
    const result = base.classifyMetaError(null, { message: 'Denied ' + detail });
    assert.match(result.message, /Denied/);
    assert.doesNotMatch(result.message, /private|person|example/);
  }
});

test('GraphQL identifies only the two expired document codes and keeps read/write semantics', () => {
  for (const [code, expired] of [[1675004, true], [1675012, true], [1675030, false], [4832002, false]]) {
    for (const [method, expected] of [['GET', 'READ_FAILED'], ['POST', 'ITEM_FAILED']]) {
      const result = base.classifyMetaError(null, { code, description_raw: 'Details' }, { method });
      assert.equal(result.code, expected);
      assert.equal(result.message.includes('接口版本已更新'), expired);
      assert.ok(result.message.includes('code ' + code));
      assert.ok(result.message.includes('Details'));
    }
    assert.equal(base.isDocIdExpiredCode(code), expired);
  }
});

test('authentication, throttling and exact contract errors take precedence over platform text', () => {
  let invalidations = 0;
  const classify = error => base.classifyMetaError(null, { message: 'ignored', ...error }, {
    errors: { '100.1': { code: 'INVALID_INPUT', message: 'mapped' } }
  }, () => invalidations++);
  for (const error of [{ code: 2136001 }, { challenge_type: 'reauth' }, { code: 190, error_subcode: 459 }]) {
    assert.equal(classify(error).code, 'SECURITY_CHALLENGE');
  }
  assert.equal(classify({ code: 190 }).code, 'AUTH_EXPIRED');
  assert.equal(classify({ code: 17 }).code, 'RATE_LIMITED');
  assert.equal(classify({ code: 100, error_subcode: 1 }).message, 'mapped');
  assert.equal(invalidations, 4);
});

test('BM invitation 415/2859009 explains account 2FA with or without the invite contract', () => {
  const { writes } = JSON.parse(readFileSync(
    new URL('../extension/config/session-contracts.json', import.meta.url), 'utf8'
  ));
  const response = new Response(null, { status: 500 });
  const error = { code: 415, error_subcode: 2859009 };
  for (const contract of [writes.inviteBmMember, undefined]) {
    const result = base.classifyMetaError(response, error, contract);
    assert.equal(result.code, 'ITEM_FAILED');
    assert.match(result.message, /当前 Facebook 账号先开启双重验证（2FA）.*商务管理平台.*415\/2859009/);
  }
  const general = base.classifyMetaError(response, { code: 415 }, writes.inviteBmMember);
  assert.equal(general.code, 'ITEM_FAILED');
  assert.match(general.message, /目标 BM 要求完成双重验证（2FA）.*商务管理平台.*code 415）/);
  assert.deepEqual(base.buildMetaErrorDiagnostic(response, 'inviteBmMember', 'graph-error', error), {
    operation: 'inviteBmMember', stage: 'graph-error', status: 500, code: 415, subcode: 2859009
  });
});

test('diagnostics retain bounded integer codes and subcodes independently', () => {
  const fields = { operation: 'readPage', stage: 'graphql-error', status: 400 };
  const build = error => base.buildMetaErrorDiagnostic({ status: 400 }, 'readPage', 'graphql-error', error);
  for (const code of [1675030, 1675004, 1675012, 4832002, 100, 0, -99_999_999, 99_999_999]) {
    assert.deepEqual(build({ code, error_subcode: 1752206, message: 'private' }), { ...fields, code, subcode: 1752206 });
  }
  for (const bad of ['100', 1.1, NaN, -100_000_000, 100_000_000, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(build({ code: bad, error_subcode: bad }), fields);
  }
  assert.deepEqual(build({ error_code: 10 }), { ...fields, code: 10 });
  assert.deepEqual(base.buildMetaErrorDiagnostic(null, 'readPage', 'graphql-error', { error_subcode: 0 }),
    { ...fields, status: 0, subcode: 0 });
});

test('live warnings and stored diagnostics both reject sensitive stages and invalid numbers', t => {
  clearDiagnostics();
  t.after(clearDiagnostics);
  const warnings = t.mock.method(console, 'warn', () => {});
  logLiveWarning('readPage', { stage: 'incomplete-scripts', code: 1675030, subcode: 1752206 });
  logLiveWarning('reauthPagePassword', { stage: 'encrypt-password' });
  for (const stage of ['incomplete:scripts=secret', 'bad-123456', 'person@example.org', 'constructor']) {
    logLiveWarning('private@example.org', { stage, code: 100_000_000, status: 123456 });
  }
  const events = getDiagnosticEvents();
  assert.equal(events[0].stage, 'incomplete-scripts');
  assert.equal(events[0].code, 1675030);
  assert.equal(events[0].subcode, 1752206);
  assert.equal(events[1].stage, 'encrypt-password');
  assert.equal(events[1].operation, 'reauthPagePassword');
  for (const data of [events, warnings.mock.calls.map(call => call.arguments)]) {
    assert.doesNotMatch(JSON.stringify(data), /secret|bad-123456|example|constructor|100000000|"status":123456/);
  }
});

function pendingReads(t, { ignoreAbort = false } = {}) {
  clearDiagnostics();
  t.after(clearDiagnostics);
  t.mock.method(console, 'warn', () => {});
  const reads = [];
  let changed;
  const provider = createSessionProvider({
    cookiesApi: {
      get: async () => ({ value: '42' }),
      onChanged: { addListener(listener) { changed = listener; } }
    },
    fetchImpl: (_, { signal }) => new Promise((resolve, reject) => {
      reads.push({ signal, resolve, reject });
      if (!ignoreAbort) signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    })
  });
  const changeSession = () => changed({ cookie: { name: 'c_user', domain: '.facebook.com', value: '42' } });
  return { provider, reads, changeSession };
}

function assertNoFetchException() {
  assert.ok(!getDiagnosticEvents().some(event => event.stage === 'fetch-exception'));
}

test('cancelling the first waiter settles immediately and leaves the shared read intact', async t => {
  const { provider, reads } = pendingReads(t);
  const first = new AbortController();
  const cancelled = provider.getEaabToken({ signal: first.signal });
  const active = provider.getEaabToken();
  await nextTurn();
  assert.equal(reads.length, 1);
  first.abort();
  assert.deepEqual(await Promise.race([cancelled, nextTurn('still waiting')]),
    { ok: false, code: 'IDENTITY_UNVERIFIED', message: '操作环境已切换' });
  assert.equal(reads[0].signal.aborted, false);
  reads[0].resolve(Response.json({ accessToken: 'EAABfixture' }));
  assert.deepEqual(await active, { ok: true, data: 'EAABfixture' });
  assertNoFetchException();
});

test('session change aborts the read and a new session obtains a fresh result', async t => {
  const { provider, reads, changeSession } = pendingReads(t);
  const pending = provider.getEaabToken();
  await nextTurn();
  changeSession();
  assert.equal(reads[0].signal?.aborted, true);
  assert.equal((await pending).code, 'IDENTITY_UNVERIFIED');
  const fresh = provider.getEaabToken();
  await nextTurn();
  assert.equal(reads.length, 2);
  reads[1].resolve(Response.json({ accessToken: 'EAABfresh' }));
  assert.equal((await fresh).data, 'EAABfresh');
  assertNoFetchException();
});

test('account invalidation rejects a late response even if fetch ignores abort', async t => {
  const { provider, reads } = pendingReads(t, { ignoreAbort: true });
  const stale = provider.getWebSession();
  await nextTurn();
  provider.invalidateAccount('42');
  assert.equal(reads[0].signal.aborted, true);
  const current = provider.getWebSession();
  await nextTurn();
  assert.equal(reads.length, 2);
  reads[1].resolve(Response.json({ access_token: 'EAAIfresh' }));
  assert.equal((await current).data.eaai, 'EAAIfresh');
  reads[0].resolve(Response.json({ access_token: 'EAAIstale' }));
  assert.equal((await stale).code, 'IDENTITY_UNVERIFIED');
  assert.equal((await provider.getWebSession()).data.eaai, 'EAAIfresh');
  assert.equal(reads.length, 2);
  assertNoFetchException();
});

test('BM invalidation is scoped, while account invalidation cancels all remaining reads', async t => {
  const { provider, reads } = pendingReads(t);
  const pending = Promise.all([
    provider.getBusinessSettingsSession({ bmId: '1' }), provider.getEaagToken('1'),
    provider.getEaagToken('11'), provider.getWebSession(), provider.getEaabToken()
  ]);
  await nextTurn();
  provider.invalidate('42', '1');
  assert.deepEqual(reads.map(read => read.signal?.aborted), [true, true, false, false, false]);
  provider.invalidate('42');
  assert.ok(reads.every(read => read.signal.aborted));
  for (const result of await pending) assert.equal(result.code, 'IDENTITY_UNVERIFIED');
  assertNoFetchException();
});

test('an AbortError is quiet, a network error is reported, and a 429 remains rate limited', async t => {
  const { provider, reads } = pendingReads(t);
  const aborted = provider.getWebSession();
  await nextTurn();
  reads[0].reject(new DOMException('stopped', 'AbortError'));
  assert.equal((await aborted).code, 'IDENTITY_UNVERIFIED');
  assertNoFetchException();
  const failed = provider.getWebSession();
  await nextTurn();
  reads[1].reject(new TypeError('offline'));
  assert.equal((await failed).code, 'READ_FAILED');
  assert.equal(getDiagnosticEvents().at(-1).stage, 'fetch-exception');
  const limited = provider.getWebSession();
  await nextTurn();
  reads[2].resolve(new Response(null, { status: 429 }));
  assert.equal((await limited).code, 'RATE_LIMITED');
});

test('resolveSessionToken falls back on READ_FAILED/AUTH_MISSING and stops on global auth stops', async () => {
  const { resolveSessionToken } = await import('../extension/transports/session-base.mjs');
  const warnings = [];
  const provider = {
    async getEaabToken() { return { ok: false, code: 'READ_FAILED', message: 'eaab failed' }; },
    async getWebSession() { return { ok: true, data: { eaai: 'EAAI_OK_TOKEN' } }; }
  };
  const fallbackRes = await resolveSessionToken({
    sessionProvider: provider,
    contract: { operation: 'listPixels', token: 'EAAB', fallbackToken: 'EAAI' },
    logWarning: (op, meta) => warnings.push({ op, meta })
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.data, 'EAAI_OK_TOKEN');
  assert.equal(fallbackRes.tokenKind, 'EAAI');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].meta.stage, 'token-fallback');

  let webCalled = false;
  const blockedRes = await resolveSessionToken({
    sessionProvider: {
      async getEaabToken() { return { ok: false, code: 'LOGIN_REQUIRED', message: 'login' }; },
      async getWebSession() { webCalled = true; return { ok: true, data: { eaai: 'EAAI_SHOULD_NOT_RUN' } }; }
    },
    contract: { operation: 'listPixels', token: 'EAAB', fallbackTokens: ['EAAI'] }
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.code, 'LOGIN_REQUIRED');
  assert.equal(webCalled, false);
});
