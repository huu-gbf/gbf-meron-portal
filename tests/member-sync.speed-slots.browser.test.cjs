const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const origin = 'http://127.0.0.1:18766';
const currentCalculator = origin + '/speed-calculator-folder/speed-calculator.html';
const calculator = currentCalculator + '?published_speed=true';
const v2 = 'gbf_unf_speed_calc_v2:';
const timesKey = 'gbf_unf_speed_calc_times';
const intervalKey = 'gbf_unf_speed_calc_interval';
const oldPending = 'gbf_unf_speed_calc_sync_pending';
const levels = [90,95,100,150,200,250];
const honor = [310000,910000,2680000,4100000,20000000,75000000];
const materials = [5,10,20,20,20,20];
const ap = [30,40,50,50,50,50];
const initial = [10,20,45,70,90,240];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sync = (page, name) => page.locator('[data-sync="' + name + '"]');
const tab = (page, slot) => page.locator('#tab-slot' + slot);
const input = (page, level, part) => page.locator('[data-hell="' + level + '"][data-time-part="' + part + '"]');
const name = page => page.locator('#slotName');
async function editTime(page, level, seconds) {
  await input(page, level, 'minutes').fill(String(Math.floor(seconds / 60)));
  await input(page, level, 'seconds').fill(String(seconds % 60));
}
async function editInterval(page, seconds) {
  await page.locator('#inputInterval').evaluate((slider, value) => {
    slider.value = value;
    slider.dispatchEvent(new Event('input', {bubbles: true}));
  }, seconds);
}
const waitTime = (page, level, seconds) => page.waitForFunction(([level, seconds]) => {
  const row = part => document.querySelector('[data-hell="' + level + '"][data-time-part="' + part + '"]');
  return row('minutes').value === String(Math.floor(seconds / 60)) && row('seconds').value === String(seconds % 60);
}, [level, seconds], {timeout: 15000});
const waitName = (page, slot, label) => page.waitForFunction(([slot, label]) =>
  document.getElementById('tab-slot' + slot)?.textContent === label, [slot, label], {timeout: 15000});
const waitStatus = (page, label) => page.waitForFunction(label =>
  document.querySelector('[data-sync="status"]')?.textContent === label, label, {timeout: 15000});
const waitBound = page => page.waitForFunction(key => !!localStorage.getItem(key + 'membership'), v2, {timeout: 45000});
const numeric = text => Number(text.replace(/[^\d]/g, ''));
const locale = value => value.toLocaleString('en-US');
const slotRow = (page, level) => page.locator('#slotComparisonBody tr').nth(levels.indexOf(level));
const fastestSlots = row => row.locator('td').evaluateAll(cells => cells.flatMap((cell, index) =>
  cell.classList.contains('slot-fastest') ? [index + 1] : []));

test('published three-slot and current one-slot calculators share an isolated profile', {timeout: 240000}, async t => {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9099');
  const server = spawn('python', ['-B', 'tests/member-sync-release-browser.py'], {stdio: ['ignore','pipe','pipe'], windowsHide: true});
  let browser, serverError = '';
  const pageErrors = [];
  server.stderr.on('data', data => { serverError += data; });
  try {
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(calculator)).ok) break; } catch {}
      if (server.exitCode !== null || attempt >= 100) throw Error('Loopback fixture failed: ' + serverError);
      await wait(100);
    }
    browser = await chromium.launch({channel: 'msedge', headless: true});
    async function device(width, height, timezoneId) {
      const context = await browser.newContext({viewport: {width, height}, locale: 'en-US', timezoneId,
        serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write']});
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (['127.0.0.1', 'localhost'].includes(url.hostname)) return route.continue();
        if (url.hostname === 'fonts.googleapis.com') return route.fulfill({contentType: 'text/css', body: ''});
        if (url.hostname === 'cdn.tailwindcss.com') return route.fulfill({contentType: 'application/javascript',
          body: 'window.tailwind={};document.write(\'<link rel="stylesheet" href="/css/tailwind.min.css">\');'});
        if (url.pathname === '/api/visit' || url.pathname === '/api/registered-updates') {
          return route.fulfill({contentType: 'application/json', body: url.pathname.endsWith('updates') ? '[]' : '{}',
            headers: {'access-control-allow-origin': '*'}});
        }
        return route.abort();
      });
      const page = await context.newPage();
      page.on('pageerror', error => pageErrors.push(error.message));
      return page;
    }
    const desktop = await device(1440, 1000), mobile = await device(390, 844);
    const local = await device(1024, 900, 'America/Los_Angeles');
    await t.test('unpaired legacy migration is automatic, persistent, and leaves old keys byte-for-byte', async () => {
      const old = {[timesKey]: '{"90":0,"95":25,"100":51,"150":91,"200":101,"250":271}', [intervalKey]: '4.3',
        [oldPending]: '{"hellTimesSec.200":109}'};
      await local.addInitScript(values => {
        if (localStorage.getItem('seed')) return;
        for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
        localStorage.setItem('seed', '1');
      }, old);
      await local.goto(calculator);
      await waitTime(local, 200, 109);
      assert.equal(await tab(local, 1).getAttribute('aria-selected'), 'true');
      assert.equal(await local.locator('#inputInterval').inputValue(), '4.3');
      assert.equal(await local.locator('#slotComparisonBody tr').first().locator('td').first().textContent(), '—');
      for (const i of [2, 3]) {
        await tab(local, i).click();
        await waitTime(local, 200, 90);
        assert.equal(await local.locator('#inputInterval').inputValue(), '3');
      }
      await tab(local, 1).click();
      await name(local).fill('移行タイムA');
      await local.evaluate(key => localStorage.setItem(key, '{"200":944}'), timesKey);
      old[timesKey] = '{"200":944}';
      await local.reload();
      await waitName(local, 1, '移行タイムA');
      await waitTime(local, 200, 109);
      const keys = await local.evaluate(keys => Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)])), Object.keys(old));
      assert.deepEqual(keys, old);
      assert.equal(await local.evaluate(() => firebase.app('member-sync').auth().currentUser), null);
      const oldTab = await local.context().newPage();
      try {
        await oldTab.goto(calculator);
        await oldTab.evaluate(key => localStorage.setItem(key, '{"hellTimesSec.200":199}'), oldPending);
        await local.waitForFunction(() => document.getElementById('slotStorageStatus').textContent.includes('旧版の保留値：200HELL 199秒'));
        await waitTime(local, 200, 109);
        await oldTab.evaluate(key => localStorage.removeItem(key), oldPending);
        await local.waitForFunction(() => !document.getElementById('slotStorageStatus').textContent.includes('199秒'));
        await local.reload();
        await waitTime(local, 200, 109);
        assert.match(await local.locator('#slotStorageStatus').textContent(), /移行時の値：200HELL 109秒/);
      } finally { await oldTab.close(); }
    });

    await t.test('all 18 cells, original metrics, independent settings, input limits and focus', async () => {
      await desktop.goto(calculator);
      await desktop.locator('#slotComparisonBody tr').last().waitFor();
      const editedTimes = [[31,42,53,64,75,86], [92,105,121,139,162,183], [17,27,47,67,97,247]];
      const intervals = [0, 5.6, 15];
      for (const [index, slot] of [1, 2, 3].entries()) {
        assert.equal(await tab(desktop, slot).textContent(), '設定' + slot);
        await tab(desktop, slot).click();
        for (const [levelIndex, level] of levels.entries()) await waitTime(desktop, level, initial[levelIndex]);
        await name(desktop).fill(slot === 3 ? '速度重視3' : '試走A');
        await editInterval(desktop, intervals[index]);
        for (const [levelIndex, level] of levels.entries()) {
          await editTime(desktop, level, editedTimes[index][levelIndex]);
          assert(await input(desktop, level, 'seconds').evaluate(el => el === document.activeElement));
        }
      }
      const expectedWinners = [[1], [1, 3], [1], [1], [1], [1]];
      for (const [index, level] of levels.entries()) {
        const row = slotRow(desktop, level);
        assert.deepEqual(await fastestSlots(row), expectedWinners[index], level + ' HELL');
        for (const slot of [0, 1, 2]) {
          const expected = Math.round(3600 * honor[index] / (editedTimes[slot][index] + intervals[slot]));
          assert.equal(await row.locator('td').nth(slot).getAttribute('title'), locale(expected) + ' pt/h');
        }
        await desktop.locator('.hell-card[data-level="' + level + '"]').click();
        const seconds = editedTimes[2][index] + intervals[2];
        const clearRate = 3600 / seconds;
        assert.equal(numeric(await desktop.locator('#honorHourlyExact').textContent()), Math.round(clearRate * honor[index]));
        assert.equal(await desktop.locator('#clearsHourly').textContent(), clearRate.toFixed(2));
        assert.equal(await desktop.locator('#clearsPerMin').textContent(), (60 / seconds).toFixed(2));
        assert.equal(numeric(await desktop.locator('#meatHourly').textContent()), Math.round(clearRate * materials[index]));
        assert.equal(numeric(await desktop.locator('#apHourly').textContent()), Math.round(clearRate * ap[index]));
        assert.equal(numeric(await desktop.locator('#halfElixirHourly').textContent()), Math.round(clearRate * ap[index] / 75));
        assert.equal(numeric(await desktop.locator('#honorMinuteFormatted').textContent()), Math.round(60 * honor[index] / seconds / 10000));
      }
      assert.equal(await desktop.locator('#hourlyMaterial').textContent(), 'マリシャスクランプ');
      await desktop.locator('#inputTargetHonor').fill('150000001');
      assert.equal(numeric(await desktop.locator('#goalTotalRuns').textContent()), 3);
      assert.equal(numeric(await desktop.locator('#goalTotalMeat').textContent()), 60);
      assert.match(await desktop.locator('#goalTotalTime').textContent(), /13分\s*6秒/);
      await desktop.locator('#btnCopyResult').click();
      assert.match(await desktop.evaluate(() => navigator.clipboard.readText()), /250 HELL[\s\S]*消費マリシャスクランプ/);

      await desktop.locator('#inputMinutes').fill('59');
      await desktop.locator('#inputSeconds').fill('59');
      await waitTime(desktop, 250, 3599);
      for (const bad of ['60', '1.5', '']) {
        await desktop.locator('#inputSeconds').fill(bad);
        assert(await desktop.locator('#btnCopyResult').isDisabled());
        assert.equal(await desktop.locator('#slotComparisonBody tr').last().locator('td').last().textContent(), '—');
      }
      await desktop.locator('#inputMinutes').fill('0');
      await desktop.locator('#inputSeconds').fill('0');
      assert(await desktop.locator('#btnCopyResult').isDisabled());
      await desktop.reload();
      await waitName(desktop, 3, '速度重視3');
      assert.equal(await tab(desktop, 1).getAttribute('aria-selected'), 'true');
      await tab(desktop, 3).click();
      await waitTime(desktop, 250, 3599);
      await desktop.locator('.hell-card[data-level="250"]').click();
      await desktop.locator('.preset-chips .chip').first().click();
      const preset = Number(await desktop.locator('.preset-chips .chip').first().getAttribute('data-time'));
      await waitTime(desktop, 250, preset);
      assert.equal(await desktop.locator('#inputSeconds').inputValue(), String(preset % 60));
      for (const bad of ['', ' 　', '😀'.repeat(25)]) {
        await name(desktop).fill(bad);
        assert.equal(await name(desktop).getAttribute('aria-invalid'), 'true');
        assert.equal(await tab(desktop, 3).textContent(), '速度重視3');
      }
      await name(desktop).evaluate(input => {
        input.value = 'へんせい';
        input.dispatchEvent(new InputEvent('input', {bubbles: true, isComposing: true}));
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', isComposing: true}));
      });
      assert(await name(desktop).evaluate(input => document.activeElement === input));
      assert.equal(await tab(desktop, 3).textContent(), '速度重視3');
      await name(desktop).evaluate(input => {
        input.value = '編成';
        input.dispatchEvent(new CompositionEvent('compositionend', {data: '編成', bubbles: true}));
      });
      await waitName(desktop, 3, '編成');
      const markup = '<b>試走3</b>';
      await name(desktop).fill(markup);
      await name(desktop).press('Enter');
      assert.equal(await tab(desktop, 3).textContent(), markup);
      assert.equal(await tab(desktop, 3).locator('b').count(), 0);
      assert.deepEqual(await desktop.locator('#slotComparisonHead th').allTextContents(), ['難易度', '試走A', '試走A', markup]);
      await desktop.reload();
      await waitName(desktop, 1, '試走A');
      for (const [index, slot] of [1, 2, 3].entries()) {
        await tab(desktop, slot).click();
        assert.equal(await desktop.locator('#inputInterval').inputValue(), String(intervals[index]));
        for (const [levelIndex, level] of levels.entries()) {
          await waitTime(desktop, level, slot === 3 && level === 250 ? preset : editedTimes[index][levelIndex]);
        }
      }
    });

    await t.test('fastest cells use raw rates, handle ties and invalid values, and follow time edits', async () => {
      const row = slotRow(local, 200);
      for (const slot of [1, 2, 3]) {
        await tab(local, slot).click();
        await editTime(local, 200, 3500);
        await editInterval(local, slot === 3 ? 3.1 : 3);
      }
      const labels = await row.locator('td').allTextContents();
      assert.equal(new Set(labels).size, 1, 'all three display the same rounded rate');
      assert.deepEqual(await fastestSlots(row), [1, 2], 'the slower third slot is excluded');
      await editTime(local, 200, 3499);
      assert.deepEqual(await fastestSlots(row), [3], 'changing battle time moves the highlight');
      await editInterval(local, 5);
      assert.deepEqual(await fastestSlots(row), [1, 2], 'changing interval moves the highlight back');

      await tab(local, 1).click();
      await input(local, 200, 'seconds').fill('');
      assert.equal(await row.locator('td').first().textContent(), '—');
      assert.deepEqual(await fastestSlots(row), [2], 'an invalid draft clears its highlight');

      // The normal editor rejects saved invalid times. Inject an all-invalid row
      // directly into the renderer without modifying persisted settings.
      const allInvalid = await local.evaluate(() => {
        const saved = slots;
        try {
          slots = Object.fromEntries(Object.entries(saved).map(([id, slot]) =>
            [id, {...slot, hellTimesSec: {...slot.hellTimesSec, 200: 0}}]));
          renderSlotComparison();
          return [...document.querySelectorAll('#slotComparisonBody tr:nth-child(5) td')]
            .map(cell => [cell.textContent, cell.classList.contains('slot-fastest')]);
        } finally {
          slots = saved;
          renderSlotComparison();
        }
      });
      assert.deepEqual(allInvalid, [['—', false], ['—', false], ['—', false]]);
    });

    await t.test('desktop and mobile table stays within the viewport with maximum-length names', async () => {
      await mobile.goto(calculator);
      await mobile.locator('#slotComparisonBody tr').last().waitFor();
      const labels = ['フルオート周回リロードなし安定編成テスト用ABC', '速度重視', '試走編成'];
      assert.equal([...labels[0]].length, 24);
      const output = process.env.MEMBER_SYNC_ARTIFACT_DIR;
      for (const [label, page] of [['desktop', desktop], ['mobile', mobile]]) {
        for (const [index, slot] of [1, 2, 3].entries()) {
          await tab(page, slot).click();
          await name(page).fill(labels[index]);
          if (page === mobile) {
            await editTime(page, 200, 90 - index * 12);
            await editInterval(page, 3 + index * 1.5);
          }
        }
        await tab(page, 1).click();
        await tab(page, 1).press('ArrowRight');
        assert.equal(await tab(page, 2).getAttribute('aria-selected'), 'true');
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
          && document.querySelector('.slot-comparison').getBoundingClientRect().right <= innerWidth));
        const styles = await slotRow(page, 200).locator('td').evaluateAll(cells => cells.map(cell => {
          const {backgroundColor, fontWeight} = getComputedStyle(cell);
          return {backgroundColor, fontWeight};
        }));
        const winners = await fastestSlots(slotRow(page, 200));
        assert.equal(winners.length, 1);
        const highlighted = styles[winners[0] - 1];
        const ordinary = styles[winners[0] % styles.length];
        assert.notEqual(highlighted.backgroundColor, ordinary.backgroundColor);
        assert(Number(highlighted.fontWeight) > Number(ordinary.fontWeight));
        if (output) {
          fs.mkdirSync(output, {recursive: true});
          await page.screenshot({path: path.join(output, 'speed-slots-' + label + '.png'), fullPage: true});
          await page.locator('section[aria-labelledby="slotComparisonTitle"]').screenshot({
            path: path.join(output, 'fastest-' + label + '.png')
          });
        }
      }
    });

    await t.test('paired PC and phone migrate their legacy cloud settings and keep detached pending data', async () => {
      for (const page of [desktop, mobile]) {
        await page.goto(origin + '/index.html');
        await page.locator('[data-member-sync] summary').click();
        await page.waitForFunction(() => document.querySelector('[data-member-sync]').getAttribute('aria-busy') === 'false');
      }
      await sync(desktop, 'start').click();
      await waitStatus(desktop, '接続済み');
      await sync(desktop, 'add').click();
      await sync(desktop, 'invite').waitFor();
      const code = await sync(desktop, 'code').textContent();
      await sync(mobile, 'join').click();
      await sync(mobile, 'input').fill(code);
      await sync(mobile, 'join-form').locator('button').click();
      await waitStatus(mobile, '承認待ち');
      await desktop.getByRole('button', {name: '承認', exact: true}).click();
      await waitStatus(mobile, '接続済み');
      await desktop.evaluate(async () => {
        const app = firebase.app('member-sync'), db = app.firestore();
        const identity = (await db.doc('memberIdentities/' + app.auth().currentUser.uid).get({source: 'server'})).data();
        const stamp = firebase.firestore.FieldValue.serverTimestamp();
        await db.doc('memberProfiles/' + identity.profileId + '/settings/speedCalculator').set({
          schemaVersion: 1, revision: 1, hellTimesSec: {90: 0, 95: 23, 100: 45, 150: 73, 200: 101, 250: 240},
          intervalSec: 4.5, createdAt: stamp, updatedAt: stamp, updatedByDeviceId: identity.deviceId
        });
      });
      const pending = '{"hellTimesSec.200":134}';
      // Use a fresh local migration on the joined phone and retain the v1 outbox.
      await mobile.evaluate(([prefix, key, value]) => {
        for (const k of Object.keys(localStorage)) if (k.startsWith(prefix)) localStorage.removeItem(k);
        localStorage.setItem(key, value);
      }, [v2, oldPending, pending]);
      await Promise.all([desktop.goto(calculator), mobile.goto(calculator)]);
      await Promise.all([waitBound(desktop), waitBound(mobile)]);
      for (const page of [desktop, mobile]) {
        await waitTime(page, 200, 101);
        assert.equal(await page.locator('#inputInterval').inputValue(), '4.5');
        assert.equal(await page.locator('#slotComparisonBody tr').first().locator('td').first().textContent(), '—');
      }
      assert.equal(await mobile.evaluate(key => localStorage.getItem(key), oldPending), pending);
      await mobile.locator('#slotStorageSwitch').click();
      await waitTime(mobile, 200, 134);
      await mobile.locator('#slotStorageSwitch').click();
      await waitTime(mobile, 200, 101);
    });

    await t.test('independent slot updates, duplicate names, offline reload and pending replay converge', async () => {
      await tab(desktop, 2).click();
      await tab(mobile, 3).click();
      await Promise.all([name(desktop).fill('共通A'), name(mobile).fill('共通A')]);
      await Promise.all([editTime(desktop, 150, 88), editTime(mobile, 250, 177)]);
      await Promise.all([waitName(desktop, 3, '共通A'), waitName(mobile, 2, '共通A')]);
      assert.equal(await tab(desktop, 2).getAttribute('aria-selected'), 'true');
      assert.equal(await tab(mobile, 3).getAttribute('aria-selected'), 'true');
      await tab(desktop, 3).click();
      await waitTime(desktop, 250, 177);
      await tab(mobile, 2).click();
      await waitTime(mobile, 150, 88);
      await tab(desktop, 2).click();
      await Promise.all([name(desktop).fill('速度120'), editTime(mobile, 95, 139)]);
      await editInterval(mobile, 7.2);
      await waitName(mobile, 2, '速度120');
      await waitTime(desktop, 95, 139);
      assert.equal(await desktop.locator('#inputInterval').inputValue(), '7.2');

      await desktop.evaluate(() => firebase.app('member-sync').firestore().disableNetwork());
      await tab(desktop, 3).click();
      await name(desktop).fill('オフライン');
      await editTime(desktop, 250, 199);
      await desktop.waitForFunction(prefix => Object.keys(localStorage).some(key => key.startsWith(prefix) && key.includes(':pending:slot3:')), v2);
      assert.equal(await tab(mobile, 3).textContent(), '共通A');
      await desktop.reload();
      await waitName(desktop, 3, 'オフライン');
      await waitName(mobile, 3, 'オフライン');
      await tab(mobile, 3).click();
      await waitTime(mobile, 250, 199);
      await desktop.waitForFunction(prefix => Object.keys(localStorage).every(key =>
        !key.startsWith(prefix) || !key.includes(':pending:')), v2, {timeout: 15000});
    });
    await t.test('online event replays pending and same-browser tabs merge independent edits', async () => {
      await tab(desktop, 3).click();
      await desktop.evaluate(() => firebase.app('member-sync').firestore().disableNetwork());
      await editTime(desktop, 95, 283);
      assert.equal(await input(mobile, 95, 'seconds').inputValue(), '20');
      await desktop.evaluate(async () => {
        await firebase.app('member-sync').firestore().enableNetwork();
        window.dispatchEvent(new Event('online'));
      });
      await waitTime(mobile, 95, 283);

      const secondTab = await desktop.context().newPage();
      secondTab.on('pageerror', error => pageErrors.push(error.message));
      await secondTab.goto(calculator);
      await waitName(secondTab, 3, 'オフライン');
      assert.equal(await tab(secondTab, 1).getAttribute('aria-selected'), 'true');
      await tab(desktop, 1).click();
      await Promise.all([name(desktop).fill('同じ端末の別タブ'), editTime(secondTab, 150, 117)]);
      await tab(desktop, 2).click();
      await waitName(mobile, 1, '同じ端末の別タブ');
      await tab(mobile, 1).click();
      await waitTime(mobile, 150, 117);
      assert.equal(await tab(desktop, 2).getAttribute('aria-selected'), 'true');
      assert.equal(await secondTab.locator('#inputInterval').inputValue(), '4.5');
      await secondTab.close();
    });
    await t.test('remote slot updates move the highlight without changing the selected tab', async () => {
      const row = slotRow(mobile, 200);
      assert.deepEqual(await fastestSlots(row), [3]);
      assert.equal(await tab(mobile, 1).getAttribute('aria-selected'), 'true');
      await tab(desktop, 2).click();
      await editTime(desktop, 200, 74);
      await row.locator('td:nth-child(3).slot-fastest').waitFor({timeout: 15000});
      assert.equal(await row.locator('td').nth(1).textContent(), '8.87億');
      assert.deepEqual(await fastestSlots(row), [2]);
      assert.equal(await tab(mobile, 1).getAttribute('aria-selected'), 'true');
    });

    const recordAt = Date.parse('2027-02-07T19:00:00+09:00');
    const historyList = page => page.locator('#speedRecordList');
    const savedRecord = (page, round) => historyList(page).locator('article').filter({hasText:'第' + round + '回'});
    const confirm = (page, label) => page.locator('#speedRecordDialog').getByRole('button',{name:label,exact:true});
    const saveRecord = page => page.locator('#saveSpeedRecord').click();
    async function capture(label, locator) {
      const output = process.env.MEMBER_SYNC_ARTIFACT_DIR;
      if (output) {
        fs.mkdirSync(output,{recursive:true});
        await locator.screenshot({path:path.join(output,'records-' + label + '.png')});
      }
    }
    await t.test('local record UI saves all settings, follows JST and confirms overwrite and delete', async () => {
      await local.clock.setFixedTime(new Date(recordAt-1000));
      await local.locator('#speedRecordTarget').getByText('現在の記録対象：第85回・闇有利').waitFor();
      assert.match(await historyList(local).textContent(),/記録はまだありません/);
      for (const i of [2,3]) {
        await tab(local,i).click();
        await name(local).fill('同名編成😀');
        await editInterval(local,3);
      }
      await saveRecord(local);
      const dark = savedRecord(local,85);
      await dark.waitFor();
      assert.equal(await local.locator('#speedRecordDialog').isVisible(),false);
      const stored = () => local.evaluate(() => JSON.parse(localStorage.getItem('gbf_unf_speed_records_v1:local')));
      const original = (await stored()).records[85].record;
      assert.equal(original.recordedAt,recordAt-1000);
      assert.equal(original.slots.slot2.name,original.slots.slot3.name);
      assert.deepEqual(original.slots.slot1.levels[90],[0,null,null,null]);
      assert.equal(Object.values(original.slots).flatMap(slot=>Object.values(slot.levels)).length,18);
      await dark.locator('summary').click();
      await dark.locator('tbody tr').nth(5).waitFor({state: 'visible', timeout: 15000});
      assert.equal(await dark.locator('tbody tr').count(),6);
      assert.equal(await dark.locator('tbody tr').first().locator('td').first().innerText(),'—\n—\n—');
      assert.deepEqual(await fastestSlots(dark.locator('tbody tr').last()),[2,3]);
      assert.equal(await dark.locator('thead small').count(),3);
      assert.match(await dark.locator('tbody').textContent(), /周\/h/);
      await name(local).fill('現在だけの設定名');
      assert.deepEqual((await stored()).records[85].record,original);

      await saveRecord(local);
      assert.match(await local.locator('#speedRecordQuestion').textContent(),/第85回・闇有利/);
      await confirm(local,'キャンセル').click();
      assert.deepEqual((await stored()).records[85].record,original);
      await saveRecord(local);
      await local.clock.setFixedTime(new Date(recordAt));
      await confirm(local,'上書き保存').click();
      await local.locator('#speedRecordStatus').getByText(/記録対象が変わりました/).waitFor();
      assert.deepEqual((await stored()).records[85].record,original);
      await saveRecord(local);
      const wind = savedRecord(local,86);
      await wind.waitFor();
      assert.match((await historyList(local).locator('summary').allTextContents())[0],/^第86回・風有利/);
      await wind.getByRole('button',{name:/削除/}).click();
      await confirm(local,'キャンセル').click();
      assert((await stored()).records[86]);
      await wind.getByRole('button',{name:/削除/}).click();
      await confirm(local,'削除する').click();
      await wind.waitFor({state:'detached'});
      await local.reload();
      await dark.waitFor();
      assert.deepEqual((await stored()).records[85].record,original);
      assert.equal(await wind.count(),0);
    });

    await t.test('record synchronization handles remote confirmation races, offline replay and deletion', async () => {
      const cache = page => page.evaluate(() => {
        const prefix = 'gbf_unf_speed_records_v1:';
        const id = JSON.parse(localStorage.getItem(prefix + 'membership'));
        return JSON.parse(localStorage.getItem(prefix + 'profile:' + id));
      });
      for (const page of [desktop,mobile]) {
        await page.clock.setFixedTime(new Date(recordAt-1000));
        await page.locator('#speedRecordStatus').getByText('クラウド同期済み').waitFor();
      }
      const longName = 'フルオート周回リロードなし安定編成テスト用ABC';
      assert.equal([...longName].length,24);
      await tab(desktop,1).click();
      await name(desktop).fill(longName);
      await waitName(mobile,1,longName);
      await saveRecord(desktop);
      const pcDark = savedRecord(desktop,85), phoneDark = savedRecord(mobile,85);
      await phoneDark.waitFor();
      await desktop.locator('#speedRecordStatus').getByText('クラウド同期済み').waitFor();
      await pcDark.locator('summary').click();
      await phoneDark.locator('summary').click();
      for (const [label,page] of [['desktop',desktop],['mobile',mobile]]) {
        const section = page.locator('section[aria-labelledby="speedRecordTitle"]');
        assert(await section.evaluate(el => {
          const table = el.querySelector('.speed-record-table');
          return el.getBoundingClientRect().right <= innerWidth
            && table.getBoundingClientRect().width >= .95 * table.closest('details').clientWidth;
        }));
        await capture(label,section);
      }
      await saveRecord(desktop);
      await capture('overwrite',desktop.locator('#speedRecordDialog'));
      await tab(mobile,1).click();
      await editTime(mobile,200,117);
      await saveRecord(mobile);
      await confirm(mobile,'上書き保存').click();
      await desktop.waitForFunction(() => {
        const prefix='gbf_unf_speed_records_v1:';
        const id=JSON.parse(localStorage.getItem(prefix+'membership'));
        return JSON.parse(localStorage.getItem(prefix+'profile:'+id))?.confirmed?.['85']?.revision===2;
      });
      await confirm(desktop,'上書き保存').click();
      await desktop.locator('#speedRecordStatus').getByText(/記録が変わりました/).waitFor();
      assert.equal((await cache(desktop)).confirmed['85'].record.slots.slot1.levels[200][0],117);

      await desktop.clock.setFixedTime(new Date(recordAt));
      await desktop.evaluate(() => firebase.app('member-sync').firestore().disableNetwork());
      await saveRecord(desktop);
      const pcWind=savedRecord(desktop,86);
      const phoneWind=savedRecord(mobile,86);
      await pcWind.waitFor();
      assert.equal((await cache(desktop)).pending['86'].record.recordedAt,recordAt);
      assert.equal(await phoneWind.count(),0);
      await desktop.clock.setFixedTime(new Date(recordAt+14*864e5));
      await desktop.reload();
      await phoneWind.waitFor();
      assert.equal((await cache(mobile)).confirmed['86'].record.recordedAt,recordAt);
      await phoneWind.getByRole('button',{name:/削除/}).click();
      await capture('delete',mobile.locator('#speedRecordDialog'));
      await confirm(mobile,'削除する').click();
      await pcWind.waitFor({state:'detached'});
      assert.equal((await cache(desktop)).confirmed['86'].record,null);
      assert((await cache(desktop)).confirmed['85'].record);
      await saveRecord(desktop);
      await phoneWind.waitFor();
      assert.equal((await cache(mobile)).confirmed['86'].revision,3);
    });

    await t.test('one-setting screen retains all six calculations and syncs v1 records with the old phone', async () => {
      const before = await desktop.evaluate(prefix => {
        const profile = JSON.parse(localStorage.getItem(prefix + 'membership'));
        return [1,2,3].map(i => JSON.parse(localStorage.getItem(prefix + 'profile:' + profile + ':slot' + i)));
      }, v2);
      await desktop.goto(currentCalculator);
      await desktop.locator('#speedRecordStatus').getByText('クラウド同期済み').waitFor();
      assert.equal(await desktop.locator('[role="tablist"], #slotName, #slotComparisonBody').count(),0);
      assert.equal(await desktop.locator('#comparisonTableBody tr').count(),6);
      const interval = before[0].intervalSec;
      for (const [index,level] of levels.entries()) {
        let time = before[0].hellTimesSec[level];
        await waitTime(desktop,level,time);
        await desktop.locator('.hell-card[data-level="' + level + '"]').click();
        if (time === 0) {
          assert(await desktop.locator('#btnCopyResult').isDisabled());
          time = 11;
          await editTime(desktop,level,time);
        }
        const clears = 3600 / (time + interval);
        for (const [metric,value] of Object.entries({honorHourlyExact:clears*honor[index],meatHourly:clears*materials[index],
          apHourly:clears*ap[index],halfElixirHourly:clears*ap[index]/75,honorMinuteFormatted:clears*honor[index]/60/10000})) {
          assert.equal(numeric(await desktop.locator('#' + metric).textContent()),Math.round(value),level+' '+metric);
        }
        assert.equal(await desktop.locator('#clearsHourly').textContent(),clears.toFixed(2));
        assert.equal(await desktop.locator('#clearsPerMin').textContent(),(clears/60).toFixed(2));
      }
      assert.equal(await desktop.locator('#legacySettings').count(),0);
      await desktop.locator('#protectedSettings').waitFor({state:'hidden'});
      assert.equal(await desktop.locator('#protectedSettings').boundingBox(),null);
      await desktop.locator('.hell-card[data-level="200"]').click();
      await input(desktop,200,'seconds').fill('41');
      assert.equal(await desktop.locator('#inputSeconds').inputValue(),'41');
      assert(await input(desktop,200,'seconds').evaluate(el=>el===document.activeElement));
      await desktop.locator('#inputSeconds').fill('42');
      assert.equal(await input(desktop,200,'seconds').inputValue(),'42');
      await editTime(desktop,200,102);
      await tab(mobile,1).click();
      await waitTime(mobile,200,102);

      await desktop.clock.setFixedTime(new Date(recordAt-1000));
      await saveRecord(desktop);
      assert.equal(await desktop.locator('#speedRecordQuestion').textContent(),
        '第85回・闇有利の記録は既に保存されています。現在の周回効率で記録全体を上書きしますか？');
      await capture('one-slot-overwrite',desktop.locator('#speedRecordDialog'));
      await confirm(desktop,'キャンセル').click();
      const pcDark = savedRecord(desktop,85), phoneDark = savedRecord(mobile,85);
      await pcDark.locator('.speed-record-header > details > summary').click();
      await pcDark.locator('tbody tr').nth(5).waitFor({state:'visible'});
      assert.equal(await pcDark.locator('details').count(),1);
      assert.equal(await pcDark.locator('table').count(),1);
      if (!await phoneDark.locator('details').evaluate(el=>el.open)) await phoneDark.locator('summary').click();
      await saveRecord(desktop);
      await confirm(desktop,'上書き保存').click();
      await mobile.waitForFunction(() => {
        const key = 'gbf_unf_speed_records_v1:';
        const id = JSON.parse(localStorage.getItem(key + 'membership'));
        const stored = JSON.parse(localStorage.getItem(key + 'profile:' + id));
        return stored?.confirmed?.['85']?.record?.slots?.slot2?.name === '未記録';
      });
      const compatibilityCells = phoneDark.locator('tbody tr').last().locator('td');
      assert.match(await compatibilityCells.nth(1).textContent(),/^———$/);
      assert.match(await compatibilityCells.nth(2).textContent(),/^———$/);
      assert.equal(await savedRecord(mobile,86).count(),1);
      const after = await desktop.evaluate(prefix => {
        const profile = JSON.parse(localStorage.getItem(prefix + 'membership'));
        return [1,2,3].map(i => JSON.parse(localStorage.getItem(prefix + 'profile:' + profile + ':slot' + i)));
      }, v2);
      assert.equal(after[0].name,before[0].name);
      assert.deepEqual(after.slice(1),before.slice(1));
      await mobile.goto(currentCalculator);
      await waitTime(mobile,200,102);
      const review = mobile.getByRole('button',{name:'旧版の未送信データを確認',exact:true});
      await review.click();
      await waitTime(mobile,200,134);
      assert.match(await mobile.locator('#slotStorageStatus').textContent(),/旧版の保留値：200HELL 134秒/);
      await mobile.getByRole('button',{name:'同期する設定を表示',exact:true}).click();
      await waitTime(mobile,200,102);
      assert.equal(await mobile.evaluate(key=>localStorage.getItem(key),oldPending),'{"hellTimesSec.200":134}');
      for (const [label,page] of [['1440',desktop],['390',mobile]]) {
        const entry = savedRecord(page,85);
        const detail = entry.locator('.speed-record-header > details');
        if (!await detail.evaluate(el=>el.open)) await detail.locator(':scope > summary').click();
        assert.equal(await entry.locator('details').count(),1,'history has no legacy disclosure');
        const table = detail.locator(':scope > table');
        await table.locator('tbody tr').nth(5).waitFor();
        assert.deepEqual(await table.locator('th[scope="col"]').allTextContents(),['難易度','討伐時間','貢献度時速','周回数/h']);
        assert.equal(await table.locator('tbody tr').count(),6);
        assert.equal(await table.locator('.slot-fastest').count(),0);
        assert(await table.evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
        await capture('one-slot-history-'+label,page.locator('.speed-records'));
        await capture('one-slot-calculator-'+label,page.locator('.app-container'));
      }
    });

    await t.test('same-browser old confirmation cannot overwrite a newer local record', async () => {
      const oldPage = await local.context().newPage();
      await oldPage.clock.setFixedTime(new Date(recordAt-1000));
      await oldPage.goto(calculator);
      await saveRecord(oldPage);
      await oldPage.locator('#speedRecordDialog').waitFor();
      await local.clock.setFixedTime(new Date(recordAt-1000));
      await local.goto(currentCalculator);
      await local.locator('#comparisonTableBody tr').last().waitFor();
      assert.equal(await local.locator('#slotStorageSwitch').isVisible(),false);
      assert.equal(await local.locator('#legacySettings').count(),0);
      assert.equal(await local.evaluate(prefix =>
        JSON.parse(localStorage.getItem(prefix+'local:slot2:name')),v2),'同名編成😀');
      await saveRecord(local);
      await confirm(local,'上書き保存').click();
      const stored = () => local.evaluate(() => JSON.parse(localStorage.getItem('gbf_unf_speed_records_v1:local')).records['85']);
      for (let attempt=0; (await stored()).record.slots.slot2.name!=='未記録'; attempt++) {
        if (attempt>=20) throw Error('Local one-setting history not saved');
        await wait(100);
      }
      const newEntry = await stored();
      await confirm(oldPage,'上書き保存').click();
      await oldPage.locator('#speedRecordStatus').getByText(/記録が変わりました/).waitFor();
      assert.deepEqual(await stored(),newEntry);
      await oldPage.close();
    });

    assert.deepEqual(pageErrors, []);
    assert(!fs.readFileSync('speed-calculator.html', 'utf8').includes('member-sync'));
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      const done = once(server, 'exit');
      server.kill();
      await done;
    }
  }
});
