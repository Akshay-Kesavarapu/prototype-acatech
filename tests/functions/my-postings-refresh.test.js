const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('personal postings reconcile server IDs without corrupting jobs used by applications', async () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const context = vm.createContext({
    STATE: { jobs: [{ id: 'old', posterId: 'user' }] }, listCache: { myJobIds: ['old'] },
    selectedPostingId: 'old', isFresh: () => false, LIST_CACHE_MS: { jobs: 1 },
    API: { getMyJobs: async () => [] }, rememberJobs() {}, saveListCache() {}
  });
  vm.runInContext(source.slice(source.indexOf('async function ensureMyJobs('), source.indexOf('// What the feed shows')), context);
  assert.equal(await context.ensureMyJobs(), true);
  assert.equal(context.listCache.myJobIds.length, 0);
  assert.equal(context.selectedPostingId, null);
  assert.equal(context.STATE.jobs[0].removed, undefined);
});

test('a new local post is included immediately in the authoritative personal list', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const context = vm.createContext({ STATE: { groups: [] }, listCache: { myJobIds: [] }, rememberJobs() {}, saveListCache() {} });
  vm.runInContext(source.slice(source.indexOf('function showMyNewJob('), source.indexOf('// ── Server State Synchronizer')), context);
  context.showMyNewJob({ id: 'new' });
  assert.deepEqual(Array.from(context.listCache.myJobIds), ['new']);
});
