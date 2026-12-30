import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { RETIRED_DOC_IDS } from '../extension/contract-adapter.mjs';
import { createEnvironment } from '../extension/environment.mjs';
import * as healing from '../extension/transports/docid-self-heal.mjs';

const { extractDocIdFromBundle, validateContractOverridesPayload, readContractOverrides } = healing;
const cdn = 'https://static.xx.fbcdn.net/rsrc.php/v4/';
const moduleText = (name, id) =>
  `__d("${name}_facebookRelayOperation",[],(function(a,b,c,d,e,f){"use strict";f.exports="${id}"}))`;
const operation = { operation: 'resolveBmPage', friendlyName: 'Foo' };

function memoryStorage() {
  const data = {};
  return {
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(values) { Object.assign(data, structuredClone(values)); }
  };
}

test('Relay modules allow strict mode, legacy exports and minified identifiers', () => {
  for (const [source, id] of [
    [moduleText('Foo', '9876543210'), '9876543210'],
    [moduleText('Foo', '1234567890'), '1234567890'],
    ['__d("Foo_facebookRelayOperation",[],(function(a,b,c,d,e){e.exports="1234567890"}))', '1234567890'],
    ["__d('Foo_facebookRelayOperation',[],function($){$.exports='123456'})", '123456']
  ]) {
    assert.deepEqual(extractDocIdFromBundle(source, 'Foo'), { ok: true, data: { docId: id, friendlyName: 'Foo' } });
  }
});

test('extraction never borrows an export from another module or a distant statement', () => {
  const prefix = '__d("Foo_facebookRelayOperation",[],function(e){';
  assert.equal(extractDocIdFromBundle(prefix + '})' + moduleText('Bar', '123456'), 'Foo').ok, false);
  assert.equal(extractDocIdFromBundle(prefix + ' '.repeat(460) + 'e.exports="123456"})', 'Foo').ok, false);
});

test('conflicting and retired IDs fail closed', () => {
  const conflict = moduleText('Foo', '123456') + moduleText('Foo', '654321');
  assert.equal(extractDocIdFromBundle(conflict, 'Foo').code, 'CONTRACT_UNCONFIGURED');
  for (const retired of RETIRED_DOC_IDS) {
    assert.equal(extractDocIdFromBundle(moduleText('Foo', retired), 'Foo').ok, false);
  }
});

test('v1 overrides preserve a numeric revision string and accept old records', () => {
  const old = { version: 1, updatedAt: 2, overrides: { resolveBmPage: { docId: '123456' } } };
  assert.deepEqual(validateContractOverridesPayload(old).data, old);
  const current = { ...old, rev: '0012' };
  assert.deepEqual(validateContractOverridesPayload(JSON.stringify(current)).data, current);
  assert.deepEqual(validateContractOverridesPayload({ ...old.overrides, updatedAt: 2, rev: '0012' }).data, current);
  for (const rev of [12, '', '12x', null]) {
    assert.equal(validateContractOverridesPayload({ ...old, rev }).code, 'INVALID_INPUT');
  }
});

test('discovery requests only the configured HTML route and caps unique script and rsrcMap URLs', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const origin = 'https://www.facebook.com';
  const routePath = '/settings?tab=pages';
  const html = `<a href="${cdn}ignored.js">link</a><script src="${cdn}bad.jsx"></script>
    <script src="${cdn}a.js"></script><script type="application/json">${JSON.stringify({ rsrcMap: {
      one: { src: cdn + 'a.js' }, two: { src: cdn + 'b.js?x=1' }, three: { src: cdn + 'c.js' }
    } }).replaceAll('/', '\\/')}</script>`;
  const result = await healing.discoverDocIdBundleUrls({
    friendlyName: 'Foo$', origin, routePath, signal, maxBundles: 2,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, url: origin + '/settings/', text: async () => html };
    }
  });
  assert.deepEqual(result, { ok: true, data: [cdn + 'a.js', cdn + 'b.js?x=1'] });
  assert.deepEqual(calls, [{
    url: origin + routePath,
    options: {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      credentials: 'include', cache: 'no-store', redirect: 'follow', signal
    }
  }]);
  assert.equal(calls[0].options.signal, signal);
});

const authFailure = {
  ok: false, code: 'READ_FAILED', message: '目标页面需要登录或安全重验，暂无法自动提取静态脚本'
};

test('discovery rejects foreign and authentication redirects before reading the page', async () => {
  const origin = 'https://business.facebook.com';
  let reads = 0;
  for (const url of [
    'https://www.facebook.com/settings', origin + '/login?next=/settings', origin + '/CHECKPOINT/',
    origin + '/security/twofactor/reauth/', origin + '/two_step_verification', origin + '/reauth/'
  ]) {
    const result = await healing.discoverDocIdBundleUrls({
      friendlyName: 'Foo',
      fetchImpl: async () => ({
        ok: true, status: 200, url,
        async text() { reads++; return `<script src="${cdn}a.js"></script>`; }
      })
    });
    assert.deepEqual(result, authFailure, url);
  }
  assert.equal(reads, 0);
});

test('discovery distinguishes authentication HTML from a page without bundles', async () => {
  const discover = html => healing.discoverDocIdBundleUrls({
    friendlyName: 'Foo', fetchImpl: async () => new Response(html)
  });
  assert.deepEqual(await discover('<form action="/login/">'), authFailure);
  assert.deepEqual(await discover('<meta http-equiv="refresh" content="0;url=/checkpoint/">'), authFailure);
  assert.deepEqual(await discover(`<a href="${cdn}a.js">link</a>`), {
    ok: false, code: 'CONTRACT_UNCONFIGURED', message: '未找到可用的静态脚本地址'
  });
});

test('discovery reports inaccessible and unsuccessful HTTP responses without retrying', async () => {
  for (const status of [401, 403, 429, 404, 500]) {
    let calls = 0;
    const result = await healing.discoverDocIdBundleUrls({
      friendlyName: 'Foo', fetchImpl: async () => { calls++; return new Response('', { status }); }
    });
    assert.deepEqual(result, {
      ok: false, code: 'READ_FAILED',
      message: [401, 403, 429].includes(status) ? '无法访问静态脚本目录' : '读取静态脚本目录失败'
    });
    assert.equal(calls, 1);
  }
});

test('discovery rejects invalid input, aborts and network failures without throwing', async () => {
  let calls = 0;
  const discover = options => healing.discoverDocIdBundleUrls({
    friendlyName: 'Foo', fetchImpl: async () => { calls++; throw Error('offline'); }, ...options
  });
  for (const input of [null, undefined]) {
    assert.equal((await healing.discoverDocIdBundleUrls(input)).code, 'INVALID_INPUT');
  }
  assert.equal((await discover({ origin: 'https://www.facebook.com.example.org' })).code, 'INVALID_INPUT');
  assert.equal((await discover({ routePath: '//example.org' })).code, 'INVALID_INPUT');
  assert.equal((await discover({ signal: AbortSignal.abort() })).code, 'IDENTITY_UNVERIFIED');
  assert.equal(calls, 0);
  assert.equal((await discover({})).code, 'READ_FAILED');
  assert.equal(calls, 1);
  const malformed = await discover({
    fetchImpl: async () => ({ ok: true, status: 200, url: 'invalid', text: async () => '' })
  });
  assert.equal(malformed.code, 'READ_FAILED');
});

test('discovery respects cancellation during fetch and after the HTML read', async () => {
  const pending = new AbortController();
  const aborted = await healing.discoverDocIdBundleUrls({
    friendlyName: 'Foo', signal: pending.signal,
    fetchImpl: async () => {
      pending.abort();
      pending.signal.throwIfAborted();
    }
  });
  assert.equal(aborted.code, 'IDENTITY_UNVERIFIED');
  const controller = new AbortController();
  const result = await healing.discoverDocIdBundleUrls({
    friendlyName: 'Foo', signal: controller.signal,
    fetchImpl: async () => ({
      ok: true, status: 200,
      async text() { controller.abort(); return `<script src="${cdn}a.js"></script>`; }
    })
  });
  assert.equal(result.code, 'IDENTITY_UNVERIFIED');
});

test('failed persistence never publishes an override or prevents a later retry', async () => {
  const storageArea = memoryStorage();
  const save = storageArea.set;
  storageArea.set = async () => { throw Error('storage unavailable'); };
  const updates = [];
  const healer = healing.createDocIdSelfHealer({
    storageArea, fetchImpl: fakeBundles([]), sessionAdapter: { setOverrides: value => updates.push(value) }
  });
  assert.equal((await healer.healOperation(operation)).code, 'CONFIG_UNAVAILABLE');
  assert.equal(updates.length, 0);
  storageArea.set = save;
  assert.equal((await healer.healOperation(operation)).ok, true);
  assert.equal(updates.length, 1);
});

function fakeBundles(calls) {
  return async (url, options) => {
    calls.push({ url, credentials: options.credentials });
    if (url.startsWith(cdn)) {
      const name = url.slice(cdn.length, -3);
      return new Response(moduleText(name, name === 'Foo' ? '123456' : '654321'));
    }
    if (url !== 'https://business.facebook.com/latest/settings/pages') throw Error('unexpected route');
    return new Response(`<script src="${cdn}Foo.js"></script><script src="${cdn}Bar.js"></script>`);
  };
}

test('concurrent identical heals share one lookup and publish one persisted update immediately', async () => {
  const calls = [], updates = [];
  const storageArea = memoryStorage();
  const healer = healing.createDocIdSelfHealer({
    storageArea, fetchImpl: fakeBundles(calls), now: () => 42,
    sessionAdapter: { setOverrides: overrides => updates.push(overrides) }
  });
  const args = { ...operation, rev: '123' };
  const [a, b] = await Promise.all([healer.healOperation(args), healer.healOperation(args)]);
  const stored = (await readContractOverrides({ storageArea })).data;
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  assert.equal(a.data.docId, '123456');
  assert.deepEqual(a.data.overrides, stored);
  assert.equal(stored.updatedAt, 42);
  assert.equal(stored.rev, '123');
  assert.deepEqual(updates, [{ resolveBmPage: { friendlyName: 'Foo', docId: '123456' } }]);
  assert.deepEqual(calls.map(call => call.credentials), ['include', 'omit']);
  await healer.healOperation(operation);
  assert.equal(calls.length, 4);
  assert.equal((await readContractOverrides({ storageArea })).data.rev, '123');
});

test('parallel query keys keep both entries in storage and on the adapter', async () => {
  const storageArea = memoryStorage();
  let active;
  const healer = healing.createDocIdSelfHealer({
    storageArea, fetchImpl: fakeBundles([]), sessionAdapter: { setOverrides: value => { active = value; } }
  });
  await Promise.all([
    healer.healOperation({ ...operation, queryKey: 'first' }),
    healer.healOperation({ ...operation, queryKey: 'second', friendlyName: 'Bar' })
  ]);
  assert.deepEqual(active.resolveBmPage.queries, {
    first: { friendlyName: 'Foo', docId: '123456' }, second: { friendlyName: 'Bar', docId: '654321' }
  });
  assert.deepEqual((await readContractOverrides({ storageArea })).data.overrides, active);
});

test('abort before a bundle returns prevents publication and revision writes', async () => {
  const controller = new AbortController();
  const storageArea = memoryStorage(), calls = [];
  const healer = healing.createDocIdSelfHealer({
    storageArea, fetchImpl: async (url, options) => {
      if (url.startsWith(cdn)) controller.abort();
      return fakeBundles(calls)(url, options);
    }
  });
  const result = await healer.healOperation({ ...operation, rev: '22', signal: controller.signal });
  assert.equal(result.code, 'IDENTITY_UNVERIFIED');
  assert.equal(calls.length, 2);
  assert.deepEqual((await readContractOverrides({ storageArea })).data, { version: 1, updatedAt: 0, overrides: {} });
});

const readJSON = path => JSON.parse(readFileSync(new URL('../extension/' + path, import.meta.url), 'utf8'));

async function sessionFixture({ rev, wrongAccount = false, fallback = false, respond } = {}) {
  const storageArea = memoryStorage();
  const requests = [];
  const env = await createEnvironment({
    storageArea, readJSON, cookiesApi: { get: async () => ({ value: '1' }) },
    fetchImpl: async (request, options) => {
      const url = new URL(request);
      const modules = url.searchParams.get('modules');
      requests.push(modules ?? url.pathname.replace(/^\/v\d+\.\d+/, ''));
      if (modules === 'AdsCanvasComposerDialog.react') {
        if (fallback) return Response.json({});
        return Response.json({
          access_token: 'EAAImock', __rev: rev, dtsg: { token: 'mock' }, modules: [['LSD', [], { token: 'mock' }]]
        });
      }
      if (fallback && url.hostname === 'adsmanager.facebook.com') {
        return new Response(`{"accessToken":"EAABmock","__rev":"${rev}","dtsg":{"token":"mock"}}
          ["LSD",[],{"token":"mock"}]`);
      }
      if (url.pathname.endsWith('/me')) return Response.json({ id: wrongAccount ? '2' : '1', name: 'Sample' });
      if (url.pathname.endsWith('/businesses')) return Response.json({ data: [{ id: '3', name: 'Example' }] });
      if (respond) return respond(url, options);
      throw Error('unexpected request');
    }
  });
  return { adapter: env.adapterFor('live'), storageArea, requests };
}

test('verified session accepts normalized reads and sharePixel without fetching a missing revision', async () => {
  const { adapter, requests } = await sessionFixture();
  const result = await adapter.execute('verifyIdentity', {});
  assert.equal(result.ok, true, result.message);
  await nextTurn();
  for (const name of ['listPixels', 'readAssignmentAccount']) {
    const contract = adapter.availability(name).data;
    assert.deepEqual(contract.fallbackTokens, ['EAAI']);
    assert.equal(contract.fallbackToken, undefined);
  }
  assert.equal(adapter.availability('sharePixel').ok, true);
  assert.deepEqual(adapter.availability('inviteBmMember').data.fallbackTokens, ['EAAB']);
  assert.equal(requests.length, 3);
});

for (const fallback of [false, true]) {
  test(`verifyIdentity loads stored overrides immediately without speculative requests (fallback=${fallback})`, async () => {
    const { adapter, storageArea, requests } = await sessionFixture({ rev: '456', fallback });
    const stored = {
      version: 1, updatedAt: 42, rev: '123',
      overrides: { resolveBmPage: { docId: '654321' }, claimBmPage: { docId: '123456' } }
    };
    await storageArea.set({ [healing.CONTRACT_OVERRIDES_STORAGE_KEY]: stored });
    const identity = await adapter.execute('verifyIdentity', {});
    assert.equal(identity.ok, true, identity.message);
    for (const [name, entry] of Object.entries(stored.overrides)) {
      assert.equal(adapter.availability(name).data.graphql.docId, entry.docId);
    }
    await nextTurn();
    assert.deepEqual(requests, [
      'AdsCanvasComposerDialog.react',
      ...(fallback ? ['/adsmanager/manage/campaigns'] : []),
      '/me', '/me/businesses'
    ]);
    assert.deepEqual((await readContractOverrides({ storageArea })).data, stored);
  });
}

test('an identity mismatch cannot start discovery', async () => {
  const { adapter, requests } = await sessionFixture({ rev: '123', wrongAccount: true });
  assert.equal((await adapter.execute('verifyIdentity', {})).ok, false);
  await nextTurn();
  assert.deepEqual(requests, ['AdsCanvasComposerDialog.react', '/me']);
});

for (const code of [1675004, 1675012]) {
  test(`the live adapter discovers and retries an expired query on demand (${code})`, async () => {
    const docIds = [];
    const { adapter, storageArea, requests } = await sessionFixture({
      rev: '456',
      respond(url, { body }) {
        if (url.pathname === '/api/graphql/') {
          docIds.push(body.get('doc_id'));
          return Response.json(docIds.length === 1
            ? { errors: [{ code }] }
            : { data: { page: { id: '444', profile_id: '333' } } });
        }
        if (url.pathname === '/latest/settings/pages') return new Response(`<script src="${cdn}page.js"></script>`);
        if (url.href === cdn + 'page.js') return new Response(moduleText(graphql.friendlyName, '888888'));
        throw Error('unexpected request');
      }
    });
    assert.equal((await adapter.execute('verifyIdentity', {})).ok, true);
    const { graphql } = adapter.availability('resolveBmPage').data;
    const result = await adapter.execute('resolveBmPage',
      { readback: true, profileId: '333', pageInternalId: '444' },
      { mode: 'live', accountId: '1', bmId: '3' });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(requests.slice(3), [
      '/api/graphql/', '/latest/settings/pages', '/rsrc.php/v4/page.js', '/api/graphql/'
    ]);
    assert.deepEqual(docIds, [graphql.docId, '888888']);
    assert.equal(adapter.availability('resolveBmPage').data.graphql.docId, '888888');
    assert.equal((await readContractOverrides({ storageArea })).data.overrides.resolveBmPage.docId, '888888');
  });
}
