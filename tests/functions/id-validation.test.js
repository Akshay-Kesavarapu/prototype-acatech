const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
beforeEach(() => { world.reset(); world.useTestGroup(); addUser('u1'); world.seed('wallets/u1', { coins: 30 }); });

test('a maximum-size request produces a job that can still be closed', async () => {
  const { job } = await fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Job', requestId: 'x'.repeat(128) } }));
  assert.ok(job.id.length > 128);
  assert.equal((await fns.closeJob(asUser('u1', { data: { jobId: job.id } }))).success, true);
});

test('oversized request IDs are rejected rather than truncated into existing IDs', async () => {
  const requestId = 'x'.repeat(128);
  await fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Job', requestId } }));
  await expectCode(fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Different job', requestId: requestId + 'y' } })), 'invalid-argument');
  assert.equal(world.list('jobs').length, 1);
});
