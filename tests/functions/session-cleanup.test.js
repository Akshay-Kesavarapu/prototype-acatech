const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('sign-out cleanup clears private state and listeners', () => {
  const source = fs.readFileSync('auth.js', 'utf8');
  const calls = [];
  const context = vm.createContext({
    currentUserId: 'old', window: { API: true }, API: { setCurrentUser: user => calls.push(['user', user]) },
    clearListCache: () => calls.push('cache'), stopChatLive: () => calls.push('chat'),
    stopNotificationWatch: () => calls.push('notifications'), resetSessionState: () => calls.push('state'),
    resetSignupState() {}, saveSelf() {}, firebaseGoogleUser: {}, pendingSignupResume: {}
  });
  vm.runInContext(source.slice(source.indexOf('function clearClientSession()')), context);
  context.clearClientSession();
  assert.equal(context.currentUserId, null);
  assert.equal(context.pendingSignupResume, null);
  assert.deepEqual(calls, [['user', null], 'cache', 'chat', 'notifications', 'state']);
  assert.match(source, /if \(!firebaseUser\) \{\s*if \(currentUserId\) \{ clearClientSession\(\); render\(\); \}/);
});

test('an old wallet response cannot restore a session after sign-out', async () => {
  const source = fs.readFileSync('app.js', 'utf8');
  let finishWallet;
  let restored = false;
  const context = vm.createContext({
    STATE: { users: [{ id: 'old' }] }, currentUserId: 'old', window: { API: true },
    API: { getCurrentUser: async () => ({ id: 'old' }), getWallet: () => new Promise(resolve => { finishWallet = resolve; }), setCurrentUser: () => { restored = true; } },
    restoreListCache() {}
  });
  vm.runInContext(source.slice(source.indexOf('async function runSyncStateFromApi()'), source.indexOf('// ═══════════════════════════════════════════════════════════════════════════════', source.indexOf('async function runSyncStateFromApi()'))), context);
  const pending = context.runSyncStateFromApi();
  await new Promise(resolve => setImmediate(resolve));
  context.STATE = { users: [] };
  context.currentUserId = null;
  finishWallet({ ok: true, coins: 30 });
  await pending;
  assert.equal(context.currentUserId, null);
  assert.equal(restored, false);
  assert.equal(context.STATE.users.length, 0);
});
