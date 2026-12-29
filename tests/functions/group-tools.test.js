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
    groupId: 'g', removed: false, createdAt: 1000, title: i < 5 ? 'AWS DevOps' : 'Other role', template: 'Bengaluru pipelines'
  });
  world.seed('jobs/other', { groupId: 'other', removed: false, createdAt: 1001, title: 'AWS DevOps' });
  world.seed('jobs/removed', { groupId: 'g', removed: true, createdAt: 1001, title: 'AWS DevOps' });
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
  const event = await postEvent('one', { createdAt: 1000, title: 'AWS trainer' });
  await fns.notifyGroupPost(event); await fns.notifyGroupPost(event);
  assert.equal(world.get('notifications/member').unread, 1);
  assert.equal(world.get('notifications/muted'), undefined); assert.equal(world.get('notifications/outsider'), undefined);
  assert.equal(world.get('notifications/locked'), undefined); assert.equal(world.get('notifications/poster'), undefined);
  const notices = await fns.getMyNotifications(call({}));
  assert.equal(notices.notifications[0].groupId, 'g');
  await fns.notifyGroupPost(await postEvent('two', { createdAt: 2000, title: 'Java trainer' }));
  await fns.notifyGroupPost(event);
  assert.equal(world.get('notifications/member/items/group_g').message, 'Java trainer');
  assert.equal(world.get('notifications/member').unread, 1);
  await fns.markNotificationsRead(call({ all: true }));
  await fns.notifyGroupPost(await postEvent('three', { createdAt: 3000, title: 'Python trainer' }));
  assert.equal(world.get('notifications/member').unread, 1);
  assert.equal(world.get('users/muted/groupActivity/g').key.includes('three'), true);
  await fns.setGroupPreferences(asUser('muted', { data: { groupId: 'g', muted: false } }));
  await fns.notifyGroupPost(await postEvent('four', { createdAt: 4000, title: 'Cloud trainer' }));
  assert.equal(world.get('notifications/muted').unread, 1);
});

test('group alert fanout pages past 100 members and ignores content-only edits', async () => {
  for (let i = 0; i < 101; i++) addUser(`joined${String(i).padStart(3, '0')}`, { joinedGroups: ['g'] });
  await fns.notifyGroupPost(await postEvent('one', { createdAt: 1000, title: 'AWS trainer' }));
  assert.equal(world.get('notifications/joined100').unread, 1);
  await fns.notifyGroupPost(await postEvent('one', { createdAt: 1000, title: 'Edited' }, { createdAt: 1000 }));
  assert.equal(world.get('notifications/joined100/items/group_g').message, 'AWS trainer');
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
