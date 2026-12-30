import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBmSessionTransport } from '../extension/transports/bm-session-transport.mjs';
import { createPageSessionTransport } from '../extension/transports/page-session-transport.mjs';
import { createPageWorkbench } from '../extension/features/page-workbench.mjs';
import { getDiagnosticEvents } from '../extension/session-diagnostics.mjs';

const { reads, writes } = JSON.parse(readFileSync(new URL('../extension/config/session-contracts.json', import.meta.url)));
const accountId = '111';
const bmId = '222';
const profileId = '333';
const pageInternalId = '444';
const page = { id: pageInternalId, profile_id: profileId };
const readback = { readback: true, profileId, pageInternalId };
const remove = { profileId, adminUserId: '555' };
const invite = { email: 'test@example.org', role: 'EMPLOYEE' };
const dtsg = { fbDtsg: 'fixture', lsd: 'fixture', hs: 'hs-test', rev: '42', spinR: '43', spinB: 'test', spinT: '44' };
const tokenFailure = { ok: false, code: 'READ_FAILED', message: 'unavailable' };
const rejection = {
  code: 100, error_subcode: 1752206,
  error_user_msg: 'Check permissions test@example.org EAABprivate 123456'
};

function fixture(create, responses, { provider, docIdSelfHealer, signal } = {}) {
  const requests = [];
  const invalidations = [];
  const context = { mode: 'live', accountId, bmId: create === createBmSessionTransport ? bmId : 'PERSONAL' };
  let identityReads = 0;
  const transport = create({
    sessionProvider: {
      getCurrentUserId: async () => { identityReads++; return accountId; },
      getSessionRevision: () => 1,
      getDtsgTokens: async () => ({ ok: true, data: dtsg }),
      getWebSession: async () => ({ ok: true, data: { eaai: 'first' } }),
      getEaabToken: async () => ({ ok: true, data: 'second' }),
      invalidate: (...args) => invalidations.push(args),
      ...provider
    },
    docIdSelfHealer,
    fetchImpl: async (url, { body, headers }) => {
      const reply = responses[requests.length];
      requests.push({ path: new URL(url).pathname, headers, ...Object.fromEntries(body ?? []) });
      if (reply === undefined) throw new Error('unexpected request');
      return reply instanceof Response ? reply : Response.json(reply);
    }
  });
  const run = (operation, input = {}, overrides = {}) => transport({
    operation, input, context, signal, contract: { ...(reads[operation] ?? writes[operation]), ...overrides }
  });
  return { run, requests, invalidations, identityReads: () => identityReads };
}

test('removePagePersonalAdmin treats 1675030 as pending approval', async () => {
  const { run } = fixture(createPageSessionTransport, [{ errors: [{ code: 1675030 }] }]);
  assert.deepEqual(await run('removePagePersonalAdmin', remove), {
    ok: true, data: { ...remove, removed: true, pendingApproval: true, outcome: 'pending_approval' }
  });
});

test('BM auth failure invalidates the entire bound account', async () => {
  const { run, invalidations } = fixture(createBmSessionTransport, [{ errors: [{ code: 190 }] }]);
  assert.equal((await run('resolveBmPage', readback)).code, 'AUTH_EXPIRED');
  assert.deepEqual(invalidations, [[accountId]]);
});

for (const [create, operation, input] of [
  [createBmSessionTransport, 'resolveBmPage', readback],
  [createPageSessionTransport, 'removePagePersonalAdmin', remove]
]) {
  test(operation + ' reports unmapped Meta codes and subcodes without raw text', async () => {
    const { run } = fixture(create, [{ errors: [{ code: 7654321, error_subcode: 21, message: 'test@example.org' }] }]);
    const result = await run(operation, input);
    assert.deepEqual(result.diagnostic, { operation, stage: 'response', status: 200, code: 7654321, subcode: 21 });
    const event = getDiagnosticEvents().at(-1);
    assert.equal(event.code, 7654321);
    assert.equal(event.subcode, 21);
    assert.doesNotMatch(JSON.stringify([result, event]), /example\.org/);
  });

  test(operation + ' preserves legacy top-level error codes and subcodes', async () => {
    const { run } = fixture(create, [{ error_code: 4832002, error_subcode: 29 }]);
    const result = await run(operation, input);
    assert.equal(result.diagnostic?.code, 4832002);
    assert.equal(result.diagnostic.subcode, 29);
  });
}

const refused = () => Response.json({ error: rejection }, { status: 500 });

test('inviteBmMember retries a rejected invite once with the configured fallback', async () => {
  const { run, requests, identityReads } = fixture(createBmSessionTransport, [refused(), { id: '123456' }]);
  const result = await run('inviteBmMember', invite);
  assert.equal(result.data?.inviteId, '123456');
  assert.deepEqual(requests.map(r => [r.access_token, r.locale, r.email, r.role]), [
    ['first', 'en_US', invite.email, 'EMPLOYEE'], ['second', 'en_US', invite.email, 'EMPLOYEE']
  ]);
  assert.equal(identityReads(), 4);
});

test('inviteBmMember keeps the final HTTP 500 refusal and sanitizes its message', async () => {
  const { run, requests } = fixture(createBmSessionTransport, [{ error: { code: 100 } }, refused()]);
  const result = await run('inviteBmMember', invite, { fallbackTokens: ['EAAB'] });
  assert.deepEqual(requests.map(r => r.access_token), ['first', 'second']);
  assert.equal(result.code, 'ITEM_FAILED');
  assert.deepEqual(result.diagnostic, {
    operation: 'inviteBmMember', stage: 'response', status: 500, code: 100, subcode: 1752206
  });
  assert.match(result.message, /code 100\/1752206.*Check permissions/);
  assert.doesNotMatch(result.message, /example|private|123456/);
});

test('inviteBmMember respects disabled fallback, security challenges and uncertain results', async () => {
  for (const [reply, overrides, expected] of [
    [refused(), { fallbackTokens: [] }, 'ITEM_FAILED'],
    [{ error: { code: 190, error_subcode: 459 } }, {}, 'SECURITY_CHALLENGE'],
    [{ error: { code: 100, challenge_type: 'reauth' } }, {}, 'SECURITY_CHALLENGE'],
    [new Response('unavailable', { status: 500 }), {}, 'RESULT_UNKNOWN']
  ]) {
    const { run, requests } = fixture(createBmSessionTransport, [reply]);
    assert.equal((await run('inviteBmMember', invite, overrides)).code, expected);
    assert.equal(requests.length, 1);
  }
});

test('HTTP stops retain subcodes and never retry a challenge or rate limit', async () => {
  for (const [status, expected] of [[401, 'SECURITY_CHALLENGE'], [429, 'RATE_LIMITED']]) {
    const reply = Response.json({ error: { code: 190, error_subcode: 459 } }, { status });
    const { run, requests } = fixture(createBmSessionTransport, [reply]);
    const result = await run('inviteBmMember', invite);
    assert.equal(result.code, expected);
    assert.equal(result.diagnostic.status, status);
    assert.equal(result.diagnostic.subcode, 459);
    assert.equal(requests.length, 1);
  }
});

test('inviteBmMember does not repeat a write when an error accompanies an invite ID', async () => {
  for (const status of [200, 401]) {
    const reply = Response.json({ id: '123456', error: rejection }, { status });
    const { run, requests } = fixture(createBmSessionTransport, [reply]);
    const result = await run('inviteBmMember', invite);
    assert.equal(requests.length, 1);
    assert.equal(result.diagnostic.subcode, 1752206);
  }
});

test('an aborted invite cannot use the fallback token', async () => {
  const controller = new AbortController();
  const { run, requests } = fixture(createBmSessionTransport, [refused()], {
    signal: controller.signal,
    provider: {
      getEaabToken: async () => { controller.abort(); return { ok: true, data: 'second' }; }
    }
  });
  const result = await run('inviteBmMember', invite);
  assert.equal(result.code, 'IDENTITY_UNVERIFIED');
  assert.equal(requests.length, 1);
});

test('token read failures use the configured fallback only once across BM and Page', async () => {
  const provider = { getWebSession: async () => tokenFailure };
  const bm = fixture(createBmSessionTransport, [refused()], { provider });
  assert.equal((await bm.run('inviteBmMember', invite)).diagnostic?.subcode, 1752206);
  assert.deepEqual(bm.requests.map(r => r.access_token), ['second']);
  const personal = fixture(createPageSessionTransport, [{ data: [], page_info: { has_next_page: false } }], { provider });
  assert.equal((await personal.run('listPages')).ok, true);
  assert.deepEqual(personal.requests.map(r => r.access_token), ['second']);
  const cancel = fixture(createBmSessionTransport, [{ success: true }], {
    provider: { getEaabToken: async () => tokenFailure }
  });
  assert.equal((await cancel.run('cancelBmInvite', { inviteId: '123456' })).data?.cancelled, true);
  assert.deepEqual(cancel.requests.map(r => r.access_token), ['first']);
});

test('resolveBmPage includes owned pages in both lookups after an empty first hop', async () => {
  const { run, requests } = fixture(createBmSessionTransport, [
    { payload: { entries: [] } },
    { payload: { entries: [{ uid: pageInternalId }] } },
    { payload: { entries: [{ uid: pageInternalId, profile_id: profileId }] } },
    { data: { page: { ...page, ownerBusiness: { id: bmId } } } }
  ]);
  const result = await run('resolveBmPage', { profileId });
  assert.deepEqual(requests.map(r => [r.path, r.exclude_owned_pages]), [
    ['/pages/typeahead/ajax/', 'true'], ['/pages/typeahead/ajax/', 'false'],
    ['/ajax/typeahead/search.php', 'false'], ['/api/graphql/', undefined]
  ]);
  assert.equal(result.data.dualIdVerified, true);
  assert.equal(result.data.ownerBusiness.id, bmId);
  assert.equal(result.data.accessStatus, 'approved');
  assert.equal(result.data.hasTargetBmAccess, true);
  assert.equal(result.data.pendingRequest, false);
});

test('resolveBmPage readback distinguishes granted, pending, denied and unknown access', async () => {
  for (const [fields, status, hasAccess] of [
    [{ access_status: 'APPROVED' }, 'approved', true],
    [{ business_page_access_status: 'GRANTED' }, 'approved', true],
    [{ is_accessible_by_business: true }, 'approved', true],
    [{ has_access: true }, 'approved', true],
    [{ request_status: 'PENDING', has_access: false }, 'pending_approval', false],
    [{ pending_access_request: true }, 'pending_approval', false],
    [{ pending_access_request: { status: 'PENDING_APPROVAL' } }, 'pending_approval', false],
    [{ has_access: false }, null, false],
    [{ ownerBusiness: { id: '777' } }, null, null]
  ]) {
    const { run } = fixture(createBmSessionTransport, [{ data: { page: { ...page, ...fields } } }]);
    const { data } = await run('resolveBmPage', readback);
    assert.deepEqual([data.accessStatus, data.hasTargetBmAccess, data.pendingRequest],
      [status, hasAccess, status === 'pending_approval'], JSON.stringify(fields));
  }
});

const expired = code => ({ errors: [{ code }] });
for (const [create, operation, input, errorCode, success, origin, queryKey] of [
  [createBmSessionTransport, 'resolveBmPage', readback, 1675004,
    { data: { page } }, 'https://business.facebook.com', null],
  [createPageSessionTransport, 'readPageAdsEligibility', {}, 1675012,
    { data: { userData: { id: accountId, pages_can_administer: [] } } }, 'https://business.facebook.com', 'userPages'],
  [createPageSessionTransport, 'removePagePersonalAdmin', remove, 1675004,
    { data: { is_admin_removed: true } }, 'https://www.facebook.com', null]
]) {
  test(operation + ' heals an expired doc ID once and keeps the request metadata', async () => {
    const calls = [];
    const docIdSelfHealer = {
      async healOperation(args) {
        calls.push(args);
        return { ok: true, data: { docId: '888888' } };
      }
    };
    const { run, requests } = fixture(create, [expired(errorCode), success], { docIdSelfHealer });
    const result = await run(operation, input);
    const { graphql } = reads[operation] ?? writes[operation];
    assert.deepEqual(requests.map(r => r.doc_id), [graphql.docId, '888888']);
    assert.equal(result.ok, true);
    if (operation === 'readPageAdsEligibility') assert.deepEqual(result.data.partialFailures, []);
    assert.equal(requests[1].variables, requests[0].variables);
    for (const body of requests) {
      assert.deepEqual([body.__hs, body.__rev, body.__spin_r, body.__spin_b, body.__spin_t],
        ['hs-test', '42', '43', 'test', '44']);
    }
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.operation, operation);
    assert.equal(call.friendlyName, graphql.friendlyName);
    assert.equal(call.queryKey, queryKey);
    assert.equal(call.origin, origin);
    assert.equal(call.rev, '42');
    assert.ok(call.routePath.startsWith('/'));
  });

  test(operation + ' stops when the replacement doc ID is also expired', async () => {
    let heals = 0;
    const { run, requests } = fixture(create, [expired(1675012), expired(1675004)], {
      docIdSelfHealer: { healOperation: async () => ({ ok: true, data: { docId: String(++heals) } }) }
    });
    const result = await run(operation, input);
    assert.equal(heals, 1);
    assert.equal(requests.length, 2);
    if (operation === 'readPageAdsEligibility') assert.equal(result.data.partialFailures.length, 1);
    else assert.equal(result.diagnostic.code, 1675004);
  });
}

test('BM healing leaves the saved revision alone if the session has no revision', async () => {
  const revisions = [];
  const { run } = fixture(createBmSessionTransport, [expired(1675004), { data: { page } }], {
    provider: { getDtsgTokens: async () => ({ ok: true, data: { fbDtsg: 'fixture', lsd: 'fixture' } }) },
    docIdSelfHealer: {
      async healOperation({ rev }) {
        revisions.push(rev);
        return { ok: true, data: { docId: '888888' } };
      }
    }
  });
  assert.equal((await run('resolveBmPage', readback)).ok, true);
  assert.deepEqual(revisions, [undefined]);
});

test('a partial mutation payload, unrelated code or unchanged doc ID cannot replay a write', async () => {
  for (const [reply, expectedHeals] of [
    [{ ...expired(1675004), data: { is_admin_removed: true } }, 0],
    [expired(4832002), 0],
    [expired(1675012), 1]
  ]) {
    let heals = 0;
    const { run, requests } = fixture(createPageSessionTransport, [reply], {
      docIdSelfHealer: {
        async healOperation() {
          heals++;
          return { ok: true, data: { docId: writes.removePagePersonalAdmin.graphql.docId } };
        }
      }
    });
    const result = await run('removePagePersonalAdmin', remove);
    assert.equal(result.diagnostic.code, reply.errors[0].code);
    assert.equal(heals, expectedHeals);
    assert.equal(requests.length, 1);
  }
});

function permissionsPreload(overrides = {}) {
  const actor = {
    id: profileId, profile_business_id: pageInternalId, delegate_page: { pageID: pageInternalId },
    core_app_direct_admins_and_invites: { edges: [] }, ...overrides
  };
  const preload = { result: { data: { viewer: { actor } } } };
  return new Response(`<script type="application/json">${JSON.stringify(preload)}</script>`);
}

test('readPageAdminPermissions requests HTML and normalizes Profile+ and legacy IDs', async () => {
  for (const [actor, actorId] of [
    [{}, profileId],
    [{ id: accountId, profile_business_id: profileId }, accountId]
  ]) {
    const { run, requests } = fixture(createPageSessionTransport, [permissionsPreload(actor)]);
    const result = await run('readPageAdminPermissions', { profileId, pageInternalId });
    assert.equal(requests[0].headers?.Accept, 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    assert.equal(result.ok, true);
    const data = result.data;
    assert.deepEqual([data.actorId, data.profileId, data.profile_business_id, data.pageInternalId, data.delegatePageId],
      [actorId, profileId, profileId, pageInternalId, pageInternalId]);
  }
});

test('readPageAdminPermissions rejects mismatched or missing Profile+ IDs', async () => {
  for (const [actor, input, stage] of [
    [{}, { profileId: pageInternalId }, 'scope-mismatch'],
    [{}, { pageInternalId: profileId }, 'scope-mismatch'],
    [{ profile_business_id: undefined }, {}, 'dual-id-missing'],
    [{ delegate_page: {} }, {}, 'dual-id-missing']
  ]) {
    const { run } = fixture(createPageSessionTransport, [permissionsPreload(actor)]);
    const result = await run('readPageAdminPermissions', input);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'READ_FAILED');
    assert.equal(getDiagnosticEvents().at(-1).stage, stage);
  }
});

for (const [batch, code, message] of [
  [{ id: 'a', status: 'paused', items: [{ retryableChallenge: true }] }, 'SECURITY_CHALLENGE',
    '当前存在待完成安全验证（2FA）的主页授权任务，暂不自动切换主页身份，请先完成安全验证后再读取管理员列表'],
  [{ id: 'b', status: 'running' }, 'READ_FAILED',
    '当前有正在执行的主页授权任务，暂不自动切换主页身份，请等待批次结束或暂停后再读取管理员列表']
]) {
  test(`loadPageAdminRoster explains a ${batch.status} auth batch without switching profiles`, async () => {
    for (const stage of ['invalid-response', 'dual-id-missing', 'scope-mismatch', undefined]) {
      const calls = [];
      const workbench = createPageWorkbench({
        context: { mode: 'live', accountId },
        storage: null,
        opsQueue: { snapshot: () => ({ entries: [{ kind: 'page_auth', batch }] }) },
        adapter: {
          availability: () => ({ ok: true }),
          async execute(operation) {
            calls.push(operation);
            return { ok: false, code: 'READ_FAILED', diagnostic: { stage } };
          }
        }
      });
      const result = await workbench.loadPageAdminRoster({ profileId, pageInternalId });
      assert.deepEqual(calls, ['readPageAdminPermissions']);
      assert.deepEqual(result, { ok: false, code, message });
    }
  });
}

test('missing permissions preload distinguishes login, reauth and empty shells without leaking HTML', async () => {
  for (const [html, stage, code] of [
    ['<form id="login_form"></form>', 'auth-page', 'LOGIN_REQUIRED'],
    ['<form action="/security/twofactor/reauth/"></form>', 'auth-page', 'SECURITY_CHALLENGE'],
    ['<html></html>', 'invalid-response', 'READ_FAILED']
  ]) {
    const { run } = fixture(createPageSessionTransport, [new Response(html + '<!-- private -->')]);
    const result = await run('readPageAdminPermissions');
    assert.equal(result.code, code);
    assert.equal(result.diagnostic?.status, 200);
    assert.equal(result.diagnostic.stage, stage);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});
