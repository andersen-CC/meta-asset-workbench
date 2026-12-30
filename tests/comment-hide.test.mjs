import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createCommentController, registerCommentHide } from '../extension/comment-hide.mjs';
import { openCommentGraph } from '../extension/transports/comment-hide.mjs';
import { ENVIRONMENT_KEY, CONNECTION_KEY } from '../extension/runtime-config.mjs';

const page = { id:'10', profileId:'11' };
const start = { action:'once', accountId:'1', pages:[page] };
const status = { action:'status', accountId:'1' };
const wake = { action:'wake' };
const comment = (id, author = '7') => ({ id, from:{id: author}, is_hidden:false });

function fixture() {
  const store = { [ENVIRONMENT_KEY]: {mode:'live'} };
  const f = { user:'1', store, alarm:null, time:100, writes:[], reads:[], rows:[comment('30')] };
  f.api = {
    storage:{ local:{
      get:async () => structuredClone(store),
      set:async data => { Object.assign(store, structuredClone(data)); }
    }},
    alarms:{
      create:async (_, alarm) => { f.alarm = alarm.periodInMinutes; },
      clear:async () => { f.alarm = null; }
    }
  };
  f.provider = {
    getCurrentUserId:async () => f.user, getActiveProfileId:async () => null, getSessionRevision:()=>0,
    getIdentityToken:async () => ({ok:true,data:{accountId:'1',token:'mock-user'}})
  };
  f.request = async (url, opt) => {
    const path = url.pathname.split('/').slice(2).join('/');
    const token = opt.body.get('access_token');
    const after = opt.body.get('after');
    assert.equal(url.origin, 'https://adsmanager-graph.facebook.com');
    assert.equal(opt.redirect, 'error');
    assert.equal(opt.credentials, 'include');
    assert.equal(opt.method,'POST');
    assert.ok(!url.href.includes('mock-'));
    const reply = json => new Response(JSON.stringify(json));
    if (!opt.body.has('method')) {
      assert.deepEqual([...opt.body.keys()],['is_hidden','access_token']);
      assert.equal(opt.body.get('is_hidden'),'true');
      assert.equal(token,'mock-page');
      f.writes.push(path);
      if (f.onWrite) return f.onWrite(path, opt);
      f.rows.find(row => row.id === path).is_hidden = true;
      return reply({success:true});
    }
    f.reads.push([path,after]);
    assert.equal(opt.body.get('method'),'get');
    if (path === 'me') return reply({id:token === 'mock-user' ? '1' : (f.actor ?? '10')});
    if (path === 'me/accounts') {
      assert.equal(opt.body.get('fields'),'id,tasks');
      return reply({data:[{id:'10',tasks:f.tasks || ['MODERATE']},{id:'22',tasks:['MODERATE']}]});
    }
    if (path === '10') {
      assert.equal(opt.body.get('fields'),'id,access_token');
      assert.equal(token,'mock-user');
      return reply({id:f.tokenOwner || '10',access_token:'mock-page'});
    }
    assert.equal(token,'mock-page');
    if (path === '10/ads_posts') return reply({data:[{id:f.post || '10_20'}]});
    if (path === '10/published_posts') return reply({data:[{id:'10_20'},{id:'10_21'}]});
    if (path === '10_21/comments') return reply({data:[]});
    if (path === '10_20/comments') {
      assert.equal(opt.body.get('filter'),'stream');
      const i = Number(after || 0);
      const data = f.rows.slice(i,i+50);
      if (f.onRead) f.onRead();
      return reply({data, ...(i+50 < f.rows.length ? {paging:{
        next:'https://other.invalid/ignore?access_token=mock-secret',cursors:{after:String(i+50)}
      }}:{})});
    }
    return reply(f.rows.find(row => row.id === path) || {error:{code:100}});
  };
  f.reconnect = () => {
    f.dispatch = createCommentController(f.api, {
      provider:f.provider, now:()=>f.time, delay:async()=>{},
      connect: opts=>openCommentGraph({...opts, fetchImpl:f.request})
    });
  };
  f.reconnect();
  f.job = () => store['meta.comment-hide.v1'];
  f.until = async condition => {
    for(let i=0;i<500;i++) { await tick(); if(condition()) return; }
    assert.fail('task timeout: '+JSON.stringify(await f.dispatch(status)));
  };
  f.finish = () => f.until(()=>!f.job()?.running);
  return f;
}

test('selected Page only, replies, self protection, duplicates, partial data and no persisted credentials',async()=>{
  const f=fixture();
  f.rows.push({...comment('20_31'),parent:{id:'30'}},comment('32','10'),comment('33','11'),
    {...comment('34'),is_hidden:true},{id:'35',is_hidden:false},{id:'36',from:{id:'7'}});
  await f.dispatch({...start,pages:[page,page,{id:'12'}]});
  await f.finish();
  const s=await f.dispatch(status);
  assert.deepEqual(f.writes,['30','20_31']);
  assert.equal(f.reads.filter(([path])=>path==='10').length,1);
  assert.equal(f.reads.some(([path])=>path==='22'||path==='12'),false);
  assert.equal(s.hidden,2);
  assert.equal(s.skipped,3);
  assert.equal(s.failed,3);
  assert.equal(s.posts,2);
  assert.equal(f.alarm,null);
  assert.ok(!JSON.stringify(f.store).includes('mock-'));
  assert.equal(await f.dispatch({...status,accountId:'99'}),undefined);
});

test('disabled by default, one active sweep, 15 minute repeat finds new replies, stop persists',async()=>{
  const f=fixture();
  await f.dispatch(wake);
  assert.equal(f.reads.length,0);
  await f.dispatch({...start,action:'auto'});
  await assert.rejects(f.dispatch(start),/已有/);
  await f.finish();
  assert.equal(f.alarm,15);
  f.reconnect();
  f.rows.push(comment('31'));
  await f.dispatch(wake);
  await tick();
  assert.equal(f.writes.length,1);
  f.time+=15*60000;
  await f.dispatch(wake);
  await f.finish();
  assert.deepEqual(f.writes,['30','31']);
  await f.dispatch({...status,action:'stop'});
  assert.equal(f.alarm,null);
  f.rows.push(comment('32'));
  f.time+=16*60000;
  await f.dispatch(wake);
  assert.equal(f.writes.length,2);
});

test('more than 500 comments, restart, bounded bursts and no repeated writes',async()=>{
  const f=fixture();
  f.rows=Array.from({length:505},(_,i)=>comment(String(i+100)));
  await f.dispatch(start);
  let previous=0;
  for(let i=0;i<16;i++){
    await tick();
    const s=await f.dispatch(status);
    assert.ok(f.writes.length-previous<=40);
    previous=f.writes.length;
    if(!s.running)break;
    assert.equal(f.alarm,1);
    assert.ok(!JSON.stringify(f.store).includes('mock-'));
    f.reconnect();
    await f.dispatch(wake);
  }
  assert.equal(f.writes.length,505);
  assert.equal(new Set(f.writes).size,505);
  assert.equal(f.job().hidden,505);
  assert.equal(f.job().skipped,0);
  assert.equal(f.job().running,false);
});

test('duplicate IDs are handled once and a personal stop disarms only that account',async()=>{
  const f=fixture();
  f.rows.push(comment('30'),comment('32','10'),comment('32','10'));
  await f.dispatch({...start,action:'auto'});
  await f.finish();
  assert.deepEqual(f.writes,['30']);
  assert.equal(f.job().skipped,1);
  await assert.rejects(f.dispatch({action:'pause',accountId:'2'}));
  assert.equal(f.alarm,15);
  await f.dispatch({...status,action:'pause'});
  assert.equal(f.job().paused,true);
  assert.equal(f.alarm,null);
  assert.match(f.job().message,/安全暂停/);
  await f.dispatch(wake);
  assert.equal(f.writes.length,1);
});

test('never write in a fixture, different channel, mismatched identity, missing permissions or foreign post',async()=>{
  for(const change of [f=>f.store[ENVIRONMENT_KEY].mode='fixture',f=>f.store[CONNECTION_KEY]={},f=>f.user='9']){
    const f=fixture();change(f);
    await assert.rejects(f.dispatch(start));
    assert.equal(f.reads.length,0);
  }
  for(const change of [f=>f.actor='12',f=>f.tokenOwner='22',f=>f.post='12_1',f=>f.tasks=['ADVERTISE'],f=>f.onRead=()=>f.user='2']){
    const f=fixture();change(f);
    await f.dispatch(start);
    await f.finish();
    assert.equal(f.writes.length,0);
    assert.equal(f.job().paused,true);
  }
});

test('HTTP 200 business errors, lost replies or missing read-back pause without retrying',async()=>{
  for (const code of [80001,190,459,368,200,0,-1]){
    const f=fixture();
    f.rows.push(comment('31'));
    f.onWrite=async()=>{
      if(code===-1) throw new Error('network');
      return new Response(JSON.stringify(code ? {error:{code}} : {success:true}));
    };
    await f.dispatch({...start,action:'auto'});
    await f.finish();
    assert.equal(f.job().paused,true);
    assert.equal(f.job().hidden,0);
    assert.equal(f.job().failed,code>0?1:0);
    assert.equal(!!f.job().pending,code<=0);
    assert.equal(f.alarm,null);
    await f.dispatch(wake);
    assert.deepEqual(f.writes,['30']);
  }
});

test('a Graph read failure identifies its step without saving server text or credentials',async()=>{
  const f=fixture();
  const original=f.request;
  f.request=async (url,options)=>url.pathname.endsWith('/ads_posts')
    ? Response.json({error:{code:1,error_subcode:99,message:'mock-private'}},{status:500})
    : original(url,options);
  await f.dispatch(start);
  await f.finish();
  assert.match(f.job().message,/读取广告帖.*HTTP 500.*1\/99/);
  assert.equal(JSON.stringify(f.store).includes('mock-'),false);
  assert.equal(f.writes.length,0);
  assert.equal(f.alarm,null);
});

test('worker recovers a submitted write by reading first, never by resubmitting',async()=>{
  const f=fixture();
  f.onWrite=async()=>{f.rows[0].is_hidden=true;throw new Error('offline');};
  await f.dispatch(start);
  await f.finish();
  Object.assign(f.job(),{running:true,paused:false}); // simulate termination after remote commit
  f.reconnect();
  await f.dispatch(wake);
  await f.finish();
  assert.deepEqual(f.writes,['30']);
  assert.equal(f.job().hidden,1);
  assert.equal(f.job().skipped,0);
});

test('stop aborts a hanging request and prevents the next write',async()=>{
  const f=fixture();
  f.rows.push(comment('31'));
  f.onWrite=(_,opt)=>new Promise((_,reject)=>opt.signal.addEventListener('abort',()=>reject(opt.signal.reason)));
  await f.dispatch({...start,action:'auto'});
  await f.until(()=>f.writes.length===1);
  const s=await f.dispatch({...status,action:'stop'});
  assert.equal(s.running||s.auto||s.paused,false);
  assert.equal(f.alarm,null);
  assert.deepEqual(f.writes,['30']);
});

test('background ignores foreign senders, incognito, arbitrary operations and unrelated alarms',async()=>{
  const f=fixture();
  let message,alarm;
  f.api.runtime={id:'ext',getURL:()=> 'chrome-extension://ext/workbench.html',onMessage:{addListener:fn=>message=fn}};
  f.api.alarms.onAlarm={addListener:fn=>alarm=fn};
  registerCommentHide(f.api);
  const sender={id:'ext',url:f.api.runtime.getURL()};
  for (const src of [{...sender,id:'other'},{...sender,url:'https://example.org/'},{...sender,tab:{incognito:true}}]){
    assert.equal(message({...start,type:'comment-hide'},src,()=>assert.fail()),undefined);
  }
  assert.equal(message({...start,type:'comment-hide',action:'delete'},sender,()=>assert.fail()),undefined);
  alarm({name:'unrelated'});
  await tick();
  assert.equal(f.job(),undefined);
});
