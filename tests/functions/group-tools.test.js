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

// Owner rule (1 Jan 2027): no per-member "new post" notices; a WhatsApp-style "New" dot instead.
test('a new post sends no notices; members see a New dot until they open the group', async () => {
  world.seed('wallets/poster', { coins: 10 });
  const { job } = await fns.createJob(asUser('poster', { data: { title: 'AWS trainer', groupId: 'g' } }));
  assert.equal(world.listGroup('items').length, 0);                 // nobody gets a bell notice
  assert.equal(fns.notifyGroupPost, undefined);                     // the fan-out trigger is gone
  const dot = async uid => (await fns.getGroups(asUser(uid))).groups.find(g => g.id === 'g').unread;
  assert.equal(await dot('member'), true);
  assert.equal(await dot('poster'), false);                          // your own post is not "new" to you
  assert.equal(await dot('outsider'), false);                        // not a member
  await fns.getGroupJobs(call({ groupId: 'g' }));                    // member opens the group
  assert.equal(world.get('users/member').groupSeenAt.g, job.createdAt);
  assert.equal(await dot('member'), false);
});

test('opening a group with nothing new writes nothing', async () => {
  world.seed('jobs/old', { groupId: 'g', title: 'Old', removed: false, closed: false, posterId: 'poster', createdAt: Date.now() - 1000, lastActivity: Date.now() - 1000 });
  world.get('groups/g').lastPostAt = Date.now() - 1000;
  await fns.getGroupJobs(call({ groupId: 'g' }));
  const seen = world.get('users/member').groupSeenAt.g;
  const updatedBefore = world.versions.get('users/member');
  await fns.getGroupJobs(call({ groupId: 'g' }));
  await fns.getGroupJobs(call({ groupId: 'g' }));
  assert.equal(world.get('users/member').groupSeenAt.g, seen);
  assert.equal(world.versions.get('users/member'), updatedBefore);   // no write at all
});

test('leaving a group forgets its New-dot record', async () => {
  world.get('users/member').groupSeenAt = { g: 5, other: 7 };
  await fns.leaveGroup(call({ groupId: 'g' }));
  assert.deepEqual(world.get('users/member').groupSeenAt, { other: 7 });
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
// Cost plan item 7: a shared, chunked search index per group.
test('search index: members get every live post from a few shared index documents; outsiders get nothing', async () => {
  for (let i = 0; i < 250; i++) world.seed(`jobs/p${String(i).padStart(3, '0')}`, { groupId: 'g', title: `Post ${i}`, removed: false, createdAt: Date.now() - i * 1000, updatedAt: Date.now() - i * 1000, posterId: 'poster' });
  world.seed('jobs/gone', { groupId: 'g', title: 'Removed', removed: true, createdAt: Date.now() });
  world.seed('jobs/other', { groupId: 'other', title: 'Other group', removed: false, createdAt: Date.now() });
  const all = async () => {
    const ids = []; let chunk = 0;
    do { const page = await fns.searchGroupJobs(call({ groupId: 'g', index: true, chunk })); ids.push(...page.jobs.map(job => job.id)); chunk = page.nextChunk; } while (chunk !== null);
    return ids;
  };
  const ids = await all();
  assert.equal(new Set(ids).size, 250);
  assert.ok(!ids.includes('gone') && !ids.includes('other'));
  world.reads = 0;
  assert.equal((await all()).length, 250);                 // reopened within 2 minutes
  assert.ok(world.reads < 10, `reopening read ${world.reads}`);   // not 250
  await expectCode(fns.searchGroupJobs(asUser('outsider', { data: { groupId: 'g', index: true } })), 'permission-denied', 'JOIN_REQUIRED');
});

test('search index: big posts are split into several documents, and changes show after the refresh', async () => {
  const text = 'x'.repeat(4000);
  for (let i = 0; i < 400; i++) world.seed(`jobs/b${String(i).padStart(3, '0')}`, { groupId: 'g', title: `Big ${i}`, template: text, removed: false, createdAt: Date.now() - 600000 - i * 1000, updatedAt: Date.now() - 600000 - i * 1000, posterId: 'poster' });
  const first = await fns.searchGroupJobs(call({ groupId: 'g', index: true }));
  assert.ok(first.chunks >= 2, `chunks ${first.chunks}`);
  // A new post and a removal, seen after the 2-minute refresh, reading only what changed.
  world.seed('jobs/fresh', { groupId: 'g', title: 'Fresh AWS post', removed: false, createdAt: Date.now(), updatedAt: Date.now(), posterId: 'poster' });
  Object.assign(world.get('jobs/b000'), { removed: true, updatedAt: Date.now() });
  const real = Date.now;
  try {
    Date.now = () => real() + 3 * 60000;
    world.reads = 0;
    const ids = []; let chunk = 0;
    do { const page = await fns.searchGroupJobs(call({ groupId: 'g', index: true, chunk })); ids.push(...page.jobs.map(job => job.id)); chunk = page.nextChunk; } while (chunk !== null);
    assert.ok(ids.includes('fresh'));
    assert.ok(!ids.includes('b000'));
    assert.equal(ids.length, 400);
    assert.ok(world.reads < 40, `refresh read ${world.reads}`);   // not 400
  } finally { Date.now = real; }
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
