const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const { getFirestore } = require('firebase-admin/firestore');
const fns = loadFolder('functions-groups');
const call = data => asUser('member', { data });
beforeEach(() => {
  world.reset();
  addUser('member', { joinedGroups: ['g'] }); addUser('outsider');
  addUser('poster', { joinedGroups: ['g'] });
  world.seed('groups/g', { name: 'Technical', createdAt: 1, memberCount: 2 });
});

test('pin and mute are private account preferences, survive refresh, and clear on exit', async () => {
  await Promise.all([
    fns.setGroupPreferences(call({ groupId: 'g', pinned: true })),
    fns.setGroupPreferences(call({ groupId: 'g', muted: true, userId: 'outsider' }))
  ]);
  const groups = await fns.getGroups(call({}));
  assert.equal(groups.groups[0].pinned, true); assert.equal(groups.groups[0].muted, true);
  assert.equal(world.get('users/outsider').mutedGroups, undefined);
  await fns.setGroupPreferences(call({ groupId: 'g', pinned: false }));
  assert.deepEqual(world.get('users/member').pinnedGroups, []);
  assert.deepEqual(world.get('users/member').mutedGroups, ['g']);
  await fns.leaveGroup(call({ groupId: 'g' }));
  assert.deepEqual(world.get('users/member').mutedGroups, []);
  assert.equal(world.get('groups/g').memberCount, 1);
});

test('group preferences and search enforce membership, verified active accounts, and valid input', async () => {
  for (const name of ['setGroupPreferences', 'searchGroupJobs']) {
    const data = { groupId: 'g', query: 'aws', pinned: true };
    await expectCode(fns[name](asUser('outsider', { data })), 'permission-denied');
    await expectCode(fns[name](asUser('member', { verified: false, data })), 'failed-precondition');
  }
  await expectCode(fns.setGroupPreferences(call({ groupId: 'g', muted: 'yes' })), 'invalid-argument');
  await expectCode(fns.searchGroupJobs(call({ groupId: 'g', query: ' ' })), 'invalid-argument');
  world.seed('users/member', { ...world.get('users/member'), status: 'disabled' });
  await expectCode(fns.setGroupPreferences(call({ groupId: 'g', pinned: true })), 'permission-denied');
});

test('group search reaches older posts with equal timestamps and excludes removed and other-group jobs', async () => {
  for (let i = 0; i < 205; i++) world.seed(`jobs/job${String(i).padStart(3, '0')}`, {
    groupId: 'g', removed: false, createdAt: Date.now() - 100000, title: i < 5 ? 'AWS DevOps' : 'Other role', template: 'Bengaluru pipelines'
  });
  world.seed('jobs/other', { groupId: 'other', removed: false, createdAt: Date.now() - 99999, title: 'AWS DevOps' });
  world.seed('jobs/removed', { groupId: 'g', removed: true, createdAt: Date.now() - 99999, title: 'AWS DevOps' });
  const ids = []; let cursor, pages = 0;
  do {
    const result = await fns.searchGroupJobs(call({ groupId: 'g', query: 'aws bengaluru', cursor }));
    ids.push(...result.jobs.map(job => job.id)); cursor = result.nextCursor; pages++;
  } while (cursor);
  assert.equal(pages, 3); assert.equal(ids.length, 5); assert.equal(new Set(ids).size, 5);
});

async function postEvent(id, fields, previous = null) {
  world.seed(`jobs/${id}`, { groupId: 'g', posterId: 'poster', removed: false, ...fields });
  return { params: { jobId: id }, data: { before: { exists: Boolean(previous), data: () => previous }, after: await getFirestore().collection('jobs').doc(id).get() } };
}

test('group post alerts honour mute, membership and status; retry and old events do not duplicate alerts', async () => {
  addUser('muted', { joinedGroups: ['g'] }); world.seed('users/muted', { ...world.get('users/muted'), mutedGroups: ['g'] });
  addUser('locked', { joinedGroups: ['g'], status: 'disabled' });
  const event = await postEvent('one', { createdAt: Date.now() - 100000, title: 'AWS trainer' });
  await fns.notifyGroupPost(event); await fns.notifyGroupPost(event);
  assert.equal(world.get('notifications/member').unread, 1);
  assert.equal(world.get('notifications/muted'), undefined); assert.equal(world.get('notifications/outsider'), undefined);
  assert.equal(world.get('notifications/locked'), undefined); assert.equal(world.get('notifications/poster'), undefined);
  const notices = await fns.getMyNotifications(call({}));
  assert.equal(notices.notifications[0].groupId, 'g');
  await fns.notifyGroupPost(await postEvent('two', { createdAt: Date.now() - 90000, title: 'Java trainer' }));
  await fns.notifyGroupPost(event);
  assert.equal(world.get('notifications/member/items/group_g').message, 'Java trainer · Job ID: two');
  assert.equal(world.get('notifications/member').unread, 1);
  await fns.markNotificationsRead(call({ all: true }));
  await fns.notifyGroupPost(await postEvent('three', { createdAt: Date.now() - 80000, title: 'Python trainer' }));
  assert.equal(world.get('notifications/member').unread, 1);
  assert.equal(world.get('users/muted/groupActivity/g').key.includes('three'), true);
  await fns.setGroupPreferences(asUser('muted', { data: { groupId: 'g', muted: false } }));
  await fns.notifyGroupPost(await postEvent('four', { createdAt: Date.now() - 70000, title: 'Cloud trainer' }));
  assert.equal(world.get('notifications/muted').unread, 1);
});

test('group alert fanout pages past 100 members and ignores content-only edits', async () => {
  for (let i = 0; i < 101; i++) addUser(`joined${String(i).padStart(3, '0')}`, { joinedGroups: ['g'] });
  await fns.notifyGroupPost(await postEvent('one', { createdAt: Date.now() - 100000, title: 'AWS trainer' }));
  assert.equal(world.get('notifications/joined100').unread, 1);
  const original = world.get('jobs/one').createdAt;
  await fns.notifyGroupPost(await postEvent('one', { createdAt: original, title: 'Edited' }, { createdAt: original }));
  assert.equal(world.get('notifications/joined100/items/group_g').message, 'AWS trainer · Job ID: one');
});

test('group menu follows screenshot order and search has a separate header control', () => {
  const context = vm.createContext({ ICONS: { users: '', search: '', bell: '', back: '' }, document: { addEventListener() {} } });
  vm.runInContext(fs.readFileSync('group-tools.js', 'utf8'), context);
  const html = context.groupMenuHtml({}, false);
  const order = [...html.matchAll(/data-group-action="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(order, ['info', 'search', 'muted', 'pinned', 'exit']);
  assert.match(html, /data-group-search aria-label="Search this group"/);
  assert.doesNotMatch(context.groupMenuHtml({}, true), /data-group-action="exit"/);
  assert.match(context.groupMenuHtml({ pinned: true, muted: true }, false), /Unmute notifications/);
});

test('timed group mute expires on the server and group info is read from the server', async () => {
  const start = Date.now();
  const result = await fns.setGroupPreferences(call({ groupId: 'g', muted: true, muteFor: '8h' }));
  assert.ok(result.muteUntil >= start + 8 * 3600000);
  assert.equal((await fns.getGroupInfo(call({ groupId: 'g' }))).group.muted, true);
  world.seed('users/member', { ...world.get('users/member'), groupMuteUntil: { g: start - 1 } });
  assert.equal((await fns.getGroupInfo(call({ groupId: 'g' }))).group.muted, false);
  await fns.notifyGroupPost(await postEvent('expired', { createdAt: Date.now() - 1000000, title: 'New job' }));
  assert.equal(world.get('notifications/member').unread, 1);
  await expectCode(fns.getGroupInfo(asUser('outsider', { data: { groupId: 'g' } })), 'permission-denied');
  await expectCode(fns.setGroupPreferences(call({ groupId: 'g', muted: true, muteFor: 'forever-ish' })), 'invalid-argument');
});

test('same-title jobs get distinct server IDs and client IDs cannot replace them', async () => {
  addUser('staff', { role: 'admin' });
  const create = requestId => fns.createJob(asUser('staff', { role: 'admin', data: { requestId, title: 'AWS DevOps', groupId: 'g', spotsTotal: 0, jobId: 'client-chosen' } }));
  const first = await create('first_request'), second = await create('second_request');
  assert.notEqual(first.job.id, second.job.id);
  assert.equal(first.job.jobId, first.job.id);
  assert.equal(world.get(`jobs/${first.job.id}`).jobId, first.job.id);
  assert.equal((await create('first_request')).job.id, first.job.id);
  const found = await fns.searchGroupJobs(asUser('staff', { role: 'admin', data: { groupId: 'g', query: first.job.id } }));
  assert.deepEqual(found.jobs.map(job => job.id), [first.job.id]);
});

test('job labels distinguish equal titles, support existing jobs, and failed preference saves do not change the UI', async () => {
  const source = fs.readFileSync('app.js', 'utf8');
  const context = vm.createContext({ escHtml: String, document: { addEventListener() {} }, STATE: { groups: [{ id: 'g', pinned: false }] }, API: { setGroupPreferences: async () => ({ ok: false, error: 'Denied' }) }, toast() {} });
  vm.runInContext(source.slice(source.indexOf('function jobLabelHtml('), source.indexOf('function escHtml(')), context);
  assert.match(context.jobLabelHtml({ title: 'AWS', id: 'existing-id' }), /AWS.*Job ID: existing-id/);
  assert.notEqual(context.jobLabelHtml({ title: 'AWS', id: 'first' }), context.jobLabelHtml({ title: 'AWS', id: 'second' }));
  vm.runInContext(fs.readFileSync('group-tools.js', 'utf8'), context);
  assert.equal(await context.changeGroupPreference('g', { pinned: true }), false);
  assert.equal(context.STATE.groups[0].pinned, false);
});

// ── WhatsApp-style search (owner rule, 1 Jan 2027) ───────────────────────────
test('search index: members (and staff) get every live post 200 at a time; outsiders get nothing', async () => {
  for (let i = 0; i < 250; i++) world.seed(`jobs/p${String(i).padStart(3, '0')}`, { groupId: 'g', title: `Post ${i}`, removed: false, createdAt: Date.now() - i * 1000, posterId: 'poster' });
  world.seed('jobs/gone', { groupId: 'g', title: 'Removed', removed: true, createdAt: Date.now() });
  world.seed('jobs/other', { groupId: 'other', title: 'Other group', removed: false, createdAt: Date.now() });
  const first = await fns.searchGroupJobs(call({ groupId: 'g', index: true }));
  assert.equal(first.jobs.length, 200);
  assert.ok(first.nextCursor);
  const second = await fns.searchGroupJobs(call({ groupId: 'g', index: true, cursor: first.nextCursor }));
  assert.equal(second.jobs.length, 50);
  assert.equal(second.nextCursor, null);
  const ids = [...first.jobs, ...second.jobs].map(job => job.id);
  assert.equal(new Set(ids).size, 250);
  assert.ok(!ids.includes('gone') && !ids.includes('other'));
  await expectCode(fns.searchGroupJobs(asUser('outsider', { data: { groupId: 'g', index: true } })), 'permission-denied', 'JOIN_REQUIRED');
});

function searchContext(posts, query) {
  const source = fs.readFileSync('group-tools.js', 'utf8');
  const escHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const context = vm.createContext({ escHtml, posterNameOf: job => job.posterName || 'User', document: { addEventListener() {} } });
  vm.runInContext(source, context);
  vm.runInContext(`groupSearch = { gid: 'g', query: ${JSON.stringify(query)}, posts: ${JSON.stringify(posts)}, done: true, shown: 50 };`, context);
  return context;
}

test('search filters on every word typed, in any field, newest first', () => {
  const posts = [
    { id: 'a', title: 'AWS trainer', template: 'Weekend batch in Bengaluru', skills: ['aws'], createdAt: 1 },
    { id: 'b', title: 'Azure trainer', template: 'Online', location: 'Bengaluru', createdAt: 3 },
    { id: 'c', title: 'AWS DevOps', location: 'Pune', createdAt: 2, posterName: 'Priya' },
    { id: 'job_xyz', title: 'Python', createdAt: 4 }
  ];
  const ids = query => [...searchContext(posts, query).groupSearchMatches()].map(job => job.id);
  assert.deepEqual(ids('aws'), ['c', 'a']);
  assert.deepEqual(ids('AWS bengaluru'), ['a']);          // every word must match
  assert.deepEqual(ids('bengaluru'), ['b', 'a']);
  assert.deepEqual(ids('priya devops'), ['c']);           // poster name counts
  assert.deepEqual(ids('xyz'), ['job_xyz']);              // Job ID counts
  assert.deepEqual(ids('aws kotlin'), []);
  assert.deepEqual(ids('   '), []);
});

test('matches are highlighted and user text stays escaped', () => {
  const context = searchContext([], '');
  assert.equal(context.highlightWords('AWS trainer in aws', ['aws']), '<mark>AWS</mark> trainer in <mark>aws</mark>');
  assert.equal(context.highlightWords('<b>aws</b>', ['aws']), '&lt;b&gt;<mark>aws</mark>&lt;/b&gt;');
  assert.equal(context.highlightWords('C++ (expert)', ['c++', '(expert']), '<mark>C++</mark> <mark>(expert</mark>)');
  assert.doesNotMatch(context.highlightWords('x', ['<script>']), /<script>/);
});
