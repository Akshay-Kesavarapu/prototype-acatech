const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser } = require('./fakes');
const fns = loadFolder('functions-groups');
const fs = require('node:fs');
const vm = require('node:vm');
beforeEach(() => { world.reset(); addUser('staff', { role: 'admin' }); });

test('the training queue opens from a click event and loads its next page', async () => {
  const source = fs.readFileSync('app.js', 'utf8');
  let modal;
  let calls = 0;
  const context = vm.createContext({
    API: { getTrainingRequests: async cursor => {
      calls++;
      return { ok: true, requests: [{ id: String(calls), status: 'pending' }], nextCursor: cursor ? null : { pending: { at: 1, id: 'first' } } };
    } },
    loadTrainingRequestPanel: fn => fn(), showModal: value => { modal = value; },
    trainingRequestSummaryHtml: () => '', escHtml: String,
    document: { querySelectorAll: () => [] }
  });
  vm.runInContext(source.slice(source.indexOf('async function showStaffTrainingRequests('), source.indexOf('// Staff: add or change')), context);
  await context.showStaffTrainingRequests({ type: 'click' });
  assert.match(modal.title, /1 waiting/);
  await modal.actions.find(a => a.id === 'more').fn();
  assert.match(modal.title, /2 waiting/);
  assert.equal(modal.actions.some(a => a.id === 'more'), false);
});
for (const [collection, method, key, pending, closed] of [
  ['reports', 'getReports', 'reports', 'open', 'closed'],
  ['trainingRequests', 'getTrainingRequests', 'requests', 'pending', 'approved']
]) {
  test(`${collection}: unresolved work survives 250 newer historical records and all pages are reachable`, async () => {
    for (let i = 0; i < 250; i++) world.seed(`${collection}/closed${i}`, { id: `closed${i}`, status: closed, createdAt: 1000 + i });
    for (let i = 0; i < 60; i++) world.seed(`${collection}/pending${i}`, { id: `pending${i}`, status: pending, createdAt: 1 });
    const all = [];
    let cursor;
    do {
      const page = await fns[method](asUser('staff', { role: 'admin', data: cursor ? { cursor } : {} }));
      if (!all.length) assert.equal(page[key].filter(r => r.status === pending).length, 50);
      all.push(...page[key]);
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(all.length, 310);
    assert.equal(new Set(all.map(r => r.id)).size, 310);
  });
}
