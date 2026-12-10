const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {compileFunction} = require('node:vm');
const {mockStore, until} = require('./speed-slot-local-fixture.cjs');
const source = fs.readFileSync('speed-calculator-folder/speed-calculator.html','utf8')
  .match(/<script id="speed-record-code">([\s\S]*?)<\/script>/)[1];
const history = compileFunction(source + '\nreturn globalThis.SpeedRecordHistory;', ['globalThis'])({});
const boundary = Date.parse('2027-02-07T19:00:00+09:00');
const hells = [90,95,100,150,200,250].map((level,i) => ({level,pt:123456*(i+1)}));
const slots = Object.fromEntries(history.ids.map((id,i) => [id,{name:'編成😀',intervalSec:i+0.5,
  hellTimesSec:Object.fromEntries(hells.map(({level},n)=>[level, n===0 && i===0 ? 0 : level+i]))}]));
const rates = (hell,battle,interval) => {
  const totalCycleSec = battle+interval;
  const clearsPerHour = 3600/totalCycleSec;
  return {totalCycleSec,clearsPerHour,honorPerHour:clearsPerHour*hell.pt};
};
const snapshot = now => history.snapshot(history.eventAt(now),now,slots.slot1,hells,rates);
const emptyToken = '[0,null,false]';

test('event selection follows the JST start, including later dates and a different browser zone', () => {
  const oldZone=process.env.TZ;
  try {
    process.env.TZ='America/Los_Angeles';
    assert.equal(history.eventAt(boundary-1000).round,85);
    for (const date of [boundary,boundary+864e5, Date.parse('2030-01-01T00:00:00Z')]) {
      assert.equal(history.eventAt(date).round,86);
      assert.equal(history.eventAt(date).element,'wind');
    }
  } finally {
    if (oldZone===undefined) delete process.env.TZ; else process.env.TZ=oldZone;
  }
});

test('one snapshot holds slot1 and unrounded numbers without storing either unused setting', () => {
  const record = snapshot(boundary-1000);
  assert.deepEqual(Object.keys(record.slots),history.ids);
  assert.equal(record.schemaVersion,1);
  assert.equal(record.id,'85');
  assert.equal(record.recordedAt,boundary-1000);
  const slot = record.slots.slot1;
  assert.equal(slot.name,'編成😀');
  assert.equal(slot.intervalSec,slots.slot1.intervalSec);
  for (const hell of hells) {
    const battle = slots.slot1.hellTimesSec[hell.level];
    const expected = rates(hell,battle,slot.intervalSec);
    assert.deepEqual(slot.levels[hell.level], battle ? [battle,expected.totalCycleSec,
      expected.honorPerHour,expected.clearsPerHour] : [0,null,null,null]);
    assert.equal(record.baseHonor[hell.level],hell.pt);
  }
  for (const id of ['slot2','slot3']) {
    assert.equal(record.slots[id].name,'未記録');
    assert.equal(record.slots[id].intervalSec,0);
    assert.deepEqual(Object.values(record.slots[id].levels),hells.map(() => [0,null,null,null]));
  }
  const frozen = structuredClone(record);
  hells[0].pt = 1;
  slots.slot1.name = '変更';
  assert.deepEqual(record,frozen);
  hells[0].pt = 123456;
  slots.slot1.name = '編成😀';
});

function server(profileId, founder, initial = {}) {
  const cloud = structuredClone(initial), sent = [];
  let notify;
  return {cloud,sent, client:{
    getIdentity: async()=>({profileId,active:true}),
    openSpeedRecords:async()=>({profileId,founder,
      subscribe(receive) { notify = () => receive(structuredClone(cloud)); notify(); return () => {}; },
      async commit(id, edit) {
        sent.push([id, structuredClone(edit)]);
        let latest = cloud[id] ?? null;
        if (latest?.operationId === edit.id) return {latest,conflict:false};
        if ((latest?.revision ?? 0) !== edit.base && (!latest || latest.operationId !== edit.predecessor)) {
          return {latest,conflict:true};
        }
        if (!latest?.record && !edit.record) return {latest,conflict:false};
        latest=cloud[id]={revision:(latest?.revision ?? 0)+1,operationId:edit.id,record:edit.record};
        notify();
        return {latest,conflict:false};
      }
    })
  }};
}

test('offline and reload preserve the original round, date and ID; old confirmation is rejected', async () => {
  const scope = mockStore(), remote = server('owner',true);
  let state;
  const load = () => history.create(value => { state=value; },scope);
  let app=load();
  try {
    app.connect(remote.client);
    await until(()=>state.profile==='owner' && state.online);
    scope.navigator.onLine=false;
    const old=snapshot(boundary-1000);
    assert(await app.change('owner','85',emptyToken,old));
    const queued=app.state().pending[0];
    assert.equal(queued.record.recordedAt,boundary-1000);
    assert.equal(remote.sent.length,0);
    app.pause();
    app=load();
    app.connect(remote.client);
    assert.equal(state.pending[0].id,queued.id);
    assert.equal(history.eventAt(boundary).round,86);
    scope.navigator.onLine=true;
    app.resume();
    await until(()=>state.pending.length===0);
    assert.deepEqual(remote.cloud['85'].record,old);
    assert.equal(remote.sent[0][1].id,queued.id);
    assert.equal(remote.cloud['86'],undefined);
    const previous=state.versions['85'];
    assert(await app.change('owner','85',previous,snapshot(boundary-400)));
    await until(()=>remote.cloud['85'].revision===2 && state.pending.length===0);
    assert.equal(await app.change('owner','85',previous,null),false);
    assert(remote.cloud['85'].record);
  } finally { app.pause(); }
});

test('first founder imports eligible local history only once, and joining/switching keeps destinations separate', async () => {
  for (const founder of [true,false]) {
    const scope=mockStore(), a=server('A',founder), b=server('B',true);
    let state;
    const app=history.create(value=>{state=value;},scope);
    try {
      assert(await app.change(null,'85',null,snapshot(boundary-1),true));
      assert(await app.change(null,'86',null,snapshot(boundary),false));
      app.connect(a.client);
      await until(()=>state.profile==='A'&&state.online&&state.pending.length===0);
      assert.equal(!!a.cloud['85'],founder);
      assert.equal(a.cloud['86'],undefined);
      assert.equal(state.local['85'].record.round,85);
      assert.equal(state.local['86'].record.round,86);
      scope.navigator.onLine=false;
      assert(await app.change('A','86',emptyToken,snapshot(boundary)));
      const pending=state.pending[0].id;
      scope.navigator.onLine=true;
      app.connect(b.client);
      await until(()=>state.profile==='B'&&state.online);
      assert.deepEqual(b.sent,[]);
      assert.equal(await app.change('A','85',state.versions['85'],null),false);
      assert([...scope.data.values()].some(value=>value.includes(pending)));
    } finally { app.pause(); }
  }
});

test('founder initialization preserves both an existing record and its independent local version',async()=>{
  const record=snapshot(boundary-1), scope=mockStore();
  const cloud={85:{revision:1,operationId:'d'.repeat(32),record}};
  const remote=server('owner',true,cloud);
  let state;
  const app=history.create(value=>{state=value;},scope);
  try {
    await app.change(null,'85',null,snapshot(boundary-50),true);
    app.connect(remote.client);
    await until(()=>state.profile==='owner'&&state.online);
    assert.equal(state.records['85'].recordedAt,boundary-1);
    assert.equal(state.local['85'].record.recordedAt,boundary-50);
    assert.deepEqual(remote.sent,[]);
  } finally { app.pause(); }
});

test('lost reply followed by another device update holds the original snapshot for explicit resolution',async()=>{
  const scope=mockStore(), remote=server('owner',true);
  const original=snapshot(boundary-1000), successor=snapshot(boundary-500);
  let state, app=history.create(value=>{state=value;},scope);
  try {
    const dropReply={...remote.client, async openSpeedRecords() {
      const session=await remote.client.openSpeedRecords();
      return {...session, subscribe(receive) {
        let first=true;
        return session.subscribe(value=>{ if (first) {first=false; receive(value);} });
      }, async commit(...args) {
        await session.commit(...args); // Commit reaches the server; nothing reaches this browser.
        return new Promise(()=>{});
      }};
    }};
    app.connect(dropReply);
    await until(()=>state.online);
    assert(await app.change('owner','85',emptyToken,original));
    await until(()=>remote.cloud['85']?.revision===1);
    const operation=state.pending[0].id;
    app.pause();
    const phone=await remote.client.openSpeedRecords();
    await phone.commit('85',{id:'f'.repeat(32),base:1,record:successor});
    app=history.create(value=>{state=value;},scope);
    app.connect(remote.client);
    await until(()=>state.pending[0]?.conflict);
    assert.equal(state.pending[0].id,operation);
    assert.deepEqual(state.pending[0].record,original);
    assert.deepEqual(state.records['85'],successor);
    assert.deepEqual(remote.cloud['85'].record,successor);
    assert.equal(await app.change('owner','85',state.versions['85'],original),false);
    assert(await app.change('owner','85',state.versions['85'],original,false,true));
    await until(()=>remote.cloud['85'].revision===3 && state.pending.length===0);
    assert.deepEqual(remote.cloud['85'].record,original);
  } finally {app.pause();}
});

test('interrupted founder import keeps the selected destination across reload and account change',async()=>{
  const scope=mockStore();
  const a=server('A',true), b=server('B',true);
  const setItem=scope.localStorage.setItem;
  let state, app=history.create(value=>{state=value;},scope);
  await app.change(null,'85',null,snapshot(boundary-1),true);
  scope.localStorage.setItem=(key,value)=>{
    if (key.endsWith('profile:A')) throw Error('interrupted persistence');
    setItem(key,value);
  };
  try {
    app.connect(a.client);
    await until(()=>state.failed);
    app.pause();
    scope.localStorage.setItem=setItem;
    app=history.create(value=>{state=value;},scope);
    app.connect(b.client);
    await until(()=>state.profile==='B'&&state.online);
    assert.deepEqual(b.sent,[]);
    assert.equal(state.local['85'].record.round,85);
    app.connect(a.client);
    await until(()=>state.profile==='A'&&state.online&&state.pending.length===0);
    assert.equal(a.cloud['85'].record.round,85);
    assert.deepEqual(b.sent,[]);
  } finally {app.pause();}
});
