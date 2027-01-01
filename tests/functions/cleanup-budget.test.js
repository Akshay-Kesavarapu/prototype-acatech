// Nightly clean-up time budget and file-scan resume (1 Jan 2027).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { world, loadFolder, addUser } = require('./fakes');
const retention = require('../../functions-groups/lib/retention');
const fns = loadFolder('functions-groups');
const DAY = 86400000;
beforeEach(() => { world.reset(); retention.setBudget(Infinity); });

test('a scan stops when its time share is used up, and says so', async () => {
  for (let i = 0; i < 5; i++) world.seed(`things/t${i}`, { n: i });
  const { getFirestore } = require('firebase-admin/firestore');
  const seen = [];
  retention.setBudget(Date.now() - 1);
  for await (const doc of retention.all(getFirestore().collection('things'))) seen.push(doc.id);
  assert.equal(seen.length, 0);
  assert.equal(retention.budgetHit(), true);
  retention.setBudget(Infinity);
  for await (const doc of retention.all(getFirestore().collection('things'))) seen.push(doc.id);
  assert.equal(seen.length, 5);
  assert.equal(retention.budgetHit(), false);
});

test('one upload area failing to list does not stop the other areas', async () => {
  const old = new Date(Date.now() - 2 * DAY).toISOString();
  world.files['drive/u1/lost'] = { timeCreated: old };
  world.files['jobFiles/u1/lost'] = { timeCreated: old };
  world.files['groupIcons/g1/lost'] = { timeCreated: old };
  world.failGetFilesPrefixes = new Set(['drive/']);
  const summary = await fns.dailyCleanup({});
  assert.ok(summary.failed.includes('attachments/drive'));
  assert.ok(world.files['drive/u1/lost']);               // its area failed: kept for the next run
  assert.equal(world.files['jobFiles/u1/lost'], undefined);
  assert.equal(world.files['groupIcons/g1/lost'], undefined);
});

test('the daily run records how much it did, including unfinished steps, in the audit', async () => {
  addUser('p');
  await fns.dailyCleanup({});
  const audit = world.list('auditLog').find(entry => entry.data.action === 'dailyCleanup');
  assert.ok('documentsDeleted' in audit.data.detail);
  assert.equal(audit.data.detail.unfinished, '');
});

test('priority steps run first, then each later step gets a fair share of the time left', () => {
  const source = fs.readFileSync('functions-groups/index.js', 'utf8');
  assert.match(source, /const order = \[\.\.\.priority, \.\.\.rotating\]/);
  assert.match(source, /setBudget\(i < priority\.length \? endBy - 2 \* 60 \* 1000 : Date\.now\(\) \+ Math\.max\(5000, left \/ \(order\.length - i\)\)\)/);
  assert.match(source, /if \(budgetHit\(\)\) summary\.unfinished\.push\(name\)/);
  // File scans keep their place when they stop early (the position is no longer always reset).
  assert.match(source, /if \(outOfTime\(\)\) break;   \/\/ keep pageToken/);
  assert.match(source, /if \(outOfTime\(\)\) break;   \/\/ keep the cursor/);
});

// Cost rule (1 Jan 2027): the nightly run only looks up items that are due; it never scans
// whole collections. Deep checks run monthly; old notifications and caches use Firestore TTL.
test('the nightly run reads only due items, however much data is stored', async () => {
  addUser('p');
  const now = Date.now();
  for (let i = 0; i < 300; i++) {
    world.seed(`jobs/live${i}`, { posterId: 'p', title: `Job ${i}`, groupId: 'g', createdAt: now, lastActivity: now, expiresAt: now + 30 * DAY, removed: false, closed: false });
    world.seed(`jobs/live${i}/applications/a${i}`, { applicantId: `a${i}`, posterId: 'p', status: 'applied' });
    world.seed(`jobs/live${i}/threads/a${i}/messages/m`, { text: 'Hello', sentAt: now });
    world.seed(`notifications/p/items/n${i}`, { createdAt: now - 40 * DAY, read: false });
  }
  world.reads = 0;
  await fns.dailyCleanup({});
  assert.ok(world.reads < 100, `nightly run read ${world.reads} documents`);   // not the ~1,200 stored
  assert.ok(world.get('jobs/live0/threads/a0/messages/m'));
  // The monthly check is the one that goes through everything.
  world.reads = 0;
  await fns.monthlyCleanup({});
  assert.ok(world.reads > 900, `monthly check read ${world.reads}`);
});

test('notifications and feed caches carry an expiry time for Firestore TTL', async () => {
  addUser('p', { joinedGroups: ['g'] });
  addUser('a');
  world.seed('groups/g', { name: 'G', createdAt: 1 });
  world.seed('jobs/j', { posterId: 'p', title: 'J', groupId: 'g', createdAt: Date.now(), lastActivity: Date.now(), expiresAt: Date.now() + DAY, removed: false, closed: false });
  world.seed('jobs/j/applications/a', { jobId: 'j', applicantId: 'a', posterId: 'p', status: 'applied' });
  await fns.decideApplication(require('./fakes').asUser('p', { data: { jobId: 'j', applicantId: 'a', decision: 'accepted' } }));
  const note = world.list('notifications/a/items')[0].data;
  assert.ok(note.expireAt instanceof Date);
  assert.ok(Math.abs(note.expireAt.getTime() - (note.createdAt + 30 * DAY)) < 1000);
  await fns.getGroupJobs(require('./fakes').asUser('p', { data: { groupId: 'g' } }));
  const feed = world.get('feeds/group_g');
  assert.ok(feed.expireAt instanceof Date);
  assert.equal(feed.expireAt.getTime(), feed.cacheCreatedAt + DAY);
});

test('opening notifications writes the unread counter only when it changed', async () => {
  addUser('u');
  world.seed('notifications/u', { unread: 1 });
  world.seed('notifications/u/items/n1', { createdAt: Date.now(), read: false });
  const before = world.versions.get('notifications/u');
  await fns.getMyNotifications(require('./fakes').asUser('u'));
  assert.equal(world.versions.get('notifications/u'), before);
  world.get('notifications/u').unread = 5;   // e.g. TTL removed unread items
  await fns.getMyNotifications(require('./fakes').asUser('u'));
  assert.equal(world.get('notifications/u').unread, 1);
});

test('the Firestore index file turns on TTL for notifications and caches, and the daily lookups have indexes', () => {
  const file = JSON.parse(fs.readFileSync('firestore.indexes.json', 'utf8'));
  const override = (group, field) => file.fieldOverrides.find(o => o.collectionGroup === group && o.fieldPath === field);
  assert.equal(override('items', 'expireAt').ttl, true);
  assert.equal(override('feeds', 'expireAt').ttl, true);
  assert.ok(override('applications', 'status').indexes.some(i => i.queryScope === 'COLLECTION_GROUP'));
  assert.ok(override('files', 'deleting').indexes.some(i => i.queryScope === 'COLLECTION_GROUP'));
});

// Cost plan items 8, 10, 11, 13 (1 Jan 2027).
test('the trainings list is served from one shared cache document', async () => {
  addUser('u');
  for (let i = 0; i < 40; i++) world.seed(`trainings/t${i}`, { id: `t${i}`, title: `T${i}`, status: 'published', startAt: Date.now() + i, endAt: Date.now() + DAY, updatedAt: Date.now() - 1000 });
  world.seed('trainings/done', { id: 'done', title: 'Done', status: 'completed', endAt: Date.now() - DAY, updatedAt: Date.now() - 1000 });
  const first = await fns.getTrainings(require('./fakes').asUser('u'));
  assert.equal(first.trainings.length, 40);
  world.reads = 0;
  const again = await fns.getTrainings(require('./fakes').asUser('u'));
  assert.equal(again.trainings.length, 40);
  assert.ok(world.reads <= 3, `second load read ${world.reads}`);   // not 40
});

test('big text fields are not indexed; functions may scale up; uploads carry browser caching', () => {
  const file = JSON.parse(fs.readFileSync('firestore.indexes.json', 'utf8'));
  for (const [group, field] of [['jobs', 'template'], ['messages', 'text'], ['trainings', 'content'], ['trainings', 'schedule'], ['feeds', 'items'], ['feeds', 'entries']]) {
    const override = file.fieldOverrides.find(o => o.collectionGroup === group && o.fieldPath === field);
    assert.deepEqual(override?.indexes, [], `${group}.${field}`);
  }
  assert.match(fs.readFileSync('functions-groups/index.js', 'utf8'), /setGlobalOptions\(\{ region: "asia-south1", maxInstances: 30 \}\)/);
  const api = fs.readFileSync('api.js', 'utf8');
  assert.match(api, /cacheControl: 'public, max-age=604800'/);
  assert.match(api, /cacheControl: 'private, max-age=86400'/);
});
