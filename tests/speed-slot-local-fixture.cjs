const fs = require('node:fs');
const {setTimeout: delay} = require('node:timers/promises');
const {compileFunction} = require('node:vm');
const source = fs.readFileSync('speed-calculator-folder/speed-calculator.html','utf8')
  .match(/<script id="speed-slot-local">([\s\S]*?)<\/script>/)?.[1];
// Also run the same black-box regressions against the first stage implementation.
const create = source
  ? compileFunction(source + '\nreturn globalThis.SpeedSlotLocal.create;', ['globalThis'])({})
  : require('../speed-calculator-folder/speed-slots').create;

function mockStore() {
  const data = new Map();
  const localStorage = {
    get length() { return data.size; },
    key: index => [...data.keys()][index],
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key)
  };
  return {data, localStorage, navigator: {}, crypto};
}
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(10);
  }
  throw Error('Expected state never appeared');
}

module.exports = {create, mockStore, until};
