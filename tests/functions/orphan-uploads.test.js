const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder } = require('./fakes');
const fns = loadFolder('functions-groups');
beforeEach(() => world.reset());

test('24-hour cleanup removes unreferenced uploads across areas and retains live files', async () => {
  const old = new Date(Date.now() - 25 * 3600000).toISOString();
  const fresh = new Date(Date.now() - 23 * 3600000).toISOString();
  for (const name of [
    'drive/u/unused', 'drive/u/registered', 'drive/u/applied',
    'jobFiles/u/unused', 'jobFiles/u/used',
    'groupIcons/g/unused', 'groupIcons/g/used'
  ]) world.files[name] = { timeCreated: old, generation: '1' };
  world.files['drive/u/fresh'] = { timeCreated: fresh };
  world.seed('driveFiles/u/files/registered', { id: 'registered' });
  world.seed('jobs/j', { createdAt: Date.now(), removed: false });
  world.seed('jobs/j/applications/u', { applicantId: 'u', fileId: 'applied' });
  world.seed('jobs/u_used', { attachment: { path: 'jobFiles/u/used' } });
  world.seed('groups/g', { iconPath: 'groupIcons/g/used' });
  const result = await fns.dailyCleanup({});
  assert.equal(result.filesDeleted, 3);
  for (const name of ['drive/u/unused', 'jobFiles/u/unused', 'groupIcons/g/unused']) assert.equal(world.files[name], undefined);
  for (const name of ['drive/u/registered', 'drive/u/applied', 'drive/u/fresh', 'jobFiles/u/used', 'groupIcons/g/used']) assert.ok(world.files[name]);
});

test('monthly check: 24-hour cleanup removes only abandoned Drive file documents', async () => {
  const old = Date.now() - 25 * 3600000;
  const fresh = Date.now() - 23 * 3600000;
  for (const [id, createdAt] of [['missing', old], ['fresh', fresh], ['used', old], ['stored', old]]) {
    world.seed(`driveFiles/u/files/${id}`, { id, createdAt });
  }
  world.seed('jobs/j', { createdAt: Date.now(), removed: false });
  world.seed('jobs/j/applications/u', { applicantId: 'u', fileId: 'used' });
  world.files['drive/u/stored'] = { timeCreated: new Date(old).toISOString() };
  const result = await fns.monthlyCleanup({});
  assert.equal(result.documentsDeleted, 2);
  assert.equal(world.get('driveFiles/u/files/missing'), undefined);
  assert.equal(world.get('driveFiles/u/files/used'), undefined);
  assert.equal(world.get('jobs/j/applications/u').fileId, null);
  for (const id of ['fresh', 'stored']) assert.ok(world.get(`driveFiles/u/files/${id}`));
  assert.ok(world.files['drive/u/stored']);
});

test('monthly check: daily document cleanup reaches old metadata beyond 2000 newer records', async () => {
  const fresh = Date.now();
  for (let i = 0; i < 2000; i++) {
    const id = String(i).padStart(4, '0');
    world.seed(`driveFiles/u/files/${id}`, { id, createdAt: fresh });
  }
  world.seed('driveFiles/u/files/zz', { id: 'zz', createdAt: fresh - 25 * 3600000 });
  assert.equal((await fns.monthlyCleanup({})).documentsDeleted, 1);
  assert.equal(world.get('system/orphanFileDocumentsCleanup').lastPath, null);
  assert.equal((await fns.monthlyCleanup({})).documentsDeleted, 0);
  assert.equal(world.get('driveFiles/u/files/zz'), undefined);
});
