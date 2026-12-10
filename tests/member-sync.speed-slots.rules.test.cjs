const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {randomUUID} = require('node:crypto');
const {initializeTestEnvironment, assertFails} = require('@firebase/rules-unit-testing');
const firebase = require('firebase/compat/app');
require('firebase/compat/firestore');
const {createMemberSync, SPEED_SLOT_IDS} = require('../member-sync');

const defaults = () => Object.fromEntries(SPEED_SLOT_IDS.map((id, index) => [id, {
  name: '設定' + (index + 1), hellTimesSec: {90:10,95:20,100:45,150:70,200:90,250:240}, intervalSec: 3
}]));
const stamp = () => firebase.firestore.FieldValue.serverTimestamp();
const base = profile => 'memberProfiles/' + profile;
const path = (profile, id) => base(profile) + '/settings/' + id;
const slotPath = (profile, i) => path(profile, 'speedCalculatorSlot' + i);

async function fixture() {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
  const env = await initializeTestEnvironment({projectId: 'demo-gbf-meron-portal-rules',
    firestore: {host: '127.0.0.1', port: 8080, rules: fs.readFileSync('firestore.rules', 'utf8')}});
  const profile = randomUUID(), other = randomUUID();
  const identities = {}, dbs = {};
  const admin = fn => env.withSecurityRulesDisabled(ctx => fn(ctx.firestore()));
  const createdAt = firebase.firestore.Timestamp.fromMillis(1000);
  const linkedLater = firebase.firestore.Timestamp.fromMillis(2000);
  await admin(async db => {
    const batch = db.batch();
    for (const id of [profile, other]) batch.set(db.doc(base(id)), {status: 'active', createdAt});
    for (const [deviceId, profileId, status, linkedAt] of [
      ['pc', profile, 'active', createdAt], ['phone', profile, 'active', linkedLater],
      ['out', other, 'active', createdAt], ['revoked', profile, 'revoked', linkedLater]
    ]) {
      const uid = randomUUID();
      const identity = {profileId, deviceId, active: true};
      identities[deviceId] = {uid, ...identity};
      batch.set(db.doc('memberIdentities/' + uid), identity);
      batch.set(db.doc(base(profileId) + '/devices/' + deviceId), {status, linkedAt});
      dbs[deviceId] = env.authenticatedContext(uid).firestore();
    }
    await batch.commit();
  });
  dbs.guest = env.unauthenticatedContext().firestore();

  async function client(name) {
    const auth = {currentUser: {uid: identities[name].uid, isAnonymous: true}, setPersistence: async () => {},
      onAuthStateChanged(callback) { queueMicrotask(() => callback(this.currentUser)); return () => {}; }};
    const sdk = {apps: [], auth: {Auth: {Persistence: {LOCAL: 'local'}}}, firestore: firebase.firestore,
      initializeApp: () => ({auth: () => auth, firestore: () => dbs[name]})};
    const api = createMemberSync(sdk, {});
    await api.restoreAuthentication();
    return api;
  }
  return {env, profile, other, identities, dbs, admin, client};
}

test('slot migration is atomic across devices and preserves the legacy document', async () => {
  const {env, profile, dbs, client} = await fixture();
  try {
    const before = defaults().slot1;
    delete before.name;
    before.hellTimesSec[90] = 0;
    before.hellTimesSec[200] = 151;
    before.intervalSec = 7.2;
    const oldRef = dbs.pc.doc(path(profile, 'speedCalculator'));
    await oldRef.set({...before, schemaVersion: 1, revision: 1, createdAt: stamp(),
      updatedAt: stamp(), updatedByDeviceId: 'pc'});
    const old = (await oldRef.get()).data();
    const apis = await Promise.all(['pc', 'phone'].map(client));
    const [pc, phone] = await Promise.all(apis.map(api => api.openSpeedCalculatorSlots()));
    const alternative = defaults();
    alternative.slot1.name = '端末ローカル';
    alternative.slot2.intervalSec = 9;
    const [a, b] = await Promise.all([pc.initialize(defaults(), alternative), phone.initialize(defaults())]);
    assert.deepEqual(a, b);
    assert.deepEqual(a.slot1.hellTimesSec, before.hellTimesSec);
    assert.equal(a.slot1.intervalSec, 7.2);
    assert.equal(a.slot1.name, '設定1');
    assert.equal(a.slot2.intervalSec, 3);
    assert.equal(a.slot3.revision, 1);
    assert(a.slot1.createdAt.isEqual(a.slot2.createdAt) && a.slot2.createdAt.isEqual(a.slot3.createdAt));
    assert.deepEqual((await oldRef.get()).data(), old);

    // The old client can still use its original document after v2 migration.
    await apis[0].updateSpeedCalculatorField('hellTimesSec.200', 244);
    await Promise.all([
      pc.update('slot1', {name: '同じ編成'}), phone.update('slot1', {'hellTimesSec.250': 3599}),
      phone.update('slot2', {name: '同じ編成', intervalSec: 0.3}),
      pc.update('slot3', {'hellTimesSec.95': 1})
    ]);
    const after = await pc.initialize(defaults(), alternative);
    assert.equal(after.slot1.hellTimesSec[200], 151);
    assert.equal(after.slot1.hellTimesSec[90], 0);
    assert.equal(after.slot1.hellTimesSec[250], 3599);
    assert.equal(after.slot1.name, after.slot2.name);
    assert.equal(after.slot1.revision, 3);
    assert.equal(after.slot2.intervalSec, 0.3);
    assert.equal(after.slot3.hellTimesSec[95], 1);
    assert.equal((await oldRef.get()).data().hellTimesSec[200], 244);
    await assert.rejects(pc.update('slot1', {'hellTimesSec.200': 0}), /INVALID_SETTINGS/);
    assert.equal(await pc.update('slot1', {name: '同じ編成'}), 3);
  } finally { await env.cleanup(); }
});

test('only a founder can seed an empty profile from local settings', async () => {
  const {env, client} = await fixture();
  try {
    const starter = defaults();
    starter.slot3.name = '編成A';
    starter.slot2.hellTimesSec[150] = 123;
    const phone = await (await client('phone')).openSpeedCalculatorSlots();
    const founder = await (await client('out')).openSpeedCalculatorSlots();
    const [joined, created] = await Promise.all([phone.initialize(defaults(), starter), founder.initialize(defaults(), starter)]);
    assert.equal(joined.slot3.name, '設定3');
    assert.equal(joined.slot2.hellTimesSec[150], 70);
    assert.equal(created.slot3.name, '編成A');
    assert.equal(created.slot2.hellTimesSec[150], 123);
  } finally { await env.cleanup(); }
});

test('slot Rules enforce scope, shape, atomic initialization, immutability and value bounds', async t => {
  const f = await fixture();
  const {env, profile, other, dbs, client, admin, identities} = f;
  const ref = dbs.pc.doc(slotPath(profile, 1));
  const data = () => ({...defaults().slot1, schemaVersion: 1, revision: 1, fieldBase: 1, fieldStates: {}, createdAt: stamp(),
    updatedAt: stamp(), updatedByDeviceId: 'pc'});
  const stampFor = rev => ({rev, id: randomUUID().replaceAll('-', '')});
  const patch = values => {
    const states = Object.fromEntries(Object.keys(values)
      .filter(field => field === 'name' || field === 'intervalSec' || field.startsWith('hellTimesSec.'))
      .map(field => [field.replace('hellTimesSec.', ''), stampFor(2)]));
    return ref.update({revision: 2, updatedAt: stamp(), fieldStates: states, ...values});
  };
  try {
    await t.test('refuses single-document initialization and accepts the atomic transaction', async () => {
      await assertFails(ref.set(data()));
      const session = await (await client('pc')).openSpeedCalculatorSlots();
      assert.equal((await session.initialize(defaults())).slot1.revision, 1);
      assert((await dbs.phone.doc(slotPath(profile, 1)).get({source: 'server'})).exists);
    });
    await t.test('rejects unrelated IDs, listing and deletion', async () => {
      await assertFails(dbs.pc.doc(slotPath(profile, 4)).get());
      await assertFails(dbs.pc.doc(slotPath(profile, 4)).set(data()));
      await assertFails(dbs.pc.doc(path(profile, 'speedCalculatorSlotMigration')).set(data()));
      await assertFails(dbs.pc.collection(base(profile) + '/settings').get());
      await assertFails(ref.delete());
    });
    await t.test('guest, other profile, revoked or missing device cannot read or write', async () => {
      for (const name of ['guest', 'out', 'revoked']) {
        const denied = dbs[name].doc(slotPath(profile, 1));
        await assertFails(denied.get());
        await assertFails(denied.update({name: '他端末', revision: 2, updatedAt: stamp(), updatedByDeviceId: name}));
      }
      await assertFails(dbs.pc.doc(slotPath(other, 1)).get());
      await admin(db => db.doc(base(profile) + '/devices/revoked').delete());
      await assertFails(dbs.revoked.doc(slotPath(profile, 1)).get());
    });
    await t.test('requires exact names, times, intervals and server metadata', async () => {
      for (const name of ['', '　 \u2007', '名'.repeat(25), '😀'.repeat(25), 1, 'a\nb', '\u0000']) {
        await assertFails(patch({name}));
      }
      for (const [field, values] of Object.entries({
        'hellTimesSec.90': [-1, 0, 3600, 1.5, '10'], intervalSec: [-0.1, 15.1, 0.01, '3'],
        revision: [1, 3, 2.5], schemaVersion: [2], updatedByDeviceId: ['phone'],
        createdAt: [stamp()], updatedAt: [firebase.firestore.Timestamp.fromMillis(0)], extra: [true]
      })) for (const value of values) await assertFails(patch({[field]: value}));
      await assertFails(patch({hellTimesSec: {90: 10}}));
      await assertFails(patch({'hellTimesSec.300': 10}));
      await patch({name: '😀'.repeat(24), intervalSec: 15, 'hellTimesSec.90': 3599});
      for (const invalid of [{}, {name:null}, {name:{rev:3,id:'bad'}}, {name:stampFor(2)}, {other:stampFor(3)}]) {
        await assertFails(ref.update({name:'境界',fieldStates:invalid,revision:3,updatedAt:stamp()}));
      }
      await assertFails(ref.update({fieldBase:2, revision:3, updatedAt:stamp()}));
      await ref.update({name: '<b>名前</b>', 'fieldStates.name': stampFor(3), revision: 3, updatedAt: stamp()});
      assert.equal((await ref.get()).data().name, '<b>名前</b>');
    });
    await t.test('stale session cannot write after membership moves or the device is revoked', async () => {
      const session = await (await client('pc')).openSpeedCalculatorSlots();
      await admin(db => db.doc('memberIdentities/' + identities.pc.uid).update({profileId: other}));
      await assert.rejects(session.update('slot1', {name: '変更'}));
      await admin(db => db.doc('memberIdentities/' + identities.pc.uid).update({profileId: profile}));
      await admin(db => db.doc(base(profile) + '/devices/pc').update({status: 'revoked'}));
      await assert.rejects(session.update('slot1', {name: '変更'}));
      assert.equal((await dbs.phone.doc(slotPath(profile, 1)).get()).data().name, '<b>名前</b>');
    });
  } finally { await env.cleanup(); }
});

test('B2 lost replies, overwritten receipts, ABA and safe retries use per-field server generations', async () => {
  const {env, client} = await fixture();
  try {
    const pc = await (await client('pc')).openSpeedCalculatorSlots();
    const phone = await (await client('phone')).openSpeedCalculatorSlots();
    await pc.initialize(defaults());
    const field = 'hellTimesSec.200';
    const edit = (field, value, base) => ({field, value, base, id:randomUUID().replaceAll('-', '')});
    const old = edit(field, 137, 1);
    const saved = JSON.stringify(old);
    assert.deepEqual(await pc.commitEdits('slot1', [old]), {revision:2, conflicts:[]});
    const restarted = await (await client('pc')).openSpeedCalculatorSlots();
    for (let n=0; n<2; n++) assert.deepEqual(await restarted.commitEdits('slot1', [JSON.parse(saved)]), {revision:2, conflicts:[]});
    await phone.update('slot1', {[field]:149});
    for (let n=0; n<2; n++) assert.deepEqual(await restarted.commitEdits('slot1', [JSON.parse(saved)]), {revision:3, conflicts:[field]});
    assert.equal((await pc.initialize(defaults())).slot1.hellTimesSec[200],149);
    const offline = edit(field, 160, 3);
    await phone.update('slot1', {[field]:170});
    await phone.update('slot1', {[field]:149});
    assert.deepEqual((await pc.commitEdits('slot1', [offline])).conflicts,[field]);
    const name = edit('name','保留名',1), interval = edit('intervalSec',6.7,1);
    assert.deepEqual((await pc.commitEdits('slot1',[offline,name,interval])).conflicts,[field]);
    assert.deepEqual((await pc.commitEdits('slot2',[edit(field,200,1)])).conflicts,[]);
    const state = await pc.initialize(defaults());
    assert.equal(state.slot1.hellTimesSec[200],149);
    assert.equal(state.slot2.hellTimesSec[200],200);
    assert.equal(state.slot1.name,name.value);
    assert.equal(state.slot1.intervalSec,interval.value);
    assert.equal(Object.keys(state.slot1.fieldStates).length,3);
  } finally { await env.cleanup(); }
});

test('B2 real server commit without reply followed by phone edit and PC reload preserves both values', {timeout:30000}, async () => {
  const {create, mockStore, until} = require('./speed-slot-local-fixture.cjs');
  const {env, client, profile} = await fixture();
  const pc = await client('pc'), phone = await (await client('phone')).openSpeedCalculatorSlots();
  const scope = mockStore(), field = 'hellTimesSec.200';
  let slots, status, app, committed, retried;
  const firstCommit = new Promise(resolve => { committed = resolve; });
  const retry = new Promise(resolve => { retried = resolve; });
  const member = (dropReply) => ({
    getIdentity: () => pc.getIdentity(),
    async openSpeedCalculatorSlots(identity) {
      const session = await pc.openSpeedCalculatorSlots(identity);
      const wrapped = {...session};
      // A disconnected PC receives neither the RPC result nor a server snapshot
      // acknowledging that edit. The next PC session gets the real latest document.
      if (dropReply) wrapped.subscribe = (receive, fail) => session.subscribe((id, data) => {
        if (id !== 'slot1' || data.hellTimesSec[200] !== 137) receive(id, data);
      }, fail);
      for (const method of ['update','commitEdits']) {
        if (!session[method]) continue;
        wrapped[method] = async (...args) => {
          const reply = await session[method](...args);
          if (dropReply) { committed(); return new Promise(() => {}); }
          retried(); return reply;
        };
      }
      return wrapped;
    }
  });
  const boot = async dropReply => {
    app = create(defaults(), (s,v) => { slots=s; status=v; }, scope, require('../member-sync'));
    await app.initializeLocal();
    app.connect(member(dropReply));
    await until(() => status.view === profile && !status.syncWaiting);
  };
  try {
    await phone.initialize(defaults());
    await boot(true);
    app.change('slot1',field,137);
    await firstCommit;
    app.pause();
    await phone.update('slot1',{[field]:149});
    await boot(false);
    await retry;
    assert.equal((await phone.initialize(defaults())).slot1.hellTimesSec[200],149);
    await until(() => status.conflicts?.some(edit => edit.field === field && edit.value === 137));
    assert.equal(slots.slot1.hellTimesSec[200],149);
    app.pause();
    await boot(false);
    assert.equal(status.conflicts[0].value,137);
    app.change('slot1',field,137);
    await until(() => ![...scope.data.keys()].some(k=>k.includes(':pending:')));
    assert.equal((await phone.initialize(defaults())).slot1.hellTimesSec[200],137);
  } finally { app?.pause(); await env.cleanup(); }
});

test('pre-metadata slot upgrades in place and accepts all eight changed fields in one write', async () => {
  const {env, profile, admin, client} = await fixture();
  try {
    const session = await (await client('pc')).openSpeedCalculatorSlots();
    await session.initialize(defaults());
    await admin(db => db.doc(slotPath(profile,1)).update({
      fieldBase:firebase.firestore.FieldValue.delete(), fieldStates:firebase.firestore.FieldValue.delete(), revision:7
    }));
    assert.equal((await session.initialize(defaults())).slot1.fieldBase,7);
    const patch = {name:'全項目',intervalSec:7.2};
    for (const level of [90,95,100,150,200,250]) patch['hellTimesSec.'+level]=level+1;
    assert.equal(await session.update('slot1',patch),8);
    const slot=(await session.initialize(defaults())).slot1;
    assert.equal(slot.fieldBase,7);
    assert.equal(Object.keys(slot.fieldStates).length,8);
    assert(Object.values(slot.fieldStates).every(state=>state.rev===8));
  } finally { await env.cleanup(); }
});

test('speed records store 18 metrics atomically and reject stale mutations or invalid access', async () => {
  const {env, profile, dbs, client} = await fixture();
  const path = 'memberProfiles/' + profile + '/speedRecords/';
  const id = '85';
  const ref = dbs.pc.doc(path + id);
  const make = (recordedAt, seconds = 90) => ({schemaVersion:1,id, round:85, element:'dark', recordedAt,
    baseHonor:{90:310000,95:620000,100:930000,150:1240000,200:1550000,250:1860000},
    slots:Object.fromEntries(SPEED_SLOT_IDS.map((slot, i) => [slot, {name:'風😀'.repeat(12), intervalSec: i,
      levels:Object.fromEntries([90,95,100,150,200,250].map((level, n) => {
        const battle = seconds + n;
        const base = 310000 * (n + 1);
        return [level,battle ? [battle,battle+i,3600/(battle+i)*base,3600/(battle+i)] : [0,null,null,null]];
      }))}]))});
  const time = Date.parse('2026-11-25T14:00:00+09:00');
  const operation = (base, record) => ({base, record, id:randomUUID().replaceAll('-','')});
  try {
    const pc = await (await client('pc')).openSpeedRecords();
    const phone = await (await client('phone')).openSpeedRecords();
    const first = operation(0,make(time));
    const rival = operation(0,make(time+10,91));
    assert.equal((await pc.commit(id,first)).latest.revision,1);
    assert.equal((await phone.commit(id,rival)).conflict,true);
    const winner = first;
    assert.deepEqual((await pc.commit(id,winner)).latest.record, winner.record);
    const updated = make(time+100,130);
    updated.slots.slot1.levels[90] = [0,null,null,null];
    const latest = operation(1,updated);
    assert.equal((await phone.commit(id,latest)).latest.revision,2);
    const replay = await pc.commit(id,winner);
    assert.equal(replay.conflict,true);
    assert.deepEqual(replay.latest.record,latest.record);

    const deletion = operation(2,null);
    assert.equal((await phone.commit(id,deletion)).latest.record,null);
    assert.equal((await pc.commit(id,latest)).conflict,true);
    assert.equal((await phone.commit(id,deletion)).latest.revision,3);
    assert.equal((await dbs.pc.collection(path).get({source:'server'})).size,3);
    assert.equal((await pc.commit(id,operation(0,make(time)))).conflict,true);
    assert.equal((await pc.commit(id,operation(3,make(time)))).latest.revision,4);
    const newerRound = {id:'86',round:86,element:'wind'};
    const results = await Promise.all([pc,phone].map((session,i) =>
      session.commit('86',operation(0,{...make(time+100+i),...newerRound}))));
    assert.equal(results.filter(result=>!result.conflict).length,1);

    const current = (await ref.get({source:'server'})).data();
    const overwrite = record => ({...current, record, revision:5, operationId:operation(0,null).id, updatedAt:stamp()});
    await assertFails(ref.set(overwrite(current.record)));
    const part = dbs.pc.doc(path+id+'-slot2');
    await assertFails(part.update({revision:5, operationId:operation(0,null).id, updatedAt:stamp()}));
    for (const name of ['guest','out','revoked']) {
      await assertFails(dbs[name].collection(path).get());
      await assertFails(dbs[name].doc(path + id).get());
      await assertFails(dbs[name].doc(path + id).set(overwrite(current.record)));
    }
    await assertFails(ref.delete());
    await assertFails(ref.set({...overwrite(current.record),revision:7}));
    await assertFails(ref.set({...overwrite(current.record),operationId:current.operationId}));
    await assertFails(ref.set({...overwrite(current.record),updatedAt:current.updatedAt}));
    await assertFails(ref.set({...overwrite(current.record),extra:true}));
    await assertFails(ref.set(overwrite({...make(time),round:86})));
    const forgedId = '085';
    await assertFails(dbs.pc.doc(path+forgedId).set({...overwrite({...make(time),id:forgedId}),revision:1}));
    for (const invalid of [
      rec => { rec.slots.slot1.name += '😀'; },
      rec => { rec.slots.slot1.intervalSec = 0.25; },
      rec => { rec.slots.slot3.levels[200] = [12,14,null,10]; },
      rec => { rec.slots.slot3.levels[250][2] = Infinity; },
      rec => { rec.slots.slot3.levels[250][3] = NaN; },
      rec => { rec.slots.slot2.levels[90] = [0,null,1000,null]; },
      rec => { rec.slots.slot2.levels[90][0] = -1; },
      rec => { delete rec.slots.slot1.levels[90]; },
      rec => { rec.slots.slot3 = null; },
      rec => { rec.baseHonor[250] = '75000000'; },
      rec => { rec.recordedAt = 'today'; }
    ]) {
      const record = make(time);
      invalid(record);
      await assertFails(pc.commit(id,operation(4,record)));
    }
  } finally { await env.cleanup(); }
});

test('one-setting records preserve v1 reads, concurrent edits and later writes', async () => {
  const {env, profile, dbs, client} = await fixture();
  const path = 'memberProfiles/' + profile + '/speedRecords/';
  const pc = await (await client('pc')).openSpeedRecords();
  const oldPage = await (await client('phone')).openSpeedRecords();
  const levels = [90,95,100,150,200,250];
  const values = row => Object.fromEntries(levels.map(level => [level,row]));
  const slot = {name:'編成', intervalSec:0, levels:values([60,60,18600000,60])};
  const unused = {name:'未記録', intervalSec:0, levels:values([0,null,null,null])};
  const record = (round, other) => ({schemaVersion:1,id:String(round),round,element:'dark',recordedAt:1,
    baseHonor:values(310000),slots:{slot1:slot,slot2:other,slot3:other}});
  const edit = (base, record) => ({base,record,id:randomUUID().replaceAll('-','')});
  let stop;
  try {
    await oldPage.commit('84', edit(0,record(84,slot)));
    const first = edit(0,record(85,unused));
    const stale = edit(0,record(85,slot));
    await pc.commit('85',first);
    const read = new Promise((resolve,reject) => {
      stop = oldPage.subscribe(records => {
        if (records['84'] && records['85']) resolve(records);
      }, reject);
    });
    const mixed = await read;
    assert.deepEqual(mixed['84'].record,record(84,slot));
    assert.deepEqual(mixed['85'].record,first.record);
    assert.equal((await oldPage.commit('85',stale)).conflict,true);
    assert.equal((await oldPage.commit('85',edit(0,null))).conflict,true);
    assert.equal((await pc.commit('85',first)).latest.revision,1,'response-loss retry is idempotent');
    await oldPage.commit('85',edit(1,record(85,slot)));
    assert.equal((await pc.commit('85',first)).conflict,true);
    const deletion = edit(2,null);
    assert.equal((await pc.commit('85',deletion)).latest.record,null);
    assert.equal((await oldPage.commit('85',stale)).conflict,true);
    assert.equal((await oldPage.commit('86',edit(0,record(86,slot)))).latest.revision,1);
    assert.equal((await dbs.pc.doc(path+'85-slot2').get()).data().slot,null);
    const next = edit(3,record(85,unused));
    assert.equal((await pc.commit('85',next)).latest.revision,4,'explicitly record again after deletion');
  } finally { stop?.(); await env.cleanup(); }
});

test('record writes preserve an incomplete server generation and resume only after a complete read', async () => {
  const {env, profile, dbs, client, admin} = await fixture();
  const path = 'memberProfiles/' + profile + '/speedRecords/';
  const ids = ['85', '85-slot2', '85-slot3'];
  const pc = await (await client('pc')).openSpeedRecords();
  const levels = [90,95,100,150,200,250];
  const recordedAt = Date.parse('2026-12-10T10:00:00+09:00');
  const original = {schemaVersion:1, id:'85', round:85, element:'dark', recordedAt,
    baseHonor:Object.fromEntries(levels.map(level => [level,310000])),
    slots:Object.fromEntries(SPEED_SLOT_IDS.map(id => [id,{
      name:id, intervalSec:0, levels:Object.fromEntries(levels.map(level => [level,[60,60,18600000,60]]))
    }]))};
  const edit = (base, record) => ({base, record, id:randomUUID().replaceAll('-','')});
  const read = () => Promise.all(ids.map(id => dbs.pc.doc(path+id).get({source:'server'}).then(doc => doc.data())));
  try {
    await pc.commit('85', edit(0,original));
    const complete = await read();
    const candidate = {...original, recordedAt:recordedAt + 5000};
    const scenarios = [
      ['missing part', db => db.doc(path+ids[1]).delete(), 1, /INVALID_SPEED_RECORD/],
      ['mismatched generation', db => db.doc(path+ids[2]).update({revision:2}), 1, /INVALID_SPEED_RECORD/],
      ['orphan parts', db => db.doc(path+ids[0]).delete(), 0, {code:'permission-denied'}]
    ];
    for (const [label, damage, base, error] of scenarios) {
      await admin(damage);
      const incomplete = await read();
      await assert.rejects(pc.commit('85',edit(base,candidate)), error, label);
      assert.deepEqual(await read(),incomplete,label);
      await admin(db => {
        const restore = db.batch();
        ids.forEach((id,index) => restore.set(db.doc(path+id),complete[index]));
        return restore.commit();
      });
    }
    const result = await pc.commit('85',edit(1,candidate));
    assert.equal(result.latest.revision,2);
    assert.deepEqual(result.latest.record,candidate);
    const restored = await read();
    assert(restored.every(doc => doc.revision === 2 && doc.operationId === result.latest.operationId));
  } finally { await env.cleanup(); }
});
