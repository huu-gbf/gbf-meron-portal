const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {JSDOM} = require('jsdom');
const {createMemberSync} = require('../member-sync');
const {until} = require('./speed-slot-local-fixture.cjs');

const html = fs.readFileSync('speed-calculator-folder/speed-calculator.html', 'utf8');
const key = 'gbf_unf_speed_records_v1:';
const path = 'memberProfiles/owner';
const collection = path + '/speedRecords';
const empty = '記録はまだありません。';
const checking = '記録履歴を確認しています。';
const unavailable = 'クラウドの記録履歴を確認できません。';
const synced = 'クラウド同期済み';
const time = Date.parse('2027-02-07T18:00:00+09:00');
const levels = ['90', '95', '100', '150', '200', '250'];
class Timestamp {
  isEqual(other) { return other instanceof Timestamp; }
}
const stamp = new Timestamp();

function documents(revision = 1, deleted = false) {
  const envelope = {schemaVersion: 1, revision, operationId: String(revision).repeat(32),
    updatedByDeviceId:'device', updatedAt: stamp};
  const intervalSec = revision + 2;
  const cycle = 60 + intervalSec;
  const slot = id => ({name:'設定' + id + '・世代' + revision, intervalSec,
    levels:Object.fromEntries(levels.map(level => [level,[60,cycle,3600 / cycle * 310000,3600 / cycle]]))});
  return {
    85: {...envelope, record: deleted ? null : {id:'85', round:85, element:'dark', recordedAt:time,
      baseHonor:Object.fromEntries(levels.map(level => [level,310000])), slot1:slot(1)}},
    '85-slot2': {...envelope, roundId:'85', slot:deleted ? null : slot(2)},
    '85-slot3': {...envelope, roundId:'85', slot:deleted ? null : slot(3)}
  };
}

async function fixture(cachedProfile = false) {
  const dom = new JSDOM(html, {url:'http://localhost/', runScripts:'outside-only'});
  const window = dom.window;
  const context = dom.getInternalVMContext();
  await new Promise(resolve => window.document.addEventListener('DOMContentLoaded', resolve, {once:true}));
  const nativeTimeout = window.setTimeout;
  window.setTimeout = (callback, delay, ...args) => nativeTimeout(callback, delay === 2500 ? 10 : delay, ...args);
  let online = true;
  Object.defineProperty(window.navigator, 'onLine', {get:() => online});
  vm.runInContext('Date.now = () => ' + time, context);
  if (cachedProfile) {
    const slotPrefix = 'gbf_unf_speed_calc_v2:';
    window.localStorage.setItem(key + 'membership', '"owner"');
    window.localStorage.setItem(slotPrefix + 'membership', '"owner"');
    for (const id of [1, 2, 3]) {
      window.localStorage.setItem(slotPrefix + 'profile:owner:slot' + id, JSON.stringify({revision:1, name:'設定' + id,
        intervalSec:3, hellTimesSec:Object.fromEntries(levels.map(level => [level,60]))}));
    }
  }
  window.MemberSync = require('../member-sync');
  for (const script of window.document.scripts) {
    if (!script.src) vm.runInContext(script.textContent, context);
  }
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  const identity = {profileId:'owner', deviceId:'device', active:true};
  const auth = {currentUser:{uid:'user', isAnonymous:true}, async setPersistence() {},
    onAuthStateChanged(callback) { queueMicrotask(() => callback(this.currentUser)); return () => {}; }};
  const subscriptions = [], commits = [];
  let server = {};
  const snap = (id, value) => ({id, exists:value !== undefined, data:() => value});
  const db = {
    doc(ref) {
      const id = ref.split('/').at(-1);
      return {id, path:ref, get:async () => snap(id, {
        'memberIdentities/user':identity,
        [path]:{status:'active', createdAt:stamp},
        [path + '/devices/device']:{status:'active', linkedAt:stamp}
      }[ref]), onSnapshot() { return () => {}; }};
    },
    collection(ref) {
      assert.equal(ref, collection);
      return {doc:id => db.doc(ref + '/' + id), onSnapshot(options, receive, fail) {
        assert.equal(options.includeMetadataChanges, true);
        const subscription = {receive, fail, active:true};
        subscriptions.push(subscription);
        return () => { subscription.active = false; };
      }};
    },
    async runTransaction(callback) {
      const writes = [];
      const result = await callback({get:async ref => snap(ref.id, server[ref.id]),
        set:(ref, value) => writes.push([ref.id, value])});
      if (writes.length) {
        Object.assign(server, Object.fromEntries(writes));
        commits.push(writes);
      }
      return result;
    }
  };
  const sdk = {
    apps:[], initializeApp:() => ({auth:() => auth, firestore:() => db}),
    auth:{Auth:{Persistence:{LOCAL:'local'}}}, firestore:{Timestamp,FieldValue:{serverTimestamp:() => stamp}}
  };
  const client = createMemberSync(sdk, {});
  await client.restoreAuthentication();
  const element = id => window.document.getElementById(id);
  const active = () => subscriptions.findLast(sub => sub.active);
  return {
    window, element, commits, active,
    async connect() {
      window.dispatchEvent(new window.CustomEvent('member-sync-connection', {detail:{ready:true, client}}));
      await until(active);
    },
    deliver(data, metadata = {}) {
      assert(active());
      active().receive({docs:Object.entries(data).map(([id, value]) => snap(id, value)),
        metadata:{fromCache:false, hasPendingWrites:false, ...metadata}});
    },
    server(data) { server = data; },
    status:() => element('speedRecordStatus').textContent,
    list:() => element('speedRecordList').textContent,
    saved:() => JSON.parse(window.localStorage.getItem(key + 'profile:owner')),
    setOnline(value) {
      online = value;
      window.dispatchEvent(new window.Event(value ? 'online' : 'offline'));
    },
    close() { window.dispatchEvent(new window.Event('pagehide')); window.close(); }
  };
}

test('unconfigured local history can be empty and can be saved without cloud', async () => {
  const ui = await fixture();
  try {
    assert.equal(ui.list(), empty);
    assert.equal(ui.status(), 'この端末の記録');
    ui.element('saveSpeedRecord').click();
    await until(() => ui.list().includes('第85回・闇有利'));
    assert.match(ui.status(), /この端末に保存しました/);
    assert.equal(ui.commits.length,0);
  } finally { ui.close(); }
});

test('initial cloud read and provisional cache are distinct from confirmed zero', async () => {
  const ui = await fixture();
  try {
    await ui.connect();
    assert.match(ui.status(), new RegExp(checking));
    assert.equal(ui.list(), '');
    for (const metadata of [{fromCache:true}, {hasPendingWrites:true}]) {
      ui.deliver(documents(1), metadata);
      await new Promise(resolve => setImmediate(resolve));
      assert.match(ui.status(), new RegExp(checking));
      assert.equal(ui.list(), '');
      assert.equal(ui.saved(), null);
    }
    ui.deliver({});
    await until(() => ui.list() === empty);
    assert.equal(ui.status(), synced);
    ui.deliver(documents(1), {fromCache:true});
    await until(() => ui.status().includes(unavailable));
    assert.equal(ui.list(), '');
    ui.deliver({});
    await until(() => ui.list() === empty);
    assert.equal(ui.status(), synced);
  } finally { ui.close(); }
});

test('untransferred history remains accessible even when setup is at defaults', async () => {
  const ui = await fixture(true);
  try {
    assert.equal(ui.element('slotStorageSwitch').hidden,true);
    const record = documents()[85].record;
    const {slot1,...metadata} = record;
    const saved = {record:{schemaVersion:1,...metadata,slots:{slot1,slot2:slot1,slot3:slot1}},shareable:false};
    ui.window.localStorage.setItem(key+'local',JSON.stringify({confirmed:{},pending:{},records:{85:saved}}));
    ui.window.dispatchEvent(new ui.window.StorageEvent('storage',{key:key+'local'}));
    assert.equal(ui.element('speedRecordScope').hidden,false);
    ui.element('switchSpeedRecordScope').click();
    assert.match(ui.status(),/この端末の記録/);
    assert.match(ui.list(),/第85回・闇有利/);
    ui.element('switchSpeedRecordScope').click();
    assert.doesNotMatch(ui.list(),/第85回・闇有利/);
    assert.equal(ui.commits.length,0);
    assert.deepEqual(JSON.parse(ui.window.localStorage.getItem(key+'local')).records[85],saved);
  } finally { ui.close(); }
});

test('a complete record preserves all three slots and a complete tombstone renders zero', async () => {
  const ui = await fixture(true);
  try {
    await ui.connect();
    ui.deliver(documents(1));
    await until(() => ui.list().includes('第85回・闇有利'));
    ui.element('speedRecordList').querySelector('details').open = true;
    const list = ui.element('speedRecordList');
    await until(() => list.querySelector('table'));
    assert.equal(list.querySelector('table').tHead.rows[0].cells.length,4);
    assert.equal(list.querySelectorAll('details, table').length,2);
    assert.doesNotMatch(ui.list(), /設定2|設定3|設定2・3を確認/);
    const original = documents(1);
    assert.deepEqual(ui.saved().confirmed['85'].record.slots,{
      slot1:original[85].record.slot1,slot2:original['85-slot2'].slot,slot3:original['85-slot3'].slot
    });
    const tombstone = documents(2,true);
    const stored = ui.saved();
    stored.pending['85'] = {roundId:'85', id:tombstone[85].operationId, base:1, record:null};
    ui.window.localStorage.setItem(key + 'profile:owner', JSON.stringify(stored));
    ui.window.dispatchEvent(new ui.window.StorageEvent('storage', {key:key + 'profile:owner'}));
    assert.equal(ui.list(), '', 'a pending delete cannot present a confirmed empty history');
    ui.deliver(tombstone);
    await until(() => ui.list() === empty);
    assert.equal(ui.status(), synced);
    assert.equal(ui.saved().confirmed['85'].record,null);
  } finally { ui.close(); }
});

test('older auxiliary values stay stored and are reviewable only when their pending write conflicts', async () => {
  const ui = await fixture(true);
  try {
    await ui.connect();
    const unused = {name:'未記録', intervalSec:0,
      levels:Object.fromEntries(levels.map(level => [level,[0,null,null,null]]))};
    const first = documents(1);
    first['85-slot2'].slot = unused;
    first['85-slot3'].slot = unused;
    ui.deliver(first);
    const list = ui.element('speedRecordList');
    await until(() => list.querySelector('article details'));
    list.querySelector('article details').open = true;
    await until(() => list.querySelector('table'));
    assert.equal(list.querySelector('.legacy-records'),null);
    assert.equal(list.querySelector('table').tBodies[0].rows.length,6);

    const update = documents(2);
    update['85-slot2'].slot = unused;
    update['85-slot3'].slot = {...unused, levels:{...unused.levels, '250':[60,60,18600000,60]}};
    ui.deliver(update);
    await until(() => ui.saved().confirmed['85'].revision === 2);
    assert.equal(list.querySelectorAll('article table').length,1);
    assert.doesNotMatch(ui.list(),/未記録|60\.0/);
    const saved = ui.saved();
    assert.deepEqual(saved.confirmed['85'].record.slots.slot3,update['85-slot3'].slot);

    const edit = {roundId:'85',id:'a'.repeat(32),base:1,record:saved.confirmed['85'].record,conflict:true};
    saved.pending['85'] = edit;
    ui.window.localStorage.setItem(key + 'profile:owner',JSON.stringify(saved));
    ui.window.dispatchEvent(new ui.window.StorageEvent('storage',{key:key + 'profile:owner'}));
    const pending = list.querySelector('[data-history-key="draft-85"]');
    pending.open = true;
    assert.match(ui.status(),/別端末で更新.*保留/);
    assert.match(pending.textContent,/保留した設定「未記録」/);
    assert.match(pending.textContent,/60\.0/);
    assert.match(pending.textContent,/最新記録を確認して反映/);
    assert.equal(pending.querySelectorAll('table').length,2);
    assert.equal(list.querySelectorAll('article table').length,1);
    assert.deepEqual(ui.saved().pending['85'],edit);
    assert.equal(ui.commits.length,0);
  } finally { ui.close(); }
});

for (const [label, damage] of [
  ['missing slot2', docs => { delete docs['85-slot2']; }],
  ['missing header', docs => { delete docs['85']; }],
  ['operation ID mismatch', docs => { docs['85-slot2'].operationId = 'a'.repeat(32); }],
  ['revision mismatch', docs => { docs['85-slot3'].revision = 1; }],
  ['round ID mismatch', docs => { docs['85-slot3'].roundId = '86'; }]
]) test(label + ' retains the last complete record and recovers on a fresh read', async () => {
  const ui = await fixture(true);
  try {
    await ui.connect();
    ui.deliver(documents(1));
    await until(() => ui.status() === synced);
    ui.element('speedRecordList').querySelector('details').open = true;
    await until(() => ui.list().includes('硬直時間 3.0秒'));
    const old = ui.saved();
    const broken = documents(2);
    damage(broken);
    const previous = ui.active();
    ui.deliver(broken);
    await until(() => ui.status().includes(unavailable));
    assert.deepEqual(ui.saved(),old);
    assert.match(ui.list(), /硬直時間 3\.0秒/);
    assert.doesNotMatch(ui.list(), /硬直時間 4\.0秒|記録はまだありません/);
    assert.equal(ui.commits.length,0);
    await until(() => ui.active() && ui.active() !== previous);
    ui.deliver(documents(2));
    await until(() => ui.list().includes('硬直時間 4.0秒'));
    assert.doesNotMatch(ui.list(), /硬直時間 3\.0秒/);
    assert.deepEqual(ui.saved().confirmed['85'].record.slots.slot3,documents(2)['85-slot3'].slot);
    assert.equal(ui.status(),synced);
  } finally { ui.close(); }
});

test('initial orphan-only snapshot and a listener failure never present confirmed zero', async () => {
  const ui = await fixture(true);
  try {
    await ui.connect();
    const orphan = documents();
    delete orphan[85];
    ui.deliver(orphan);
    await until(() => ui.status().includes(unavailable));
    assert.equal(ui.list(), '');
    assert.equal(ui.saved(), null);
    await until(ui.active);
    const previous = ui.active();
    previous.fail(new Error('NETWORK'));
    await until(() => ui.active() && ui.active() !== previous);
    assert.match(ui.status(),new RegExp(unavailable));
    assert.equal(ui.list(), '');
    ui.deliver({});
    await until(() => ui.list() === empty);
    assert.equal(ui.status(),synced);
  } finally { ui.close(); }
});

test('cache fallback retains confirmed rows and offline writes wait for a safe server comparison', async () => {
  const ui = await fixture(true);
  try {
    await ui.connect();
    ui.setOnline(false);
    assert.match(ui.status(),new RegExp(unavailable));
    assert.equal(ui.list(), '');
    ui.element('saveSpeedRecord').click();
    await until(() => ui.saved()?.pending['85']);
    const operationId = ui.saved().pending['85'].id;
    assert.match(ui.status(), /端末に保存済み/);
    assert.equal(ui.commits.length,0);
    const fresh = documents(2);
    ui.server(fresh);
    ui.setOnline(true);
    ui.deliver(fresh);
    await until(() => ui.saved().pending['85']?.conflict);
    assert.equal(ui.saved().pending['85'].id,operationId);
    assert.equal(ui.saved().confirmed['85'].revision,2);
    assert.equal(ui.commits.length,0);
    ui.deliver({}, {fromCache:true});
    await until(() => ui.status().includes(unavailable));
    assert.match(ui.list(), /第85回・闇有利/);
    assert.equal(ui.saved().confirmed['85'].revision,2);
    ui.deliver(fresh);
    await until(() => ui.status().includes(synced));
  } finally { ui.close(); }
});
