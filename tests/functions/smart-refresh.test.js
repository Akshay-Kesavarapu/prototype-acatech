// Smart refresh (owner rule, 1 Jan 2027): only the screen in view refreshes, only while the tab is
// visible, each on its own interval; coming back after the interval refreshes at once.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { world, loadFolder, asUser, addUser } = require('./fakes');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
beforeEach(() => world.reset());

const source = fs.readFileSync('app.js', 'utf8');
const block = source.slice(source.indexOf('const SMART_REFRESH = '), source.indexOf("setInterval(smartRefreshTick, 15000);"));

function scheduler(overrides = {}) {
  const calls = [];
  const context = vm.createContext({
    console, Date, JSON, Boolean, Math,
    document: { hidden: false, querySelector: () => null, activeElement: null },
    me: () => ({ id: 'u' }), slideoverOpen: false, currentView: 'groups', staffSubTab: 'overview', jobsSegment: 'applied',
    selectedGroupId: 'g', staffSelectedGroupId: null, groupSearch: null,
    listCache: { groupsAt: Date.now(), groupFeeds: { g: { at: Date.now() } }, jobsPage: null, myJobsAt: 0 },
    applicationsAt: Date.now(), STATE: {},
    ensureGroups: async () => { calls.push('groups'); context.listCache.groupsAt = Date.now(); return false; },
    ensureGroupFeed: async () => { calls.push('feed'); context.listCache.groupFeeds.g.at = Date.now(); return context.feedChanged || false; },
    ensureApplications: async () => { calls.push('applications'); context.applicationsAt = Date.now(); return false; },
    ensureMyJobs: async () => { calls.push('myJobs'); return false; },
    ensureJobsPage: async () => { calls.push('staffJobs'); return false; },
    loadMyLearning: async () => { calls.push('learning'); },
    keepGroupFeedScroll: fn => fn(), render: () => calls.push('render'),
    feedChanged: false, ...overrides
  });
  vm.runInContext(block, context);
  return { context, calls, sr: vm.runInContext('smartRefresh', context), tick: () => vm.runInContext('smartRefreshTick()', context) };
}
const ago = ms => Date.now() - ms;

test('nothing refreshes while the tab is hidden', async () => {
  const { context, calls, tick } = scheduler();
  context.document.hidden = true;
  context.listCache.groupsAt = ago(10 * 60000); context.listCache.groupFeeds.g.at = ago(10 * 60000);
  await tick();
  assert.deepEqual(calls, []);
});

test('only the screen in view refreshes, each on its own interval', async () => {
  const { context, calls, tick } = scheduler();
  context.listCache.groupFeeds.g.at = ago(30000);          // feed 30 s old: not yet
  context.listCache.groupsAt = ago(60000);                  // list 1 min old: not yet (3 min)
  await tick();
  assert.deepEqual(calls, []);
  context.listCache.groupFeeds.g.at = ago(61000);          // feed past 60 s
  await tick();
  assert.deepEqual(calls, ['feed']);
  context.listCache.groupsAt = ago(181000);                 // list past 3 min
  await tick();
  assert.deepEqual(calls, ['feed', 'groups']);
  // Other screens' data is not touched while on Groups.
  context.applicationsAt = ago(60 * 60000);
  await tick();
  assert.ok(!calls.includes('applications'));
});

test('coming back after the interval refreshes at once; a short absence waits', async () => {
  const { context, calls, tick } = scheduler();
  context.document.hidden = true;
  context.listCache.groupFeeds.g.at = ago(20000);
  await tick();
  context.document.hidden = false;                          // back after a short time
  await tick();
  assert.deepEqual(calls, []);
  context.listCache.groupFeeds.g.at = ago(5 * 60000);      // back after 5 minutes away
  await tick();
  assert.deepEqual(calls, ['feed']);
  assert.match(source, /document\.addEventListener\('visibilitychange', \(\) => \{ if \(!document\.hidden\) smartRefreshTick\(\); \}\);/);
});

test('a quiet group slows to every 2 minutes; a new post or reading brings back 60 seconds', async () => {
  const { context, calls, tick, sr } = scheduler();
  sr.interactedAt = ago(10 * 60000);
  for (let i = 0; i < 3; i++) { context.listCache.groupFeeds.g.at = ago(61000); await tick(); }
  assert.equal(calls.filter(c => c === 'feed').length, 3);
  context.listCache.groupFeeds.g.at = ago(90000);          // 90 s: quiet group waits for 2 min
  await tick();
  assert.equal(calls.filter(c => c === 'feed').length, 3);
  vm.runInContext('noteGroupInteraction()', context);      // the person scrolls
  await tick();
  assert.equal(calls.filter(c => c === 'feed').length, 4);
  context.feedChanged = true; sr.interactedAt = ago(10 * 60000);
  context.listCache.groupFeeds.g.at = ago(121000); await tick();   // a new post arrives
  context.feedChanged = false;
  context.listCache.groupFeeds.g.at = ago(61000); await tick();    // back to 60 s
  assert.equal(calls.filter(c => c === 'feed').length, 6);
});

test('Applied/Posted reload only when this person\'s lists changed, at most every 30 seconds', async () => {
  const { context, calls, tick } = scheduler({ currentView: 'jobs', jobsSegment: 'posted' });
  vm.runInContext('noteListsChanged(1000)', context);      // first value: just the starting point
  context.applicationsAt = ago(60 * 60000);
  await tick();
  assert.deepEqual(calls, []);                               // live marker, nothing changed: no reload
  vm.runInContext('noteListsChanged(2000)', context);      // someone applied
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['applications', 'myJobs']);
  vm.runInContext('noteListsChanged(3000)', context);      // another change 1 s later
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['applications', 'myJobs']);      // waits for the 30-second gap
  vm.runInContext('smartRefresh', context).personalAt = ago(31000);   // 30 s later
  await tick();
  assert.deepEqual(calls, ['applications', 'myJobs', 'applications', 'myJobs']);
});

test('without the live marker, personal lists fall back to every 3 minutes', async () => {
  const { context, calls, tick, sr } = scheduler({ currentView: 'applications' });
  sr.signalLive = false;
  context.applicationsAt = ago(120000);
  await tick();
  assert.deepEqual(calls, []);
  context.applicationsAt = ago(181000);
  await tick();
  assert.deepEqual(calls, ['applications']);
});

test('server: application events set listsChangedAt; chat messages do not', async () => {
  addUser('p'); addUser('a');
  world.seed('jobs/j', { posterId: 'p', title: 'J', groupId: 'g', createdAt: Date.now(), lastActivity: Date.now(), expiresAt: Date.now() + DAY, removed: false, closed: false });
  world.seed('jobs/j/applications/a', { jobId: 'j', applicantId: 'a', posterId: 'p', status: 'applied' });
  await fns.sendJobMessage(asUser('p', { data: { jobId: 'j', applicantId: 'a', text: 'Hi' } }));
  assert.equal(world.get('notifications/a').listsChangedAt, undefined);
  await fns.decideApplication(asUser('p', { data: { jobId: 'j', applicantId: 'a', decision: 'accepted' } }));
  assert.ok(world.get('notifications/a').listsChangedAt > 0);
});

test('server: a feed cache is not rewritten when nothing changed', async () => {
  addUser('m', { joinedGroups: ['g'] });
  world.seed('groups/g', { name: 'G', createdAt: 1 });
  world.seed('jobs/j', { posterId: 'p', title: 'J', groupId: 'g', createdAt: Date.now() - 1000, updatedAt: Date.now() - 1000, lastActivity: Date.now(), expiresAt: Date.now() + DAY, removed: false, closed: false });
  const real = Date.now;
  try {
    await fns.getGroupJobs(asUser('m', { data: { groupId: 'g' } }));
    const version = world.versions.get('feeds/group_g');
    Date.now = () => real() + 5 * 60000;                     // cache is stale, nothing changed
    await fns.getGroupJobs(asUser('m', { data: { groupId: 'g' } }));
    assert.equal(world.versions.get('feeds/group_g'), version);
  } finally { Date.now = real; }
});
