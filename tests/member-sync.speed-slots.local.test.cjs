const {test} = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: delay} = require('node:timers/promises');
const sync = require('../member-sync');
const {create, mockStore, until} = require('./speed-slot-local-fixture.cjs');

const prefix = 'gbf_unf_speed_calc_v2:';
const defaults = () => Object.fromEntries(sync.SPEED_SLOT_IDS.map((id, i) => [id, {
  name: '設定' + (i + 1), hellTimesSec: {90: 10, 95: 20, 100: 45, 150: 70, 200: 90, 250: 240}, intervalSec: 3
}]));
const receipt = slots => Object.fromEntries(Object.entries(slots).map(([id, slot]) => [id, {...slot, revision: 1}]));

test('the local review button follows protected data and its confirmed profile across reloads', async () => {
  const scope = mockStore();
  const oldTimes = 'gbf_unf_speed_calc_times';
  scope.localStorage.setItem(oldTimes, '{"200":123}');
  let state, slots;
  const load = () => create(defaults(), (values, status) => { slots = values; state = status; }, scope);
  let app = load();
  try {
    await app.initializeLocal();
    assert.equal(state.canShowLocal, false);
    const a = mockMember('A', async (_, seed) => receipt(seed));
    app.connect(a.member);
    await until(() => state.view === 'A');
    assert.equal(state.canShowLocal, false);
    a.receive('slot1', {...defaults().slot1, revision: 2});
    await until(() => slots.slot1.hellTimesSec[200] === 90);
    app.pause();
    app = load();
    await app.initializeLocal();
    assert.equal(state.canShowLocal, false, 'a migrated backup stays hidden after later cloud edits');
    const b = mockMember('B');
    app.connect(b.member);
    await until(() => state.view === 'B');
    assert.equal(state.canShowLocal, true);
    app.toggleLocal();
    assert.equal(slots.slot1.hellTimesSec[200], 123);
    assert.equal(state.canShowLocal, true, 'the return action remains available');
    app.toggleLocal();
    assert.equal(state.view, 'B');
    assert.equal(slots.slot1.hellTimesSec[200], 90);
    assert.equal(scope.localStorage.getItem(oldTimes), '{"200":123}');
    assert.deepEqual(b.sent, []);
  } finally { app.pause(); }
});

test('default slots alone do not offer a separate local view', async () => {
  const scope = mockStore();
  let state;
  const app = create(defaults(), (_, status) => { state = status; }, scope);
  try {
    await app.initializeLocal();
    assert.equal(state.canShowLocal, false);
    app.connect(mockMember('clean').member);
    await until(() => state.view === 'clean');
    assert.equal(state.canShowLocal, false);
  } finally { app.pause(); }
});
function mockMember(profile, initialize = async () => receipt(defaults())) {
  let receive;
  const sent = [];
  const identity = {profileId: profile, deviceId: 'device-' + profile, active: true};
  const session = {
    profileId: profile, initialize,
    update: async (id, patch) => { sent.push([id, patch]); return 2; },
    async commitEdits(id, edits) {
      const patch = Object.fromEntries(edits.map(entry => [entry.field, entry.value]));
      return {revision: await this.update(id, patch), conflicts: []};
    },
    subscribe(callback) { receive = callback; return () => {}; }
  };
  return {sent, session, member: {
    getIdentity: async () => identity,
    openSpeedCalculatorSlots: async expected => { assert.deepEqual(expected, identity); return session; }
  }, receive: (...args) => receive(...args)};
}

test('profile-scoped pending survives reload and cannot be redirected to another profile', async () => {
  const scope = mockStore();
  const a = mockMember('A'), b = mockMember('B', async (_defaults, local) => {
    assert.equal(local, undefined, 'previously bound local values cannot seed another profile');
    return receipt(defaults());
  });
  let visible, state;
  const controller = () => create(defaults(), (slots, status) => { visible = slots; state = status; }, scope, sync);
  let app = controller();
  try {
    await app.initializeLocal();
    app.connect(a.member);
    await until(() => state.view === 'A');
    app.connect(undefined);
    app.change('slot3', 'name', '未送信A');
    app.change('slot3', 'hellTimesSec.200', 181);
    app.pause();
    app = controller();
    await app.initializeLocal();
    assert.equal(visible.slot3.name, '未送信A');
    assert.equal(visible.slot3.hellTimesSec[200], 181);
    app.connect(b.member);
    await until(() => state.view === 'B');
    assert.equal(visible.slot3.name, '設定3');
    assert.equal(visible.slot3.hellTimesSec[200], 90);
    // Even a delayed callback from A cannot overwrite B's view.
    a.receive('slot3', {...defaults().slot3, name: '古い通知', revision: 9});
    assert.equal(visible.slot3.name, '設定3');
    assert.deepEqual(b.sent, []);
    assert([...scope.data.keys()].some(key => key.includes('profile:A:pending:slot3:')));

    app.connect(a.member);
    await until(() => a.sent.length === 1);
    assert.deepEqual(a.sent[0], ['slot3', {name: '未送信A', 'hellTimesSec.200': 181}]);
    a.receive('slot3', {...defaults().slot3, name: '未送信A', hellTimesSec: {...defaults().slot3.hellTimesSec, 200: 181}, revision: 2});
    await until(() => ![...scope.data.keys()].some(key => key.includes(':pending:')));
  } finally { app.pause(); }
});

test('interrupted initialization retains local data and ignores a detached response', async () => {
  const scope = mockStore();
  scope.localStorage.setItem('gbf_unf_speed_calc_times', '{"90":0,"95":-1,"200":123}');
  scope.localStorage.setItem('gbf_unf_speed_calc_sync_pending', '{"hellTimesSec.200":151}');
  let slots, view, finish, began = false;
  const controller = () => create(defaults(), (visible, status) => { slots = visible; view = status.view; }, scope, sync);
  const a = mockMember('A', (_defaults, local) => {
    assert.equal(local.slot1.hellTimesSec[200], 90, 'unaddressed time cannot seed cloud');
    assert.equal(local.slot1.hellTimesSec[90], 0, 'safe legacy zero is preserved');
    began = true;
    return new Promise(resolve => { finish = resolve; });
  });
  const b = mockMember('B');
  let app = controller();
  try {
    await app.initializeLocal();
    app.connect(a.member);
    await until(() => began);
    assert.equal(slots.slot1.hellTimesSec[90], 0);
    assert.equal(slots.slot1.hellTimesSec[95], 0);
    assert.equal(slots.slot1.hellTimesSec[200], 151);
    app.change('slot2', 'name', '継続設定');
    app.pause();

    app = controller();
    await app.initializeLocal();
    assert.equal(slots.slot2.name, '継続設定');
    assert.equal(slots.slot1.hellTimesSec[200], 151);
    app.connect(b.member);
    await until(() => view === 'B');
    finish(receipt(defaults()));
    await delay(20);
    assert.equal(view, 'B');
    assert.equal(scope.localStorage.getItem(prefix + 'membership'), '"B"');
    assert.equal(scope.localStorage.getItem('gbf_unf_speed_calc_sync_pending'), '{"hellTimesSec.200":151}');
    app.toggleLocal();
    assert.equal(slots.slot2.name, '継続設定');
    assert.equal(slots.slot1.hellTimesSec[200], 151);
  } finally { app.pause(); }
});

test('acknowledging an older in-flight write cannot erase a newer local edit', async () => {
  const scope = mockStore();
  const a = mockMember('A');
  let send, visible, view;
  a.session.update = (id, patch) => {
    a.sent.push([id, patch]);
    return a.sent.length === 1 ? new Promise(resolve => { send = resolve; }) : Promise.resolve(3);
  };
  const app = create(defaults(), (slots, status) => { visible = slots; view = status.view; }, scope, sync);
  try {
    await app.initializeLocal();
    app.connect(a.member);
    await until(() => view === 'A');
    app.change('slot2', 'intervalSec', 1);
    await until(() => a.sent.length === 1);
    app.change('slot2', 'intervalSec', 2);
    send(2);
    a.receive('slot2', {...defaults().slot2, intervalSec: 1, revision: 2});
    assert.equal(visible.slot2.intervalSec, 2);
    await until(() => a.sent.length === 2);
    assert.deepEqual(a.sent.map(([, patch]) => patch.intervalSec), [1, 2]);
    a.receive('slot2', {...defaults().slot2, intervalSec: 2, revision: 3});
    await until(() => ![...scope.data.keys()].some(key => key.includes(':pending:')));
    assert.equal(visible.slot2.intervalSec, 2);
  } finally { app.pause(); }
});

test('B1 provenance survives queue removal, changed old values, restart and profile switch', async () => {
  const scope = mockStore(), raw = 'gbf_unf_speed_calc_sync_pending';
  scope.localStorage.setItem(raw, '{"hellTimesSec.200":151}');
  scope.localStorage.setItem('gbf_unf_speed_calc_times', '{"95":33}');
  let slots, status;
  const load = () => create(defaults(), (s, v) => { slots = s; status = v; }, scope, sync);
  let app = load();
  try {
    await app.initializeLocal();
    app.change('slot2', 'name', '安全');
    scope.localStorage.removeItem(raw);
    app.pause(); app = load();
    await app.initializeLocal();
    assert.equal(slots.slot1.hellTimesSec[200], 151);
    let seed;
    const founder = mockMember('founder', async (_, local) => { seed = local; return receipt(local); });
    app.connect(founder.member);
    await until(() => status.view === 'founder');
    assert.equal(seed.slot1.hellTimesSec[200], 90);
    assert.equal(status.legacyPending, true);
    assert.equal(status.canShowLocal, true, 'unaddressed values survive removal of the old queue');
    assert.equal(seed.slot1.hellTimesSec[95], 33);
    assert.equal(seed.slot2.name, '安全');
    scope.localStorage.setItem(raw, '{"intervalSec":8.5}');
    app.storageChanged(raw);
    app.toggleLocal();
    assert.deepEqual(status.legacy, {intervalSec: 8.5});
    assert.equal(slots.slot1.intervalSec, 3);
    assert.equal(slots.slot1.hellTimesSec[200], 151);
    const joined = mockMember('joined', async (_, local) => {
      assert.equal(local, undefined);
      return receipt(defaults());
    });
    app.connect(joined.member);
    await until(() => status.view === 'joined');
    assert.equal(slots.slot1.hellTimesSec[200], 90);
    assert.equal(scope.localStorage.getItem(raw), '{"intervalSec":8.5}');
    app.toggleLocal();
    assert.equal(slots.slot1.hellTimesSec[200], 151);
  } finally { app.pause(); }
});

test('broken subscription cannot send from a partially initialized session; reconnection recovers', async () => {
  const scope = mockStore(), a = mockMember('A');
  let visible, state;
  const subscribe = a.session.subscribe;
  a.session.subscribe = () => { throw Error('subscription failed'); };
  const app = create(defaults(), (s,v) => { visible=s; state=v; }, scope);
  try {
    await app.initializeLocal();
    app.connect(a.member);
    await until(() => state.unavailable);
    app.change('slot2','name','端末に保持');
    assert.equal(visible.slot2.name,'端末に保持');
    await delay(850);
    assert.deepEqual(a.sent,[]);
    a.session.subscribe = subscribe;
    app.resume();
    await until(() => a.sent.length === 1);
    assert.deepEqual(a.sent[0],['slot2',{name:'端末に保持'}]);
  } finally { app.pause(); }
});

test('clean first migration seeds the local time, while a v2 snapshot with no provenance stays local', async () => {
  for (const earlierV2 of [false,true]) {
    const scope = mockStore();
    scope.localStorage.setItem('gbf_unf_speed_calc_times','{"200":151}');
    if (earlierV2) {
      const slots=defaults(); slots.slot1.hellTimesSec[200]=151;
      scope.localStorage.setItem(prefix+'local',JSON.stringify({schemaVersion:2,slots}));
    }
    let seed, visible, state;
    const a=mockMember('A', async (_,local) => { seed=local; return receipt(local); });
    const app=create(defaults(),(s,v)=>{visible=s;state=v;},scope);
    try {
      await app.initializeLocal();
      assert.equal(visible.slot1.hellTimesSec[200],151);
      app.connect(a.member);
      await until(()=>state.view==='A');
      assert.equal(seed.slot1.hellTimesSec[200],earlierV2 ? 90 : 151);
      assert.equal(state.legacyPending,earlierV2);
      app.toggleLocal();
      assert.equal(visible.slot1.hellTimesSec[200],151);
    } finally { app.pause(); }
  }
});

test('an outbox entry written before update IDs stays held against its original profile', async () => {
  const scope=mockStore(), a=mockMember('A'), b=mockMember('B');
  const key=prefix+'profile:A:pending:slot1:intervalSec:old';
  scope.localStorage.setItem(key,'{"value":4.5}');
  let slots, state;
  const app=create(defaults(),(s,v)=>{slots=s;state=v;},scope);
  try {
    await app.initializeLocal();
    app.connect(a.member);
    await until(()=>state.conflicts.some(entry=>entry.value===4.5));
    assert.equal(slots.slot1.intervalSec,3);
    assert.deepEqual(a.sent,[]);
    app.connect(b.member);
    await until(()=>state.view==='B');
    assert.deepEqual(state.conflicts,[]);
    assert.deepEqual(b.sent,[]);
    assert.equal(JSON.parse(scope.localStorage.getItem(key)).value,4.5);
  } finally { app.pause(); }
});

test('a confirmed snapshot acknowledges the matching operation even when its RPC never replies', async () => {
  const scope=mockStore(), a=mockMember('A');
  let slots, state, edit;
  a.session.commitEdits=(_id,entries)=>{ [edit]=entries; return new Promise(()=>{}); };
  const app=create(defaults(),(s,v)=>{slots=s;state=v;},scope);
  try {
    await app.initializeLocal(); app.connect(a.member);
    await until(()=>state.view==='A');
    app.change('slot1','hellTimesSec.200',137);
    await until(()=>edit);
    const remote=(value,revision,id)=>({...defaults().slot1,revision,fieldBase:1,
      hellTimesSec:{...defaults().slot1.hellTimesSec,200:value},fieldStates:{200:{rev:revision,id}}});
    a.receive('slot1',remote(137,2,edit.id));
    assert(![...scope.data.keys()].some(k=>k.includes(':pending:')));
    a.receive('slot1',remote(149,3,'f'.repeat(32)));
    assert.equal(slots.slot1.hellTimesSec[200],149);
    assert.deepEqual(state.conflicts,[]);
  } finally { app.pause(); }
});
