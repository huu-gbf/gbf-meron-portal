const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {execFileSync} = require('node:child_process');
const {JSDOM} = require('jsdom');
const dir = 'speed-calculator-folder/';
const current = fs.readFileSync(dir + 'speed-calculator.html', 'utf8');
const before = file => execFileSync('git', ['show', 'e5898668ee1bfb775d8fd9d10d4876a6899978a4:' + file], {encoding:'utf8'});
const common = fs.readFileSync('member-sync.js', 'utf8');
const bridge = fs.readFileSync(dir + 'speed-slots.js', 'utf8');
async function page(html, api, adapter, saved = {}, broken = false) {
  const dom = new JSDOM(html, {url:'http://localhost/',runScripts:'outside-only'});
  const w = dom.window;
  await new Promise(resolve => w.document.addEventListener('DOMContentLoaded', resolve, {once:true}));
  for (const [k,v] of Object.entries(saved)) w.localStorage.setItem(k,v);
  // Load actual scripts in markup order. Supply no SDK, auth or network.
  // CommonJS export avoids mounting the unrelated pairing UI for these local scenarios.
  w.module = {exports:{}};
  for (const script of w.document.scripts) {
    if (!script.src) w.eval(script.textContent);
    else if (script.src.includes('member-sync.js') && api) { w.eval(api); w.MemberSync = w.module.exports; }
    else if (script.src.includes('speed-slots.js') && adapter) { delete w.module; w.eval(adapter); }
  }
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  if (broken) w.dispatchEvent(new w.CustomEvent('member-sync-connection',{detail:{ready:true,
    client:{getIdentity:async()=>({active:true}),openSpeedCalculatorSlots:async()=>{throw Error('offline');}}}}));
  await new Promise(resolve => setImmediate(resolve));
  return w;
}
for (const [label,api,adapter,broken] of [
  ['missing speed-slots.js',common,null], ['missing member-sync.js',null,bridge],
  ['cached older member-sync.js',before('member-sync.js'),bridge], ['offline first open',null,null],
  ['sync initialization throws',common,bridge,true]
]) test('B3 '+label+' retains operable slots, rates and local settings after recovery', async () => {
  const key='gbf_unf_speed_calc_times';
  let w = await page(current,api,adapter,{[key]:'{"200":123}'},broken);
  try {
    const el = id => w.document.getElementById(id);
    assert.equal(el('totalBattleSeconds').textContent,'123');
    assert.equal(el('comparisonTableBody').rows.length,6);
    assert.equal(w.document.querySelector('[role="tablist"], #slotName, #slotComparisonBody'),null);
    assert.match(el('slotStorageStatus').textContent,/同期できません/);
    assert.equal(el('slotSyncUnavailable').hidden,false);
    assert.equal(w.document.querySelector('[data-sync="status"]').hidden,true);
    el('inputSeconds').value='38';
    el('inputSeconds').dispatchEvent(new w.Event('input'));
    assert.equal(el('totalBattleSeconds').textContent,'158');
    const rate=el('comparisonTableBody').rows[4].cells[5].textContent;
    assert.notEqual(rate,'—');
    el('saveSpeedRecord').click();
    await new Promise(resolve => setImmediate(resolve));
    const recorded = JSON.parse(w.localStorage.getItem('gbf_unf_speed_records_v1:local')).records;
    assert.equal(Object.values(recorded)[0].record.slots.slot1.levels[200][0],158);
    assert.match(el('speedRecordStatus').textContent,/この端末/);
    const saved=Object.fromEntries(Object.entries(w.localStorage));
    assert.equal(saved[key],'{"200":123}');
    assert(!Object.keys(saved).some(k=>k.includes('profile:')));
    w.dispatchEvent(new w.Event('pagehide')); w.close();
    w=await page(current,common,bridge,saved);
    assert.equal(el('totalBattleSeconds').textContent,'158');
    assert.equal(el('comparisonTableBody').rows[4].cells[5].textContent,rate);
    assert.match(el('speedRecordList').textContent,/第\d+回/);
    assert.equal(w.localStorage.getItem('gbf_unf_speed_records_v1:local'),saved['gbf_unf_speed_records_v1:local']);
  } finally { w.dispatchEvent(new w.Event('pagehide')); w.close(); }
});
for (const [label,api] of [['old',before('member-sync.js')],['current',common],['missing',null]]) {
  test('v1 HTML with '+label+' common JS keeps local input and calculation',async()=>{
    const w=await page(before(dir+'speed-calculator.html'),api,null);
    try {
      const input=w.document.getElementById('inputSeconds');
      input.value='37'; input.dispatchEvent(new w.Event('input'));
      assert.equal(w.document.getElementById('totalBattleSeconds').textContent,'97');
      assert.equal(JSON.parse(w.localStorage.getItem('gbf_unf_speed_calc_times'))[200],97);
    } finally { w.close(); }
  });
}

test('late legacy queue is readable in local view and never silently replaces the stored time', async () => {
  const old = 'gbf_unf_speed_calc_sync_pending';
  const w = await page(current,common,bridge,{[old]:'{"hellTimesSec.200":151}'});
  try {
    w.localStorage.setItem(old,'{"hellTimesSec.200":199}');
    w.dispatchEvent(new w.StorageEvent('storage',{key:old}));
    const message = w.document.getElementById('slotStorageStatus').textContent;
    assert.match(message,/送信先を確認できない/);
    assert.match(message,/移行時の値：200HELL 151秒/);
    assert.match(message,/旧版の保留値：200HELL 199秒/);
    assert.match(message,/手入力/);
    assert.equal(w.document.getElementById('totalBattleSeconds').textContent,'151');
    assert.equal(w.localStorage.getItem(old),'{"hellTimesSec.200":199}');
  } finally { w.close(); }
});

test('ordinary saved settings have no review frame, but an unaddressed queue restores the review action', async () => {
  const prefix='gbf_unf_speed_calc_v2:', old='gbf_unf_speed_calc_sync_pending';
  const backup=prefix+'local:slot2:name';
  const saved={[prefix+'membership']:'"PC"',[backup]:'"端末内の編成"','gbf_unf_speed_calc_times':'{"200":123}'};
  for (const id of [1,2,3]) saved[prefix+'profile:PC:slot'+id]=JSON.stringify({
    name:'同期済み編成'+id,intervalSec:3,hellTimesSec:{90:10,95:20,100:45,150:70,200:149,250:240},revision:2});
  const w=await page(current,common,bridge,saved);
  try {
    const el=id=>w.document.getElementById(id);
    const toggle=el('slotStorageSwitch');
    assert.equal(el('protectedSettings').hidden,true);
    assert.equal(toggle.hidden,true);
    assert.equal(el('legacySettings'),null);
    w.localStorage.setItem(old,'{"hellTimesSec.200":199}');
    w.dispatchEvent(new w.StorageEvent('storage',{key:old}));
    assert.equal(el('protectedSettings').hidden,false);
    assert.equal(toggle.hidden,false);
    assert.equal(toggle.textContent,'旧版の未送信データを確認');
    assert.equal(el('totalBattleSeconds').textContent,'149');
    toggle.click();
    assert.match(el('slotStorageStatus').textContent,/旧版の保留値：200HELL 199秒/);
    assert.equal(toggle.textContent,'同期する設定を表示');
    toggle.click();
    assert.equal(el('totalBattleSeconds').textContent,'149');
    for (const [key,value] of Object.entries({...saved,[old]:'{"hellTimesSec.200":199}'})) {
      assert.equal(w.localStorage.getItem(key),value,key);
    }
  } finally { w.close(); }
});

test('conflict shows remote time and the held value, then explicit re-entry creates a new edit', async () => {
  const prefix='gbf_unf_speed_calc_v2:', cache=prefix+'profile:PC:';
  const saved={[prefix+'membership']:'"PC"'};
  for (let i=1;i<=3;i++) saved[cache+'slot'+i]=JSON.stringify({
    name:'設定'+i,intervalSec:3,hellTimesSec:{90:10,95:20,100:45,150:70,200:149,250:240},
    fieldStates:{200:{rev:3,id:'c'.repeat(32)}},fieldBase:1,revision:3});
  const field='hellTimesSec.200', base=cache+'pending:slot1:'+field+':';
  saved[base+'old']=JSON.stringify({id:'a'.repeat(32),base:1,value:137,conflict:true,attempted:true});
  const w=await page(current,null,null,saved);
  try {
    const el=id=>w.document.getElementById(id);
    assert.equal(el('totalBattleSeconds').textContent,'149');
    assert.equal(el('protectedSettings').hidden,false);
    assert.equal(el('slotStorageSwitch').hidden,true);
    assert.match(el('slotStorageStatus').textContent,/枠1（設定1）の未送信値：200HELL 137秒/);
    el('inputSeconds').value='17'; el('inputSeconds').dispatchEvent(new w.Event('input'));
    const keys=Object.keys(w.localStorage).filter(k=>k.startsWith(base));
    assert.equal(keys.length,1);
    const edit=JSON.parse(w.localStorage.getItem(keys[0]));
    assert.equal(edit.value,137); assert.equal(edit.base,3); assert.notEqual(edit.id,'a'.repeat(32));
    assert.equal(el('totalBattleSeconds').textContent,'137');
  } finally { w.close(); }
});
