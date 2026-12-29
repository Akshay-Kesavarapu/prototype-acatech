const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('Jobs keeps a ten-job paging control outside the scrolling list', () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const code = source.slice(source.indexOf('function renderJobsView('), source.indexOf('function renderJobDetail('));
  const jobs = Array.from({ length: 10 }, (_, i) => ({ id: `j${i}`, title: `Job ${i}`, createdAt: i + 1 }));
  const page = { ids: jobs.map(j => j.id), at: 100, nextCursor: { at: 1, id: 'j0' } };
  const main = { innerHTML: '', querySelectorAll: () => [] };
  const context = vm.createContext({
    listCache: { jobsPage: page }, STATE: { jobs, groups: [] },
    isFresh: () => true, LIST_CACHE_MS: { jobs: 1 },
    jobsRefreshing: false, jobsPageError: '', jobFilter: 'all', jobSearch: '',
    selectedJobId: null, jobSearchLoading: false, JOB_SEARCH_MAX: 200,
    escHtml: String, timeAgo: () => 'now', isJobFull: () => false,
    ICONS: {}, document: { getElementById: () => null }
  });
  vm.runInContext(code, context);
  vm.runInContext(source.slice(source.indexOf('function jobLabelHtml('), source.indexOf('function escHtml(')), context);
  context.renderJobsView(main);
  assert.equal((main.innerHTML.match(/class="list-row /g) || []).length, 10);
  assert.match(main.innerHTML, /aria-label="Next jobs page"/);
  assert.match(main.innerHTML, /Page 1/);
  assert.match(main.innerHTML, /<\/div>\s*<nav class="jobs-pagination"/);
  page.nextCursor = null;
  context.renderJobsView(main);
  assert.match(main.innerHTML, /id="jobs-load-more-btn"[^>]*disabled/);
  assert.match(main.innerHTML, /Page 1 of 1/);
  for (let i = 10; i < 23; i++) { jobs.push({ id: `j${i}`, title: `Job ${i}`, createdAt: i + 1 }); page.ids.push(`j${i}`); }
  page.displayPage = 1;
  context.renderJobsView(main);
  assert.equal((main.innerHTML.match(/class="list-row /g) || []).length, 10);
  assert.match(main.innerHTML, /Page 2 of 3/);
  page.displayPage = 2;
  context.renderJobsView(main);
  assert.equal((main.innerHTML.match(/class="list-row /g) || []).length, 3);
  assert.match(main.innerHTML, /Page 3 of 3/);
  page.displayPage = 0;
  context.renderJobsView(main);
  assert.equal((main.innerHTML.match(/class="list-row /g) || []).length, 10);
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
