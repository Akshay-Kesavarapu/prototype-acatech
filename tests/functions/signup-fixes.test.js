// Sign-up fixes (1 Jan 2027): Terms tick never carries over, referral box only while a code can
// still be used, the right sign-in method on page 2, and no double submits.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('auth.js', 'utf8');

// Cuts one top-level function (or let + function) out of auth.js by matching braces.
function cut(startText) {
  const start = source.indexOf(startText);
  assert.ok(start >= 0, `missing: ${startText}`);
  let depth = 0, seen = false;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') { depth++; seen = true; }
    else if (source[i] === '}') { depth--; if (seen && depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error('unbalanced');
}

// The text of a function up to the next top-level function (for simple "does it do X" checks).
const body = startText => {
  const start = source.indexOf(startText);
  assert.ok(start >= 0, `missing: ${startText}`);
  const next = source.slice(start + 1).search(/\n(async )?function /);
  return source.slice(start, start + 1 + next);
};

test('resetting sign-up (after a failed attempt, sign-out, or cancel) forgets the Terms tick', () => {
  const context = vm.createContext({ sessionStorage: { removeItem() {} } });
  vm.runInContext(`let termsAcceptedVersion = '2027-01-01'; let signupMethod, signupDraft, googleSignupProfile, signupResumeFile, completingAccount;
    ${cut('function resetSignupState()')}`, context);
  vm.runInContext('resetSignupState()', context);
  assert.equal(vm.runInContext('termsAcceptedVersion', context), '');
  // A failed "Create account" clears it too.
  assert.match(cut('async function doSignUpFinish()'), /catch \(error\) \{[\s\S]*?termsAcceptedVersion = '';/);
  // Sign-out clears the sign-up state.
  assert.match(cut('function clearClientSession()'), /resetSignupState\(\)/);
});

function page2(completingAccount, signupMethod = 'google') {
  const context = vm.createContext({
    signupMethod, completingAccount, googleSignupProfile: { name: 'Asha', email: 'a@example.com', photo: '' },
    signupDraft: { name: 'Asha', email: 'a@example.com' }, signupLinkCode: 'PRIYA42', signupResumeFile: null,
    escHtml: String, ICONS: new Proxy({}, { get: () => '' }), signupStepperHTML: () => '',
    signupResumeNeedsReselect: () => false, formatFileSize: () => ''
  });
  vm.runInContext(cut('function signUpStep2HTML()'), context);
  return vm.runInContext('signUpStep2HTML()', context);
}

test('page 2 for an email/password account does not say Google', () => {
  const html = page2({ phone: '', viaGoogle: false, referralOpen: false });
  assert.doesNotMatch(html, /Google connected|Your Google account is connected/);
  assert.match(page2({ phone: '', viaGoogle: true, referralOpen: false }), /Google connected/);
});

test('referral box: shown while a code can still be used, hidden and never applied after that', () => {
  const open = page2({ phone: '', viaGoogle: true, referralOpen: true });
  assert.match(open, /<div class="auth-field" >\s*<label class="auth-label" for="s2-refcode">/);
  assert.match(open, /value="PRIYA42"/);
  const late = page2({ phone: '', viaGoogle: true, referralOpen: false });
  assert.match(late, /<div class="auth-field" hidden>\s*<label class="auth-label" for="s2-refcode">/);
  assert.doesNotMatch(late, /value="PRIYA42"/);      // the link's code is not carried in silently
  assert.match(late, /id="s2-refcode" value="" disabled/);
  // A brand-new sign-up (not finishing an existing account) always shows it.
  assert.match(page2(null), /value="PRIYA42"/);
  // finishRegistration reads the box only when it is usable.
  assert.match(body('async function finishRegistration('), /!refInput\.disabled && !refInput\.closest\('\[hidden\]'\)/);
  assert.match(body('async function startAccountCompletion('), /referralOpen: Boolean\(createdAt\) && Date\.now\(\) - createdAt < REFERRAL_WINDOW_MS/);
});

test('Enter pressed twice does not sign in or create the account twice', async () => {
  for (const fn of ['async function doSignUpFinish()', 'async function doSignIn()']) {
    let reads = 0;
    const context = vm.createContext({ authFlowBusy: true, document: { getElementById: () => { reads++; return null; } } });
    vm.runInContext(cut(fn), context);
    await vm.runInContext(fn.includes('SignIn') ? 'doSignIn()' : 'doSignUpFinish()', context);
    assert.equal(reads, 0, fn);   // returned at once: nothing read, nothing sent
  }
});

test('a double tap on Continue (verify email) runs it once', async () => {
  let runs = 0, release;
  const button = { disabled: false, isConnected: true };
  const context = vm.createContext({
    document: { getElementById: () => button },
    inboxContinueOnce: () => { runs++; return new Promise(r => { release = r; }); }
  });
  vm.runInContext(cut('let inboxContinueBusy'), context);   // the flag and the function together
  const first = vm.runInContext('doInboxContinue()', context);
  assert.equal(button.disabled, true);
  await vm.runInContext('doInboxContinue()', context);
  assert.equal(runs, 1);
  release(); await first;
  assert.equal(button.disabled, false);
});
