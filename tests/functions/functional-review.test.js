const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('app.js', 'utf8');

function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}

test('group refresh reports changes and preserves the cache on failure', async () => {
  const context = vm.createContext({
    STATE: { groups: [{ id: 'g', postCount: 1 }] },
    listCache: {},
    API: { getGroups: async () => [{ id: 'g', postCount: 2 }] },
    saveListCache() {}, isFresh: () => false, LIST_CACHE_MS: { groups: 1 }
  });
  vm.runInContext(section('async function ensureGroups(', 'async function ensureMyJobs('), context);
  assert.equal(await vm.runInContext('ensureGroups()', context), true);
  assert.equal(await vm.runInContext('ensureGroups()', context), false);
  context.API.getGroups = async () => null;
  assert.equal(await vm.runInContext('ensureGroups()', context), false);
  assert.equal(context.STATE.groups[0].postCount, 2);
});

test('training links are available to enrolled learners and the trainer', () => {
  const context = vm.createContext({
    STATE: {
      trainings: [{ id: 't', trainerId: 'trainer' }],
      enrollments: { t_learner: { status: 'joined' } },
      privateLinks: { t: 'https://example.com/session' }
    }
  });
  vm.runInContext(section('function isEnrolled(', 'const trainingLinkRefreshAt'), context);
  assert.equal(vm.runInContext("getTrainingPrivateLink('t', 'learner')", context), 'https://example.com/session');
  assert.equal(vm.runInContext("getTrainingPrivateLink('t', 'trainer')", context), 'https://example.com/session');
  assert.equal(vm.runInContext("getTrainingPrivateLink('t', 'other')", context), null);
});

test('session countdown honors the supplied session length', () => {
  const context = vm.createContext({ Date: { now: () => 10000 } });
  vm.runInContext(section('function formatSessionCountdown(', '// ── Safe Defensive'), context);
  assert.equal(vm.runInContext('formatSessionCountdown(5000, 10000)', context), 'Live now');
  assert.equal(vm.runInContext('formatSessionCountdown(5000, 1000)', context), 'Completed');
});

test('finished sessions are not shown as upcoming', () => {
  const context = vm.createContext({ Date: { now: () => 10000 } });
  vm.runInContext(section('function getNextUpcomingSession(', 'function isSessionLiveOrUpcoming15m('), context);
  assert.equal(vm.runInContext('getNextUpcomingSession({ sessions: [{startAt: 1000, endAt: 5000}] })', context), null);
  assert.equal(vm.runInContext('getNextUpcomingSession({ sessions: [{startAt: 11000, endAt: 12000}, {startAt: 1000, endAt: 5000}] }).startAt', context), 11000);
});

test('training request panel prevents concurrent loads', async () => {
  const context = vm.createContext({ document: { querySelectorAll: () => [] } });
  vm.runInContext(section('let requestPanelLoading = false;', 'async function showMyTrainingRequests('), context);
  const first = vm.runInContext('loadTrainingRequestPanel(() => new Promise(resolve => { globalThis.finish = resolve; }))', context);
  assert.equal(await vm.runInContext('loadTrainingRequestPanel(() => 2)', context), null);
  context.finish(1);
  assert.equal(await first, 1);
});

test('a removed profile photo stays cleared in the displayed profile', () => {
  const auth = fs.readFileSync('auth.js', 'utf8');
  const start = auth.indexOf('function applySavedProfile(');
  const end = auth.indexOf('/* Shown after sign-in', start);
  const context = vm.createContext({ saveState() {} });
  vm.runInContext(auth.slice(start, end), context);
  const user = { photo: 'https://example.com/photo.jpg' };
  context.user = user;
  assert.equal(vm.runInContext('applySavedProfile(user, { photoRemoved: true, photoURL: "" })', context), true);
  assert.equal(user.photo, null);
});
