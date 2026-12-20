const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('a reloaded signup draft asks for a new selection', () => {
  const source = fs.readFileSync('auth.js', 'utf8');
  const start = source.indexOf('function signupResumeNeedsReselect()');
  const end = source.indexOf('function resetSignupState()', start);
  const context = vm.createContext({
    signupResumeFile: null,
    sessionStorage: { getItem: () => '1' }
  });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(context.signupResumeNeedsReselect(), true);
  context.signupResumeFile = { name: 'resume.pdf' };
  assert.equal(context.signupResumeNeedsReselect(), false);
});

test('a reloaded signup asks the same user to select the resume again', async () => {
  const source = fs.readFileSync('auth.js', 'utf8');
  const start = source.indexOf('async function uploadPendingSignupResume()');
  const end = source.indexOf('function findFirebaseProfile(', start);
  const stored = new Map([['ht_signup_resume_pending', 'user']]);
  const modals = [];
  const destinations = [];
  const context = vm.createContext({
    currentUserId: 'other', pendingSignupResume: null,
    sessionStorage: {
      getItem: key => stored.get(key),
      removeItem: key => stored.delete(key)
    },
    showModal: modal => modals.push(modal),
    navigateTo: destination => destinations.push(destination)
  });
  vm.runInContext(source.slice(start, end), context);
  await context.uploadPendingSignupResume();
  assert.equal(modals.length, 0);
  context.currentUserId = 'user';
  await context.uploadPendingSignupResume();
  assert.equal(modals.length, 1);
  assert.equal(stored.size, 0);
  modals[0].actions[0].fn();
  assert.deepEqual(destinations, ['#/drive']);
  await context.uploadPendingSignupResume();
  assert.equal(modals.length, 1);
});
