const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { world, loadFolder, asUser, addUser, expectCode } = require('./fakes');
const fns = loadFolder('functions-groups');
beforeEach(() => { world.reset(); world.useTestGroup(); });

test('verified users cannot post until phone and current Terms are saved', async () => {
  addUser('u1');
  world.seed('wallets/u1', { coins: 30 });
  const profile = world.get('users/u1');
  profile.phone = '';
  await expectCode(fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Test' } })), 'failed-precondition', 'ACCOUNT_INCOMPLETE');
  profile.phone = '9876543210';
  profile.termsVersion = 'old';
  await expectCode(fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Test' } })), 'failed-precondition', 'ACCOUNT_INCOMPLETE');
  profile.termsVersion = '2027-01-01';
  assert.equal((await fns.createJob(asUser('u1', { data: { groupId: "g0", title: 'Test' } }))).success, true);
});

test('incomplete accounts can still request deletion', async () => {
  addUser('u1');
  world.get('users/u1').phone = '';
  assert.equal((await fns.requestAccountDeletion(asUser('u1', { data: { confirm: 'DELETE' } }))).success, true);
});
