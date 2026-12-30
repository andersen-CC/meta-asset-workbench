import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createMetaSessionTransport } from '../extension/meta-session-transport.mjs';
import { clearDiagnostics, getDiagnosticEvents } from '../extension/session-diagnostics.mjs';
import { createTwoStepChallengeVault } from '../extension/transports/two-step-verification.mjs';

const { reads, writes } = JSON.parse(readFileSync(
  new URL('../extension/config/session-contracts.json', import.meta.url), 'utf8'
));
const context = { accountId: '11', bmId: '22', role: 'A', mode: 'live' };
const share = { sourceBmId: '22', targetBmId: '33', pixelId: '44' };
const assets = {
  data: { node: { id: '22', connected_objects: {
    edges: [{ node: { assetType: 'PIXEL', business_object_id: '55', business_object_ui_id: '44' } }],
    page_info: { has_next_page: false }
  } } }
};
const banner = {
  data: { business_object_rendered_in_ui: {
    __typename: 'OffsiteSignalContainerBusinessObject', id: '55', primary_container_id: '44'
  } }
};
const receipt = {
  data: { business_settings_add_partner_to_asset_connection: { results: [{ result_type: 'SUCCESS' }] } }
};

function fixture({ provider = {}, challengeVault, docIdSelfHealer, respond, role = 'A' } = {}) {
  const requests = [];
  const sessionProvider = {
    getCurrentUserId: async () => context.accountId,
    getSessionRevision: () => 7,
    getWebSession: async () => ({ ok: true, data: { eaai: 'web' } }),
    getEaabToken: async () => ({ ok: true, data: 'ads' }),
    getDtsgTokens: async () => ({ ok: true, data: { fbDtsg: 'csrf', lsd: 'test', rev: '88' } }),
    invalidate: accountId => challengeVault?.purgeForAccount(accountId),
    ...provider
  };
  const transport = createMetaSessionTransport({
    sessionProvider, challengeVault, docIdSelfHealer,
    async fetchImpl(url, init) {
      const path = new URL(url).pathname;
      if (path.endsWith('/me')) return Response.json({ id: context.accountId });
      if (path.endsWith('/me/businesses')) return Response.json({ data: [{ id: context.bmId }] });
      requests.push(init.body?.get('doc_id'));
      const body = await respond(init, requests.length);
      return body instanceof Response ? body : Response.json(body);
    }
  });
  const execute = (operation, input = {}, signal) => transport({
    operation, input, signal, context: { ...context, role }, contract: reads[operation] ?? writes[operation]
  });
  return { execute, requests };
}

async function verified(options) {
  const client = fixture(options);
  const result = await client.execute('verifyIdentity', { role: options.role });
  assert.equal(result.ok, true, result.message);
  clearDiagnostics();
  return client;
}

test('verifyIdentity stops after EAAI and EAAB are missing', async () => {
  const calls = [];
  const miss = kind => async () => {
    calls.push(kind);
    return { ok: false, code: 'AUTH_MISSING', message: 'missing' };
  };
  const { execute } = fixture({ provider: {
    getWebSession: miss('web'), getEaabToken: miss('ads'), getEaagToken: miss('legacy')
  } });
  assert.equal((await execute('verifyIdentity')).code, 'AUTH_MISSING');
  assert.deepEqual(calls, ['web', 'ads']);
});

test('listPixels falls back to EAAI on EAAB READ_FAILED', async () => {
  let token;
  const { execute } = await verified({
    provider: { getEaabToken: async () => ({ ok: false, code: 'READ_FAILED', message: 'missing' }) },
    respond: ({ body }) => {
      token = body.get('access_token');
      return { data: [{ id: '44', name: 'Pixel' }] };
    }
  });
  const result = await execute('listPixels');
  assert.equal(result.ok, true);
  assert.equal(token, 'web');
  assert.equal(result.data.items[0].businessId, '44');
  assert.ok(getDiagnosticEvents().some(event => event.stage === 'token-fallback'));
});

for (const path of ['return', 'throw', 'revision-change']) {
  test(`listPixels classifies cancellation during fetch (${path})`, async () => {
    const controller = new AbortController();
    let revision = 7;
    const { execute } = await verified({
      provider: { getSessionRevision: () => revision },
      respond: ({ signal }) => {
        if (path === 'revision-change') revision++;
        controller.abort();
        if (path === 'throw') signal.throwIfAborted();
        return { data: [] };
      }
    });
    const result = await execute('listPixels', {}, controller.signal);
    assert.equal(result.ok, false);
    const expected = path === 'revision-change' ? 'identity-changed' : 'aborted';
    assert.deepEqual(getDiagnosticEvents().map(event => event.stage), [expected]);
  });
}

test('listPixels keeps unmapped numeric codes and subcodes in the result and log', async () => {
  const { execute } = await verified({
    respond: () => ({ error: { code: 7722001, error_subcode: 1752206 } })
  });
  const result = await execute('listPixels');
  for (const event of [result.diagnostic, getDiagnosticEvents().at(-1)]) {
    assert.equal(event.code, 7722001);
    assert.equal(event.subcode, 1752206);
  }
});

function dataset(relationshipToBusiness, objId = '55', uiId = '44') {
  return { node: {
    assetType: 'EVENTS_DATASET_NEW', business_object_id: objId, business_object_ui_id: uiId,
    relationshipToBusiness, viewer_permission_request_status: 'GRANTED',
    owning_business: { id: relationshipToBusiness === 'OWNER' ? '22' : '33' }
  } };
}

async function receiver(...edges) {
  const { assetList, pendingNotice, statusBanner } = reads.listPendingAgreements.graphqlQueries;
  const lookups = [];
  const { execute } = await verified({
    role: 'B',
    respond: ({ body }) => {
      const docId = body.get('doc_id');
      if (docId === assetList.docId) {
        return { data: { node: { id: '22', connected_objects: { edges, page_info: { has_next_page: false } } } } };
      }
      const { assetID } = JSON.parse(body.get('variables'));
      lookups.push([docId, assetID]);
      if (docId === pendingNotice.docId) {
        return { data: { asset: assetID === '55' ? {
          business_object_id: '55', assetType: 'EVENTS_DATASET_NEW', owningBusiness: { id: '33' }
        } : null } };
      }
      if (docId === statusBanner.docId && assetID === '55') return banner;
      throw new Error('Unexpected dataset query');
    }
  });
  return { execute, lookups };
}

test('listPendingAgreements checks NONE notices and verifies only confirmed incoming datasets', async () => {
  const { execute, lookups } = await receiver(
    dataset('NONE'), dataset('NONE', '56', '45'), dataset('OWNER', '57', null), dataset('AGENCY', '58', null)
  );
  const result = await execute('listPendingAgreements');
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.data.items.map(item => [item.agreementId, item.sourceBmId, item.status]),
    [['44', '33', 'pending']]);
  const { pendingNotice, statusBanner } = reads.listPendingAgreements.graphqlQueries;
  assert.deepEqual(lookups.sort(), [
    [pendingNotice.docId, '55'], [pendingNotice.docId, '56'], [statusBanner.docId, '55']
  ].sort());
  assert.equal(result.data.page_info.has_next_page, false);
});

test('listPendingAgreements blocks a duplicate pixel ID without querying the owner', async () => {
  const { execute, lookups } = await receiver(dataset('NONE'), dataset('OWNER', '57', '44'));
  const result = await execute('listPendingAgreements');
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.data.items, []);
  assert.equal(result.data.page_info.has_next_page, undefined);
  assert.ok(lookups.every(([, id]) => id === '55'));
});

for (const operation of ['readAgreementStatus', 'listAgreementAssets']) {
  for (const [relationship, expected] of [['NONE', 'pending'], ['AGENCY', 'accepted']]) {
    test(`${operation} treats ${relationship} + GRANTED as ${expected}`, async () => {
      const { execute, lookups } = await receiver(dataset(relationship));
      const result = await execute(operation, { agreementId: '44' });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.data.status, expected);
      if (expected === 'pending') assert.equal(result.data.statusLabel, '待 B 接受');
      if (operation === 'listAgreementAssets') assert.equal(result.data.items[0].businessId, '44');
      const noticeId = reads[operation].graphqlQueries.pendingNotice.docId;
      assert.equal(lookups.some(([id]) => id === noticeId), expected === 'pending');
    });
  }
}

test('readReceiverPermissions denies NONE + GRANTED even with a matching pixel banner', async () => {
  const { execute } = await receiver(dataset('NONE'));
  const result = await execute('readReceiverPermissions', { targetBmId: '22', pixelId: '44' });
  assert.equal(result.code, 'READ_FAILED');
  assert.match(result.message, /尚未确认具备投放权限/);
});

test('sharePixel registers a usable account-bound 2136001 challenge without exposing its context', async () => {
  const challengeVault = createTwoStepChallengeVault();
  const challenge = { errors: [{ code: 2136001, description: { encrypted_context: 'opaque-test-value' } }] };
  const { execute } = await verified({
    challengeVault, respond: (_, n) => [assets, banner, challenge][n - 1]
  });
  const result = await execute('sharePixel', share);
  assert.equal(result.code, 'SECURITY_CHALLENGE');
  assert.ok(result.challenge?.challengeId);
  assert.equal(result.challenge.serverConfirmedNotApplied, true);
  const record = challengeVault.getChallenge(result.challenge.challengeId, {
    accountId: context.accountId, revision: 7, scopeId: context.bmId
  });
  assert.equal(record?.origin, 'biz');
  assert.equal(record.encryptedContext, 'opaque-test-value');
  assert.doesNotMatch(JSON.stringify([result, getDiagnosticEvents()]), /opaque-test-value/);
});

for (const code of [1675004, 1675012]) {
  test(`sharePixel retries an expired document once (${code})`, async () => {
    const calls = [];
    const expired = { errors: [{ code }] };
    const healedId = '12345678901234567';
    const { execute, requests } = await verified({
      docIdSelfHealer: { async healOperation(args) {
        calls.push(args);
        return { ok: true, data: { docId: healedId } };
      } },
      respond: (_, n) => [assets, banner, expired, code === 1675004 ? receipt : expired][n - 1]
    });
    const result = await execute('sharePixel', share);
    assert.equal(calls.length, 1);
    const { signal, ...args } = calls[0];
    assert.equal(signal.aborted, false);
    assert.deepEqual(args, {
      operation: 'sharePixel', friendlyName: writes.sharePixel.graphql.friendlyName, queryKey: null,
      origin: 'https://business.facebook.com', routePath: '/latest/settings/events_dataset_and_pixel', rev: '88'
    });
    assert.deepEqual(requests.slice(2), [writes.sharePixel.graphql.docId, healedId]);
    if (code === 1675004) assert.equal(result.ok, true);
    else assert.equal(result.diagnostic.code, code);
  });
}

test('sharePixel heals its assetList under the parent contract without replacing the mutation', async () => {
  const healedId = '12345678901234567';
  const { graphqlQueries, graphql } = writes.sharePixel;
  const calls = [];
  const { execute, requests } = await verified({
    docIdSelfHealer: { async healOperation({ operation, queryKey }) {
      calls.push({ operation, queryKey });
      return { ok: true, data: { docId: healedId } };
    } },
    respond: (_, n) => [{ errors: [{ code: 1675012 }] }, assets, banner, receipt][n - 1]
  });
  const result = await execute('sharePixel', share);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ operation: 'sharePixel', queryKey: 'assetList' }]);
  assert.deepEqual(requests, [
    graphqlQueries.assetList.docId, healedId, graphqlQueries.statusBanner.docId, graphql.docId
  ]);
});

test('readShareEvidence preserves the original failure when healing yields no usable replacement', async () => {
  for (const docId of [reads.readShareEvidence.graphqlQueries.assetList.docId, 'invalid', null]) {
    const { execute, requests } = await verified({
      docIdSelfHealer: { async healOperation() {
        if (docId === null) throw new Error('unavailable');
        return { ok: true, data: { docId } };
      } },
      respond: () => ({ errors: [{ code: 1675004 }] })
    });
    const result = await execute('readShareEvidence', share);
    assert.equal(result.diagnostic.code, 1675004);
    assert.equal(requests.length, 1);
  }
});

test('readShareEvidence rejects a non-final GraphQL asset list before banner lookup', async () => {
  const { execute, requests } = await verified({
    respond: () => ({ ...assets, extensions: { is_final: false } })
  });
  const result = await execute('readShareEvidence', share);
  assert.equal(result.code, 'READ_FAILED');
  assert.equal(result.diagnostic?.stage, 'non-final');
  assert.equal(requests.length, 1);
});

test('readShareEvidence logs a valid stage for incomplete partner scripts', async () => {
  const { execute } = await verified({
    respond: (_, n) => [assets, banner, new Response('<html></html>')][n - 1]
  });
  const result = await execute('readShareEvidence', share);
  assert.equal(result.code, 'READ_FAILED');
  assert.equal(getDiagnosticEvents().at(-1).stage, 'incomplete-scripts');
});

test('sharePixel never replays a mutation when 1675004 accompanies non-null data payload', async () => {
  let healCalls = 0;
  const { execute, requests } = await verified({
    docIdSelfHealer: {
      async healOperation() {
        healCalls += 1;
        return { ok: true, data: { docId: healedId } };
      }
    },
    respond: (_, n) => [
      assets,
      banner,
      { data: { add_partner: { id: 'partial-1' } }, errors: [{ code: 1675004 }] }
    ][n - 1]
  });
  const result = await execute('sharePixel', share);
  assert.equal(result.ok, false);
  assert.equal(result.diagnostic?.code, 1675004);
  assert.equal(healCalls, 0);
  assert.equal(requests.length, 3);
});
