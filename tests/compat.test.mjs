import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMetaSessionTransport } from '../extension/meta-session-transport.mjs';
import { createWorkbenchLauncher } from '../extension/open-workbench.mjs';
import { restrictStorageAccess } from '../extension/storage-access.mjs';
import { loadPreferences, setGraphConnection } from '../extension/runtime-config.mjs';
import { createRememberedPasswordStore } from '../extension/transports/password-envelope.mjs';
import { parseAbsoluteUrl, normalizePageInfo } from '../extension/transports/session-base.mjs';

const settings = {
  graphBaseUrl: 'https://graph.facebook.com/v25.0',
  accountId: '1', bmId: '2', accessToken: 'mock'
};

test('pixel share precheck reads the partner page without URL.parse and refuses a wrong asset', async () => {
  const { reads } = JSON.parse(readFileSync(new URL('../extension/config/session-contracts.json', import.meta.url)));
  const sessionProvider = {
    getCurrentUserId: async () => '1',
    getWebSession: async () => ({ok:true,data:{eaai:'mock',fbDtsg:'mock',lsd:'mock'}}),
    invalidate() {}
  };
  const partition = {partner_agencies:{edges:[],page_info:{has_next_page:false}}};
  const html = '<script type="application/json" data-sjs>' + JSON.stringify({
    id:'4', business_id:'2', fullControlPartners:partition, partialAccessPartners:partition, pendingPartners:partition
  }) + '</script>';
  let mismatch = false;
  let loads = 0;
  const transport = createMetaSessionTransport({sessionProvider,fetchImpl:async (request,options) => {
    const url = new URL(request);
    if (url.pathname.endsWith('/me')) return Response.json({id:'1',name:'test'});
    if (url.pathname.endsWith('/businesses')) return Response.json({data:[{id:'2',name:'test'}]});
    if (options.method === 'POST') {
      const variables = JSON.parse(new URLSearchParams(options.body).get('variables'));
      if (variables.assetID) return Response.json({data:{business_object_rendered_in_ui:{
        __typename:'OffsiteSignalContainerBusinessObject',id:'4',primary_container_id:'5'
      }}});
      return Response.json({data:{node:{id:'2',connected_objects:{
        edges:[{node:{assetType:'PIXEL',business_object_id:'4',business_object_ui_id:'5'}}],
        page_info:{has_next_page:false,end_cursor:null}
      }}}});
    }
    loads++;
    if (mismatch) url.searchParams.set('selected_asset_id','99');
    return Object.defineProperty(new Response(html), 'url', {value:url.href});
  }});
  const original = globalThis.URL;
  try {
    globalThis.URL = class extends original { static parse = undefined; };
    const identity = await transport({operation:'verifyIdentity',contract:reads.verifyIdentity});
    assert.equal(identity.ok,true,identity.message);
    const query = {operation:'readShareEvidence',contract:reads.readShareEvidence,
      context:{...identity.data,mode:'live'},input:{sourceBmId:'2',targetBmId:'3',pixelId:'5'}};
    const result = await transport(query);
    assert.equal(result.ok,true,result.message);
    assert.equal(result.data.agencyListed,false);
    mismatch = true;
    const bad = await transport(query);
    assert.equal(bad.ok,false);
    assert.match(bad.message,/归属参数/);
    assert.equal(loads,2);
  } finally {
    globalThis.URL = original;
  }
});

for (const [label, unsupportedMethod] of [
  ['missing', undefined],
  ['returns no confirmation', () => undefined],
  ['throws', () => { throw new Error('unsupported'); }],
  ['rejects', async () => { throw new Error('denied'); }]
]) {
  test(`storage restriction ${label}: preferences work but secrets are never written`, async () => {
    let writes = 0;
    const storageArea = {
      setAccessLevel: unsupportedMethod,
      async get(key) { return { [key]: { mode: 'fixture' } }; },
      async set() { writes++; }
    };
    assert.equal(await restrictStorageAccess(storageArea), false);
    assert.deepEqual(await loadPreferences(storageArea), { mode: 'fixture' });
    const store = createRememberedPasswordStore({ accountId: '1', storageArea });
    assert.equal((await store.save('example')).code, 'CONFIG_UNAVAILABLE');
    assert.equal((await setGraphConnection(settings, { storageArea })).code, 'CONFIG_UNAVAILABLE');
    assert.equal(writes, 0);
  });

  test(`getContexts ${label}: one fallback tab for simultaneous clicks`, async () => {
    const tabs = [];
    const launch = createWorkbenchLauncher({
      runtime: { getURL: () => 'workbench.html', getContexts: unsupportedMethod },
      tabs: { create: async props => tabs.push(props) }
    });
    await Promise.all([launch({ windowId: 3 }), launch({ windowId: 3 })]);
    assert.deepEqual(tabs, [{ url: 'workbench.html', active: true, windowId: 3 }]);
  });
}

test('supported storage restricts before saving each secret', async () => {
  const events = [];
  const storageArea = {
    async setAccessLevel({ accessLevel }) { events.push(accessLevel); },
    async set() { events.push('save'); }
  };
  const store = createRememberedPasswordStore({ accountId: '1', storageArea });
  assert.equal((await store.save('example')).ok, true);
  assert.equal((await setGraphConnection(settings, { storageArea })).ok, true);
  assert.deepEqual(events, ['TRUSTED_CONTEXTS', 'save', 'TRUSTED_CONTEXTS', 'save']);
});

test('supported getContexts reuses the existing workbench', async () => {
  const focus = [];
  const launch = createWorkbenchLauncher({
    runtime: {
      getURL: () => 'workbench.html',
      getContexts: async () => [{ documentUrl: 'workbench.html#page', tabId: 8, windowId: 5 }]
    },
    tabs: { update: async id => focus.push(id) },
    windows: { update: async id => focus.push(id) }
  });
  await launch({ windowId: 3 });
  assert.deepEqual(focus, [8, 5]);
});

test('pre-126 URL constructor keeps absolute URL and pagination checks intact', () => {
  const OriginalURL = globalThis.URL;
  try {
    globalThis.URL = class extends OriginalURL { static parse = undefined; };
    const edgePath = '/1/related';
    const valid = 'https://adsmanager-graph.facebook.com/1/related?after=next&business=2';
    const check = next => normalizePageInfo(
      { paging: { next, cursors: { after: 'next' } } },
      { edgePath, businessId: '2' }
    );
    assert.equal(parseAbsoluteUrl('not a URL'), null);
    assert.equal(parseAbsoluteUrl('/relative'), null);
    assert.equal(parseAbsoluteUrl(valid).pathname, edgePath);
    assert.deepEqual(check(valid), { has_next_page: true, end_cursor: 'next' });
    for (const invalid of [
      '/relative', valid.replace('https:', 'http:'), valid.replace('related', 'other'),
      valid.replace('business=2', 'business=3'), valid.replace('next', 'old'),
      valid + '&after=next', valid + '&business=2'
    ]) assert.equal(check(invalid).has_next_page, undefined);
  } finally {
    globalThis.URL = OriginalURL;
  }
});
