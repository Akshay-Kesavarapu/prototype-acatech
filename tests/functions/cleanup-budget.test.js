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
