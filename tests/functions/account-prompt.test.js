const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('account prompt stays pending when sign-out fails', async () => {
  const source = fs.readFileSync('auth.js', 'utf8');
  const start = source.indexOf('let accountDecisionPending =');
  const end = source.indexOf('// A user account must have', start);
  let modal;
  let signOutWorks = false;
  const context = vm.createContext({
    render() {}, showModal: value => { modal = value; },
    doSignOut: async () => signOutWorks
  });
  vm.runInContext(source.slice(start, end), context);
  const decision = vm.runInContext('askToKeepAccount()', context);
  assert.equal(await modal.actions.find(a => a.id === 'signout').fn(), false);
  assert.equal(vm.runInContext('accountDecisionPending', context), true);
  signOutWorks = true;
  await modal.actions.find(a => a.id === 'signout').fn();
  assert.equal(await decision, false);
  assert.equal(vm.runInContext('accountDecisionPending', context), false);
});
