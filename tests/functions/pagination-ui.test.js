const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// The user "Browse" jobs list was removed on 1 Jan 2027 (owner rule); its paging test went with it.
test('the removed all-jobs Browse list and its search are gone from the website', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  assert.doesNotMatch(source, /function renderJobsView\(|job-search-input|let jobSearch =/);
});

test('refresh keeps already-loaded older jobs that share the first page timestamp', async () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const jobs = Array.from({ length: 20 }, (_, i) => ({ id: `j${String(99 - i)}`, createdAt: 1000 }));
  const context = vm.createContext({
    STATE: { jobs }, listCache: { jobsPage: { ids: jobs.map(j => j.id), nextCursor: null } },
    API: { getJobsPage: async () => ({ ok: true, jobs: jobs.slice(0, 10), nextCursor: { at: 1000, id: jobs[9].id } }) },
    isFresh: () => false, LIST_CACHE_MS: { jobs: 1 }, rememberJobs() {}, saveListCache() {}
  });
  vm.runInContext(source.slice(source.indexOf('async function ensureJobsPage('), source.indexOf('// My sent and received applications')), context);
  await context.ensureJobsPage();
  assert.equal(context.listCache.jobsPage.ids.length, 20);
  assert.equal(context.listCache.jobsPage.nextCursor, null);
});
