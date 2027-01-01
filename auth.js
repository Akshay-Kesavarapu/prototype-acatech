/* ═══════════════════════════════════════════════════════════════════════════════
   auth.js — everything about signing in, registering and signing out.

   Loaded by index.html AFTER app.js. It is a classic script (not a module), so it
   shares globals with app.js. app.js only needs to know these entry points:
     renderAuth(app)     draws the auth pages (called when nobody is signed in)
     doSignOut()         signs the user out
   and these helpers used by the profile / staff screens:
     getFirebaseAuthModules(), friendlyFirebaseAuthError(error)

   Registration is TWO pages:
     Page 1 "Account"  : name, email, password, confirm password
     Page 2 "Profile"  : mobile, Aadhaar doorway (coming soon), resume, referral code
   "Continue with Google" skips page 1 and lands straight on page 2.

   Things this file uses from app.js: STATE, ICONS, escHtml, toast, uid, me, render,
   saveState, saveSelf, saveView, resetDemo, isSuperAdmin, navigateTo, showMsg,
   setLoading, formatting constants (COIN_NEW_USER, UPLOAD_MAX_BYTES) and the view
   variables (currentUserId, currentView, staffSubTab, selectedTrainingId).
   ═══════════════════════════════════════════════════════════════════════════════ */


/* ───────────────────────── Validators (auth only) ───────────────────────── */

function normalizeIndianPhone(input) {
  if (!input) return '';
  let cleaned = String(input).replace(/[\s\-\(\)]/g, '');
  if (cleaned.startsWith('+91')) cleaned = cleaned.slice(3);
  else if (cleaned.startsWith('91') && cleaned.length === 12) cleaned = cleaned.slice(2);
  return cleaned;
}

function isValidIndianPhone(phone) {
  return /^[6-9]\d{9}$/.test(normalizeIndianPhone(phone));
}

function validatePhone(phone) {
  return isValidIndianPhone(phone);
}

function validateEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function evaluatePassword(p) {
  const str = p || '';
  const len = str.length >= 8;
  const letter = /[a-zA-Z]/.test(str);
  const number = /[0-9]/.test(str);
  const special = /[^a-zA-Z0-9]/.test(str);

  let score = 0;
  if (len) score++;
  if (letter) score++;
  if (number) score++;
  if (str.length >= 10 || (score === 3 && special)) score++;

  let label = 'none';
  if (str.length === 0) label = 'none';
  else if (score <= 1) label = 'weak';
  else if (score <= 2) label = 'okay';
  else label = 'strong';

  return { len, letter, number, score, label };
}

function validatePassword(p) {
  return {
    len: p.length >= 8,
    letter: /[a-zA-Z]/.test(p),
    number: /[0-9]/.test(p)
  };
}

function isAllowedResume(file) {
  return /\.(pdf|jpe?g|png|docx?)$/i.test(file?.name || '');
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}


/* ───────────────────────── Firebase helpers ───────────────────────── */

let firebaseGoogleUser = null;
let firebaseAuthReadyPromise = null;
const firebaseAuthScriptUrl = typeof document !== 'undefined' ? document.currentScript?.src || document.baseURI : '';

async function getFirebaseAuthModules() {
  if (!firebaseAuthReadyPromise) {
    firebaseAuthReadyPromise = Promise.all([
      import(new URL('./firebase.js', firebaseAuthScriptUrl).href),
      import('https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js')
    ]).then(([config, api]) => ({ ...config, ...api })).catch(error => { firebaseAuthReadyPromise = null; throw error; });
  }
  return firebaseAuthReadyPromise;
}

function friendlyFirebaseAuthError(error) {
  const messages = {
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/user-not-found': 'No account found for this email.',
    'auth/wrong-password': 'Incorrect email or password.',
    'auth/email-already-in-use': 'This email already has an account. Try signing in instead.',
    'auth/weak-password': 'Choose a stronger password.',
    'auth/popup-closed-by-user': 'Google sign-in was cancelled.',
    'auth/cancelled-popup-request': 'Google sign-in was cancelled.',
    'auth/popup-blocked': 'Allow popups and try again.',
    'auth/unauthorized-domain':
      'Add this website domain in Firebase Authentication settings.',
    'auth/network-request-failed':
      'Check your internet connection and try again.',
    'auth/too-many-requests':
      'Too many attempts. Please wait and try again.'
  };
  return messages[error?.code] ||
    error?.message ||
    'Authentication failed. Please try again.';
}

/* Sends what the app knows to users/{uid} and returns the saved record
   ({ displayName, phone, photoURL, status }). Blank values never erase saved ones. */
async function syncAccountWithServer(details = {}) {
  const [{ app }, functionsApi] = await Promise.all([
    import(new URL('./firebase.js', firebaseAuthScriptUrl).href),
    import('https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js')
  ]);

  const functions = functionsApi.getFunctions(app, 'asia-south1');
  const syncMyAccount = functionsApi.httpsCallable(functions, 'syncMyAccount');

  const result = await syncMyAccount({
    displayName: details.displayName || '',
    phone: details.phone || '',
    photoURL: details.photo || '',
    acceptTermsVersion: termsAcceptedVersion
  });

  const saved = result.data?.profile || null;
  if (saved) saved.role = result.data?.role || 'user';
  if (saved?.termsVersion === TERMS_VERSION) termsAcceptedVersion = '';
  return saved;
}

/* The app keeps profiles in memory only, so after a reload it must take the saved
   phone, name and photo from the server. Returns true if anything changed. */
function applySavedProfile(user, saved) {
  if (!user || !saved) return false;
  let changed = false;
  if (saved.phone && saved.phone !== user.phone) { user.phone = saved.phone; changed = true; }
  if (saved.displayName && saved.displayName !== user.displayName) {
    user.displayName = saved.displayName; changed = true;
  }
  if (saved.photoRemoved && user.photo) { user.photo = null; changed = true; }
  else if (saved.photoURL && saved.photoURL !== user.photo) { user.photo = saved.photoURL; changed = true; }
  if (changed) saveState();
  return changed;
}

/* Shown after sign-in while the account waits to be deleted. Resolves true if the person
   keeps the account; otherwise signs out and resolves false. */
let accountDecisionPending = false;
function askToKeepAccount(deleteAfter) {
  accountDecisionPending = true;
  render();
  const when = deleteAfter
    ? new Date(deleteAfter).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
    : 'soon';
  return new Promise(resolve => {
    let decided = false;
    const finish = async (keep) => {
      if (decided) return;
      decided = true;
      if (keep) {
        const res = await API.cancelAccountDeletion();
        if (!res.ok) { toast(res.error, 'error'); decided = false; return false; }
        accountDecisionPending = false;
        toast('Welcome back. Your account will not be deleted.', 'success');
        resolve(true);
        return;
      }
      const signedOut = await doSignOut();
      if (!signedOut) { decided = false; return false; }
      accountDecisionPending = false;
      resolve(false);
    };
    showModal({
      title: 'Your account is set to be deleted',
      dismissible: false,
      body: `<p>You asked to delete this account. It will be deleted for good on <strong>${when}</strong>.</p>
        <p>Do you want to keep it?</p>`,
      actions: [
        { id: 'keep', label: 'Keep my account', cls: 'btn-primary', fn: () => finish(true) },
        { id: 'signout', label: 'Sign out', cls: 'btn-ghost', fn: () => finish(false) }
      ]
    });
  });
}

// A user account must have a mobile number and have agreed to the current Terms (owner
// decision). One that has not (for example after reloading on sign-up page 2) finishes page 2.
function accountIncomplete(saved) {
  return Boolean(saved) && !['admin', 'super-admin'].includes(saved.role) &&
    (!saved.phone || saved.termsVersion !== TERMS_VERSION);
}

async function startAccountCompletion(saved) {
  const { auth } = await getFirebaseAuthModules();
  const fbUser = auth.currentUser;
  if (!fbUser) return;
  firebaseGoogleUser = fbUser;      // page 2's "finish" path works for any sign-in method
  googleSignupProfile = {
    name: saved.displayName || fbUser.displayName || '',
    email: fbUser.email || '',
    photo: saved.photoURL || fbUser.photoURL || ''
  };
  signupMethod = 'google';   // the "finish an existing account" path (works for any sign-in method)
  // A referral code is accepted only in the first hour after the account was created (server
  // rule), so page 2 offers the box only inside that hour.
  const createdAt = Date.parse(fbUser.metadata?.creationTime || '') || 0;
  completingAccount = {
    phone: saved.phone || '',
    viaGoogle: (fbUser.providerData || []).some(p => p?.providerId === 'google.com'),
    referralOpen: Boolean(createdAt) && Date.now() - createdAt < REFERRAL_WINDOW_MS
  };
  currentUserId = null;
  if (window.API && typeof API.setCurrentUser === 'function') API.setCurrentUser(null);
  authScreen = 'signup2';
  authRestoring = false;
  render();
}

// Returns false when the person did not get into the app (chose to sign out, or must finish
// page 2 first); callers then stop.
async function connectApiSession(user) {
  const session = STATE;
  if (window.API && typeof API.setCurrentUser === 'function') {
    API.setCurrentUser(user || null);
  }

  if (user) {
    try {
      const saved = await syncAccountWithServer(user);
      if (STATE !== session) return false;
      // Owner decision: an account waiting to be deleted asks to keep it or sign out.
      if (saved && saved.status === 'deletion_pending') {
        const kept = await askToKeepAccount(saved.deleteAfter);
        if (!kept) return false;
        saved.status = 'active';
      }
      if (accountIncomplete(saved)) {
        await startAccountCompletion(saved);
        return false;
      }
      // The app may hold a newer copy of this person than "user"; update both.
      const live = (STATE.users || []).find(u => u.id === user.id);
      if (live && live !== user) applySavedProfile(live, saved);
      const changed = applySavedProfile(user, saved);
      console.info('Firestore account synchronized:', user.id);
      if (changed) {
        if (window.API && typeof API.setCurrentUser === 'function') API.setCurrentUser(user);
        if (typeof render === 'function') render();
      }
    } catch (error) {
      console.error('Firestore account synchronization failed:', error);
    }
  }

  // Wallet and data sync need a verified email (the server enforces this too).
  let emailVerified = false;
  if (user) {
    try {
      const { auth } = await getFirebaseAuthModules();
      emailVerified = auth.currentUser?.emailVerified === true;
    } catch (error) {
      console.error('Could not check email verification:', error);
    }
  }

  if (user && window.API && emailVerified) {
    try {
      const walletResult = await API.ensureMyWallet();
      if (STATE !== session) return false;

      if (!walletResult.ok) {
       console.error('Wallet initialization failed:', walletResult.error);
      } else {
        user.coins = walletResult.coins;
        API.setCurrentUser(user);
      }

     if (typeof syncStateFromApi === 'function') {
        await syncStateFromApi();
        if (STATE !== session) return false;
      }
    } catch (error) {
      console.error('Wallet/API state sync failed:', error);
    }
    await uploadPendingSignupResume();
    if (typeof render === 'function' && currentUserId === user.id) render();
  }
  return true;
}

// The resume chosen on sign-up page 2 is uploaded once the account can use its Drive
// (a verified email): at once for Google, after "Continue" for email sign-ups.
async function uploadPendingSignupResume() {
  const marker = 'ht_signup_resume_pending';
  let pendingUid = '';
  try { pendingUid = sessionStorage.getItem(marker) || ''; } catch {}
  if (!pendingSignupResume) {
    if (pendingUid && pendingUid === currentUserId) {
      try { sessionStorage.removeItem(marker); } catch {}
      showModal({
        title: 'Select your resume again',
        body: 'Your signup tab was reloaded before the resume could be saved. You can select it again in Drive.',
        actions: [
          { id: 'drive', label: 'Open Drive', cls: 'btn-primary', fn: () => navigateTo('#/drive') },
          { id: 'later', label: 'Later', cls: 'btn-ghost' }
        ]
      });
    }
    return;
  }
  const file = pendingSignupResume;
  pendingSignupResume = null;
  const res = await API.uploadDriveFile(file);
  try { sessionStorage.removeItem(marker); } catch {}
  if (res.ok) {
    STATE.driveFiles = [...(STATE.driveFiles || []).filter(f => f.id !== res.file.id), res.file];
    toast(`Your resume ${file.name} was saved to your Drive.`, 'success');
  } else {
    toast(`Your resume could not be saved (${res.error}). You can add it from Drive.`, 'error');
  }
}

function findFirebaseProfile(firebaseUser) {
  if (!firebaseUser?.uid) return null;
  return (STATE.users || []).find(user => user.id === firebaseUser.uid) || null;
}

function ensureFirebaseProfile(firebaseUser, details = {}) {
  if (!firebaseUser?.uid) {
    throw new Error('Firebase returned an invalid user.');
  }
  if (!STATE.users) STATE.users = [];

  let user = findFirebaseProfile(firebaseUser);

  if (!user) {
    user = {
      id: firebaseUser.uid,
      handle: 'user-' + Math.floor(1000 + Math.random() * 9000),
      displayName:
        details.name ||
        firebaseUser.displayName ||
        (firebaseUser.email || 'New user').split('@')[0],
      email: (firebaseUser.email || '').toLowerCase(),
      authProvider: firebaseUser.providerData?.some(
        provider => provider.providerId === 'google.com'
      ) ? 'firebase-google' : 'firebase-password',
      phone: details.phone || firebaseUser.phoneNumber || '',
      coins: COIN_NEW_USER,
      verified: !!firebaseUser.emailVerified,
      kycVerified: false,
      role: 'user',
      photo: firebaseUser.photoURL || details.photo || null,
      createdAt: Date.now()
    };

    STATE.users.push(user);
    if (!STATE.ledger) STATE.ledger = [];
  } else {
    user.email = (firebaseUser.email || user.email || '').toLowerCase();
    user.displayName =
      details.name || firebaseUser.displayName || user.displayName;
    if (details.phone) user.phone = details.phone;
    if (firebaseUser.photoURL || details.photo) {
      user.photo = firebaseUser.photoURL || details.photo;
    }
    user.verified = !!firebaseUser.emailVerified || user.verified;
  }

  saveState();
  return { user };
}

/**
 * Sync the UI profile role from trusted Firebase custom claims.
 * This controls the UI only; backend/database rules must enforce access.
 */

async function syncFirebaseRole(firebaseUser, profile) {
  const { getIdTokenResult } = await getFirebaseAuthModules();

  const tokenResult = await getIdTokenResult(firebaseUser, true);
  const claimRole = tokenResult.claims.role;

  const allowedRoles = ['user', 'admin', 'super-admin'];
  profile.role = allowedRoles.includes(claimRole) ? claimRole : 'user';

  if (window.API && typeof API.setCurrentUser === 'function') {
    API.setCurrentUser(profile);
  }

  // The data itself is loaded once, by connectApiSession (it used to load twice).
  saveState();
  return profile;
}


/* ───────────────────────── Auth state ───────────────────────── */

// Version of terms.html and privacy.html. Keep in step with TERMS_VERSION in functions-accounts.
const TERMS_VERSION = '2026-12-20';
// Same as REFERRAL_WINDOW_MS in functions-groups: a code can be added only in the first hour.
const REFERRAL_WINDOW_MS = 60 * 60 * 1000;
// Set when the sign-up tick box is ticked; sent with the next account save, then cleared.
let termsAcceptedVersion = '';
const signupLinkParams = new URLSearchParams((window.location.hash.split('?')[1] || ''));
const signupLinkCode = (signupLinkParams.get('ref') || '').trim().toUpperCase().slice(0, 11);
let authScreen = window.location.hash.startsWith('#/auth/signup') ? 'signup' : 'signin';
let signupMethod = 'email'; // 'email' | 'google'  (which door the person came through)
let signupDraft = { name: '', email: '', pass: '' }; // page-1 answers, kept in memory only
let googleSignupProfile = null;
let prefillSignInEmail = '';
let pendingVerificationEmail = '';
let signupResumeFile = null;
// The File itself, kept until the account may upload to its Drive (see uploadPendingSignupResume).
let pendingSignupResume = null;
// Set while a signed-in account finishes page 2 (mobile number, Terms); { phone }.
let completingAccount = null;
let verifyResendTimer = null;
let verifyResendSeconds = 0;
let authFlowBusy = false; // true while a sign-in / registration is mid-way

function signupResumeNeedsReselect() {
  try { return !signupResumeFile && sessionStorage.getItem('ht_signup_resume_draft') === '1'; } catch { return false; }
}

function resetSignupState() {
  // A tick belongs to one sign-up attempt only: never carry it to a later sign-in in this tab.
  termsAcceptedVersion = '';
  signupMethod = 'email';
  signupDraft = { name: '', email: '', pass: '' };
  googleSignupProfile = null;
  signupResumeFile = null;
  try { sessionStorage.removeItem('ht_signup_resume_draft'); } catch {}
  completingAccount = null;
}

/* Keep the user signed in after a page reload. Skipped while a registration or
   sign-in is mid-way, so the person is never pushed into the app before
   finishing page 2 or the verify-email step. */
(async function restoreFirebaseSession() {
  try {
    const { auth, onAuthStateChanged } = await getFirebaseAuthModules();

    onAuthStateChanged(auth, async firebaseUser => {
      if (!firebaseUser) {
        if (currentUserId) { clearClientSession(); render(); }
        finishAuthRestore();
        return;
      }
      if (authFlowBusy || authScreen === 'signup2' || authScreen === 'verify_email') { finishAuthRestore(); return; }

      // An unverified email never gets into the app, not even after a reload.
      if (!firebaseUser.emailVerified) {
        pendingVerificationEmail = firebaseUser.email || '';
        currentUserId = null;
        if (window.API && typeof API.setCurrentUser === 'function') API.setCurrentUser(null);
        authScreen = 'verify_email';
        authRestoring = false;
        render();
        return;
      }

      try {
        const { user } = ensureFirebaseProfile(firebaseUser);
        const previousRole = user.role;
        await syncFirebaseRole(firebaseUser, user);

        currentUserId = user.id;
        saveSelf();
        if (!(await connectApiSession(user))) return;
        authRestoring = false;
        // Draw the page in the address bar (a reload on #/users stays on Users).
        if (typeof handleHashRoute === 'function') handleHashRoute(); else render();
      } catch (error) {
        console.error('Could not restore Firebase user:', error);
        finishAuthRestore();
      }
    });
  } catch (error) {
    console.error('Firebase initialization failed:', error);
    finishAuthRestore();
  }
})();


/* ───────────────────────── Small UI helpers ───────────────────────── */

function shakeSheet() {
  const sheet = document.getElementById('signup-sheet');
  if (!sheet) return;
  sheet.classList.remove('sheet-shake');
  void sheet.offsetWidth; // restart the animation
  sheet.classList.add('sheet-shake');
}

/* Show an error on a registration page and shake the card. */
function signupFail(text) {
  showMsg('auth-msg', escHtml(text));
  shakeSheet();
}

function startResendTimer() {
  if (verifyResendTimer) clearInterval(verifyResendTimer);
  verifyResendSeconds = 30;
  verifyResendTimer = setInterval(() => {
    verifyResendSeconds--;
    const btn = document.getElementById('inbox-resend-btn');
    if (btn) {
      if (verifyResendSeconds > 0) {
        btn.disabled = true;
        btn.textContent = `Resend email (${verifyResendSeconds}s)`;
      } else {
        btn.disabled = false;
        btn.textContent = 'Resend verification email';
      }
    }
    if (verifyResendSeconds <= 0) {
      clearInterval(verifyResendTimer);
      verifyResendTimer = null;
    }
  }, 1000);
}


/* ───────────────────────── Rendering ───────────────────────── */

function renderAuth(app) {
  app.innerHTML = `<div class="auth-overlay" id="auth-overlay"></div>`;
  renderAuthScreen();
}

function renderAuthScreen() {
  const overlay = document.getElementById('auth-overlay');
  if (!overlay) return;

  // Page 2 of the email path needs the page-1 answers; if they are gone
  // (e.g. the page was reloaded) go back to page 1.
  if (authScreen === 'signup2' && signupMethod === 'email' && !signupDraft.email) {
    authScreen = 'signup';
  }
  if (authScreen === 'signup2' && signupMethod === 'google' && !googleSignupProfile) {
    authScreen = 'signup';
    signupMethod = 'email';
  }

  if (authScreen === 'signin')            overlay.innerHTML = signInHTML();
  else if (authScreen === 'signup')       overlay.innerHTML = signUpStep1HTML();
  else if (authScreen === 'signup2')      overlay.innerHTML = signUpStep2HTML();
  else if (authScreen === 'verify_email') overlay.innerHTML = verifyEmailHTML();
  else if (authScreen === 'forgot')       overlay.innerHTML = forgotHTML();
  attachAuthEvents();
}

function signInHTML() {
  const emailValue = prefillSignInEmail || '';
  prefillSignInEmail = ''; // use once
  return `<div class="auth-card">
    <div class="auth-title">HireTrainers</div>
    <div class="auth-sub">Welcome back! Sign in to continue.</div>
    <div id="auth-msg"></div>
    <div class="auth-field">
      <label class="auth-label" for="si-email">Email</label>
      <input class="input" type="email" id="si-email" value="${escHtml(emailValue)}" placeholder="you@example.com" autocomplete="email">
    </div>
    <div class="auth-field">
      <label class="auth-label" for="si-pass">Password</label>
      <div class="auth-input-wrap">
        <input class="input" type="password" id="si-pass" placeholder="••••••••" autocomplete="current-password">
        <button class="auth-toggle" id="si-toggle" type="button" aria-label="Show or hide password">${ICONS.eye}</button>
      </div>
    </div>
    <div style="display:flex;justify-content:flex-end;margin-bottom:14px">
      <a href="#" id="go-forgot" style="font-size:12px">Forgot password?</a>
    </div>
    <button class="btn btn-primary w-full" id="si-btn">Sign in</button>
    <div class="auth-divider">or</div>
    <button class="door-google-btn" id="si-google-btn" type="button" style="border: 1px solid var(--border); box-shadow: none;">
      ${ICONS.google}
      <span>Continue with Google</span>
    </button>

    <div class="auth-footer">Don't have an account? <a href="#" id="go-signup">Sign up</a></div>
  </div>`;
}

/* "Step 1 of 2 — Step 2 of 2" indicator */
function signupStepperHTML(step) {
  return `<div class="signup-steps" role="img" aria-label="Step ${step} of 2">
    <div class="signup-step ${step === 1 ? 'active' : 'done'}">
      <span class="signup-step-dot">${step === 1 ? '1' : ICONS.check}</span>
      <span class="signup-step-label">Account</span>
    </div>
    <div class="signup-step-line ${step === 2 ? 'done' : ''}"></div>
    <div class="signup-step ${step === 2 ? 'active' : ''}">
      <span class="signup-step-dot">2</span>
      <span class="signup-step-label">Profile</span>
    </div>
  </div>`;
}

/* PAGE 1 — name, email, password, confirm password */
function signUpStep1HTML() {
  return `<div class="signup-shell">
    <div class="signup-hero">
      <div class="signup-hero-badge">HIRETRAINERS</div>
      <h1 class="signup-hero-title">Where trainers find their next match</h1>
      <p class="signup-hero-sub">Create your account to discover roles and connect directly.</p>
    </div>

    <div class="signup-sheet" id="signup-sheet">
      ${signupStepperHTML(1)}

      <button class="door-google-btn stagger-1" id="door-google-btn" type="button">
        ${ICONS.google}
        <span>Continue with Google</span>
      </button>

      <div class="door-divider stagger-2">
        <span>or sign up with email</span>
      </div>

      <div id="auth-msg"></div>

      <form id="signup-form" onsubmit="return false;" novalidate>
        <div class="auth-field stagger-3">
          <label class="auth-label" for="su-name">Full name <span class="field-required">*</span></label>
          <input class="input signup-input" type="text" id="su-name" value="${escHtml(signupDraft.name)}" placeholder="e.g. Priya Sharma" autocomplete="name" required>
        </div>

        <div class="auth-field stagger-3">
          <label class="auth-label" for="su-email">Email / Gmail <span class="field-required">*</span></label>
          <input class="input signup-input" type="email" id="su-email" value="${escHtml(signupDraft.email)}" placeholder="priya@example.com" autocomplete="email" required>
        </div>

        <div class="auth-field stagger-4">
          <label class="auth-label" for="su-pass">Create password <span class="field-required">*</span></label>
          <div class="auth-input-wrap">
            <input class="input signup-input" type="password" id="su-pass" value="${escHtml(signupDraft.pass)}" placeholder="At least 8 characters" autocomplete="new-password" required>
            <button class="auth-toggle" id="su-toggle" type="button" aria-label="Show or hide password">${ICONS.eye}</button>
          </div>

          <div class="pw-meter-bars" id="pw-meter-bars" style="margin-top:8px;">
            <div class="pw-bar" id="pw-bar-1"></div>
            <div class="pw-bar" id="pw-bar-2"></div>
            <div class="pw-bar" id="pw-bar-3"></div>
            <span class="pw-meter-label" id="pw-meter-label"></span>
          </div>

          <div class="pw-checklist">
            <div class="pw-check-item" id="chk-len">${ICONS.x} <span>At least 8 characters</span></div>
            <div class="pw-check-item" id="chk-letter">${ICONS.x} <span>Contains a letter</span></div>
            <div class="pw-check-item" id="chk-number">${ICONS.x} <span>Contains a number</span></div>
          </div>
        </div>

        <div class="auth-field stagger-4">
          <label class="auth-label" for="su-confirm">Confirm password <span class="field-required">*</span></label>
          <div class="auth-input-wrap">
            <input class="input signup-input" type="password" id="su-confirm" value="${escHtml(signupDraft.pass)}" placeholder="Type the password again" autocomplete="new-password" required>
            <button class="auth-toggle" id="su-toggle2" type="button" aria-label="Show or hide password">${ICONS.eye}</button>
          </div>
          <div class="pw-match" id="su-match" aria-live="polite"></div>
        </div>

        <button class="btn btn-primary w-full stagger-5" id="su-next-btn" type="button" style="margin-top:18px;">Continue</button>
      </form>

      <div class="signup-footer-signin">
        Already have an account? <a href="#" id="go-signin-link">Sign in</a>
      </div>
    </div>
  </div>`;
}

/* PAGE 2 — mobile, verification (Aadhaar doorway), resume, referral.
   The email path and the Google path share this page. */
function signUpStep2HTML() {
  const isGoogle = signupMethod === 'google';
  // Finishing an existing account: say "Google" only if it really signs in with Google.
  const showsGoogle = completingAccount ? completingAccount.viaGoogle : isGoogle;
  const referralHidden = completingAccount && !completingAccount.referralOpen;
  const name  = isGoogle ? (googleSignupProfile?.name || '')  : signupDraft.name;
  const email = isGoogle ? (googleSignupProfile?.email || '') : signupDraft.email;
  const photo = isGoogle ? (googleSignupProfile?.photo || '') : '';
  const initial = escHtml((name || email || '?').trim().charAt(0).toUpperCase());

  const avatar = photo
    ? `<img class="google-avatar-img" src="${escHtml(photo)}" alt="" referrerpolicy="no-referrer">`
    : `<div class="signup-avatar">${initial}</div>`;

  const who = `<div class="signup-who">
      ${avatar}
      <div class="google-profile-meta">
        <div class="google-profile-name">${escHtml(name)}</div>
        <div class="google-profile-email">${escHtml(email)}${showsGoogle ? ' <span class="google-badge-connected">Google connected</span>' : ''}</div>
      </div>
      ${isGoogle ? '' : '<a href="#" class="signup-who-edit" id="s2-edit-link">Edit</a>'}
    </div>`;

  return `<div class="signup-shell">
    <div class="signup-hero">
      <div class="signup-hero-badge">HIRETRAINERS</div>
      <h1 class="signup-hero-title">${isGoogle ? 'Almost there!' : 'One more step'}</h1>
      <p class="signup-hero-sub">${showsGoogle ? 'Your Google account is connected. Add a few details to finish.' : 'Add a few details to finish your account.'}</p>
    </div>

    <div class="signup-sheet" id="signup-sheet">
      ${signupStepperHTML(2)}
      ${who}

      <div id="auth-msg"></div>

      <form id="s2-form" onsubmit="return false;" novalidate>
        <div class="auth-field">
          <label class="auth-label" for="s2-phone">Mobile number <span class="field-required">*</span></label>
          <input class="input signup-input" type="tel" id="s2-phone" placeholder="+91 98765 43210" autocomplete="tel" inputmode="tel" required value="${escHtml(completingAccount?.phone || '')}">
          <div class="reassurance-row">
            ${ICONS.shield}
            <span>Only you see your phone number. Other users never do.</span>
          </div>
        </div>

        <div class="auth-field">
          <label class="auth-label">Identity verification <span class="optional-tag">Optional</span></label>
          <button type="button" class="aadhaar-btn" disabled>
            <div class="aadhaar-btn-title">
              <span>Verify with Aadhaar</span>
              <span class="aadhaar-pill">Coming soon</span>
            </div>
            <div class="aadhaar-btn-sub">Aadhaar verification will be powered securely by DigiLocker. You will never need to enter your Aadhaar number here.</div>
          </button>
        </div>

        <div class="auth-field">
          <label class="auth-label">Resume / CV <span class="optional-tag">Optional</span></label>
          <div class="resume-drop-area" id="s2-dropzone">
            <input type="file" id="s2-resume-input" class="sr-only" accept=".pdf,.doc,.docx">
            <div id="s2-dropzone-empty" style="${signupResumeFile ? 'display:none;' : ''}">
              <div class="resume-drop-icon">${ICONS.paperclip}</div>
              <div class="resume-drop-title">Drop your resume here or <span class="resume-browse-link">browse</span></div>
              <div class="resume-drop-hint">PDF, DOC or DOCX, up to 10 MB</div>
            </div>
            <div id="s2-dropzone-filled" style="${signupResumeFile ? 'display:flex;' : 'display:none;'} align-items:center; justify-content:center; width:100%;">
              <div class="resume-file-chip">
                ${ICONS.paperclip}
                <span class="resume-file-name" id="s2-file-name">${signupResumeFile ? escHtml(signupResumeFile.name) : ''}</span>
                <span class="resume-file-size" id="s2-file-size">${signupResumeFile ? formatFileSize(signupResumeFile.size) : ''}</span>
                <button type="button" class="resume-remove-btn" id="s2-file-remove" aria-label="Remove resume">✕</button>
              </div>
            </div>
          </div>
          ${signupResumeNeedsReselect() ? '<div class="auth-hint" role="status">Your signup tab was reloaded. Please select your resume again.</div>' : ''}
          <div style="font-size:11px; color:var(--muted); margin-top:6px; display:flex; align-items:center; gap:4px;">
            ${ICONS.check} Saved to your Drive once your email is verified
          </div>
        </div>

        <div class="auth-field" ${referralHidden ? 'hidden' : ''}>
          <label class="auth-label" for="s2-refcode">Referral code <span class="optional-tag">Optional</span></label>
          <input class="input signup-input" type="text" id="s2-refcode" value="${referralHidden ? '' : escHtml(signupLinkCode)}" ${referralHidden ? 'disabled' : ''} placeholder="e.g. PRIYA42" maxlength="11" autocomplete="off" style="text-transform:uppercase;">
          <div id="s2-refcode-msg" style="display:none; font-size:12px; margin-top:4px;"></div>
          <div style="font-size:11px; color:var(--muted); margin-top:4px;">A code can only be added now, while signing up.</div>
        </div>

        <label class="signup-terms" for="s2-terms">
          <input type="checkbox" id="s2-terms">
          <span>I am 18 or older and I agree to the <a href="terms.html" target="_blank" rel="noopener">Terms and Conditions</a> and the <a href="privacy.html" target="_blank" rel="noopener">Privacy Policy</a>. <span class="field-required">*</span></span>
        </label>

        <button class="btn btn-green w-full" id="s2-finish-btn" type="button" style="margin-top:18px;">${isGoogle ? 'Finish' : 'Create account'}</button>
      </form>

      <div class="signup-footer-signin">
        ${isGoogle
          ? '<a href="#" id="s2-cancel-link" style="color:var(--muted); font-weight:normal;">Cancel and use a different account</a>'
          : '<a href="#" id="s2-back-link" style="color:var(--muted); font-weight:normal;">← Back to step 1</a>'}
      </div>
    </div>
  </div>`;
}

function verifyEmailHTML() {
  return `<div class="signup-shell" style="justify-content:center;">
    <div class="inbox-card">
      <div class="inbox-icon-wrap">
        ${ICONS.mail}
      </div>
      <h2 class="inbox-title">Check your inbox</h2>
      <p class="inbox-sub">
        We sent a verification link to<br>
        <strong>${escHtml(pendingVerificationEmail || 'your email')}</strong>
      </p>

      <div class="inbox-actions">
        <a href="https://mail.google.com" target="_blank" rel="noopener noreferrer" class="btn btn-green w-full" style="text-decoration:none; display:flex; align-items:center; justify-content:center; gap:8px;">
          ${ICONS.google}
          <span>Open Gmail</span>
        </a>

        <button type="button" class="btn btn-ghost w-full" id="inbox-resend-btn" ${verifyResendSeconds > 0 ? 'disabled' : ''}>
          ${verifyResendSeconds > 0 ? `Resend email (${verifyResendSeconds}s)` : 'Resend verification email'}
        </button>

        <button type="button" class="btn btn-primary w-full" id="inbox-continue-btn" style="margin-top:6px;">
          Continue to Groups
        </button>
      </div>

      <div class="inbox-cooldown-text">
        Open the link in the email, then tap Continue. Check your spam folder if you cannot find it.
      </div>
    </div>
  </div>`;
}

function forgotHTML() {
  return `<div class="auth-card">
    <div class="auth-title">Forgot password</div>
    <div class="auth-sub">We'll send a reset link to your email address.</div>
    <div id="auth-msg"></div>
    <div class="auth-field">
      <label class="auth-label" for="fp-email">Email</label>
      <input class="input" type="email" id="fp-email" placeholder="you@example.com" autocomplete="email">
    </div>
    <button class="btn btn-primary w-full" id="fp-btn">Send reset link</button>
    <div class="auth-footer"><a href="#" id="go-signin2">Back to sign in</a></div>
  </div>`;
}


/* ───────────────────────── Live password feedback ───────────────────────── */

function updatePasswordStrengthUI(val) {
  const res = evaluatePassword(val);
  const bar1 = document.getElementById('pw-bar-1');
  const bar2 = document.getElementById('pw-bar-2');
  const bar3 = document.getElementById('pw-bar-3');
  const lbl = document.getElementById('pw-meter-label');

  if (bar1 && bar2 && bar3 && lbl) {
    bar1.className = 'pw-bar';
    bar2.className = 'pw-bar';
    bar3.className = 'pw-bar';

    if (res.label === 'weak') {
      bar1.classList.add('weak');
      lbl.textContent = 'Weak';
      lbl.style.color = '#EF4444';
    } else if (res.label === 'okay') {
      bar1.classList.add('okay');
      bar2.classList.add('okay');
      lbl.textContent = 'Okay';
      lbl.style.color = '#F59E0B';
    } else if (res.label === 'strong') {
      bar1.classList.add('strong');
      bar2.classList.add('strong');
      bar3.classList.add('strong');
      lbl.textContent = 'Strong';
      lbl.style.color = '#10B981';
    } else {
      lbl.textContent = '';
    }
  }

  const updateItem = (id, ok) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'pw-check-item' + (ok ? ' ok' : '');
    const span = el.querySelector('span');
    const text = span ? span.textContent : el.textContent;
    el.innerHTML = (ok ? ICONS.check : ICONS.x) + ` <span>${text}</span>`;
  };

  updateItem('chk-len', res.len);
  updateItem('chk-letter', res.letter);
  updateItem('chk-number', res.number);
}

/* "Passwords match" / "Passwords do not match" under the confirm box */
function updatePasswordMatchUI() {
  const pass = document.getElementById('su-pass')?.value || '';
  const confirm = document.getElementById('su-confirm')?.value || '';
  const el = document.getElementById('su-match');
  const input = document.getElementById('su-confirm');
  if (!el) return;

  if (!confirm) {
    el.className = 'pw-match';
    el.innerHTML = '';
    input?.classList.remove('input-ok', 'input-bad');
    return;
  }
  const same = pass === confirm;
  el.className = 'pw-match ' + (same ? 'ok' : 'bad');
  el.innerHTML = (same ? ICONS.check : ICONS.x) + `<span>${same ? 'Passwords match' : 'Passwords do not match'}</span>`;
  input?.classList.toggle('input-ok', same);
  input?.classList.toggle('input-bad', !same);
}


/* ───────────────────────── Resume dropzone ───────────────────────── */

function setupResumeDropzone(prefix) {
  const dropArea = document.getElementById(`${prefix}-dropzone`);
  const fileInput = document.getElementById(`${prefix}-resume-input`);
  const removeBtn = document.getElementById(`${prefix}-file-remove`);
  const emptyWrap = document.getElementById(`${prefix}-dropzone-empty`);
  const filledWrap = document.getElementById(`${prefix}-dropzone-filled`);
  const nameEl = document.getElementById(`${prefix}-file-name`);
  const sizeEl = document.getElementById(`${prefix}-file-size`);

  if (!dropArea || !fileInput) return;

  const handleFile = file => {
    if (!file) return;
    if (file.size > UPLOAD_MAX_BYTES) {
      toast('File size exceeds the 10 MB limit', 'error');
      return;
    }
    const ext = '.' + file.name.split('.').pop().toLowerCase();
    if (!['.pdf', '.doc', '.docx'].includes(ext)) {
      toast('Please upload a PDF, DOC, or DOCX document', 'error');
      return;
    }
    signupResumeFile = file;
    try { sessionStorage.setItem('ht_signup_resume_draft', '1'); } catch {}
    if (nameEl) nameEl.textContent = file.name;
    if (sizeEl) sizeEl.textContent = formatFileSize(file.size);
    if (emptyWrap) emptyWrap.style.display = 'none';
    if (filledWrap) filledWrap.style.display = 'flex';
    toast(`Attached ${file.name}`, 'info');
  };

  dropArea.addEventListener('click', e => {
    if (e.target.closest('.resume-remove-btn')) return;
    fileInput.click();
  });

  fileInput.addEventListener('change', e => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
  });

  dropArea.addEventListener('dragover', e => {
    e.preventDefault();
    dropArea.classList.add('dragover');
  });

  dropArea.addEventListener('dragleave', e => {
    e.preventDefault();
    dropArea.classList.remove('dragover');
  });

  dropArea.addEventListener('drop', e => {
    e.preventDefault();
    dropArea.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFile(file);
  });

  removeBtn?.addEventListener('click', e => {
    e.stopPropagation();
    signupResumeFile = null;
    try { sessionStorage.removeItem('ht_signup_resume_draft'); } catch {}
    fileInput.value = '';
    if (emptyWrap) emptyWrap.style.display = 'block';
    if (filledWrap) filledWrap.style.display = 'none';
  });
}

/* Referral code: auto-fill from ?ref= in the link, and check it live. */
function initReferralInput(inputId, msgId) {
  const inp = document.getElementById(inputId);
  const msg = document.getElementById(msgId);
  if (!inp) return;
  try {
    const hashMatch = (window.location.hash || '').match(/[?&]ref=([A-Za-z0-9_-]+)/i);
    const searchMatch = (window.location.search || '').match(/[?&]ref=([A-Za-z0-9_-]+)/i);
    const urlRef = hashMatch ? hashMatch[1] : (searchMatch ? searchMatch[1] : '');
    if (urlRef && !inp.value) inp.value = urlRef.toUpperCase();
  } catch (e) {}

  // Checked on the server, a moment after typing stops (owner decision: the code can only be
  // entered here, at sign-up, so a typo must be caught now).
  let timer = null;
  let asked = '';
  const checkCode = () => {
    inp.value = inp.value.toUpperCase().replace(/\s+/g, '');
    const code = inp.value.trim();
    clearTimeout(timer);
    if (!code) {
      if (msg) msg.style.display = 'none';
      return;
    }
    if (msg) { msg.style.display = 'block'; msg.style.color = 'var(--muted)'; msg.textContent = 'Checking…'; }
    timer = setTimeout(async () => {
      if (!window.API || typeof API.checkReferralCode !== 'function') return;
      asked = code;
      const check = await API.checkReferralCode(code);
      if (asked !== inp.value.trim() || !msg) return;   // the person kept typing
      msg.style.display = 'block';
      if (check.valid) {
        msg.style.color = '#16A34A';
        msg.textContent = 'Valid code. You and your friend each get 10 coins once your email is verified.';
      } else {
        msg.style.color = '#EF4444';
        msg.textContent = check.ok ? 'This code is not valid. Check it, or leave the box empty.' : (check.error || 'Could not check the code.');
      }
    }, 500);
  };
  inp.addEventListener('input', checkCode);
  if (inp.value) checkCode();
}


/* ───────────────────────── Event wiring ───────────────────────── */

function attachAuthEvents() {
  const bindEye = (btnId, inputId) => {
    document.getElementById(btnId)?.addEventListener('click', () => {
      const inp = document.getElementById(inputId);
      if (inp) inp.type = inp.type === 'password' ? 'text' : 'password';
    });
  };
  bindEye('si-toggle', 'si-pass');
  bindEye('su-toggle', 'su-pass');
  bindEye('su-toggle2', 'su-confirm');

  // Move between screens
  document.getElementById('go-signup')?.addEventListener('click', e => {
    e.preventDefault();
    resetSignupState();
    authScreen = 'signup';
    renderAuthScreen();
  });

  const returnToSignIn = e => {
    e.preventDefault();
    resetSignupState();
    authScreen = 'signin';
    renderAuthScreen();
  };
  document.getElementById('go-signin-link')?.addEventListener('click', returnToSignIn);
  document.getElementById('go-signin2')?.addEventListener('click', returnToSignIn);

  document.getElementById('go-forgot')?.addEventListener('click', e => {
    e.preventDefault();
    authScreen = 'forgot';
    renderAuthScreen();
  });

  // Page 2 → back to page 1 (email path)
  const backToStep1 = e => {
    e.preventDefault();
    authScreen = 'signup';
    renderAuthScreen();
  };
  document.getElementById('s2-back-link')?.addEventListener('click', backToStep1);
  document.getElementById('s2-edit-link')?.addEventListener('click', backToStep1);
  document.getElementById('s2-cancel-link')?.addEventListener('click', cancelGoogleSignup);


  // Google door (sign-in page and register page 1)
  document.getElementById('si-google-btn')?.addEventListener('click', handleGoogleDoor);
  document.getElementById('door-google-btn')?.addEventListener('click', handleGoogleDoor);

  // Page 1: live password meter + match check
  const passInput = document.getElementById('su-pass');
  if (passInput) {
    updatePasswordStrengthUI(passInput.value);
    updatePasswordMatchUI();
    passInput.addEventListener('input', e => {
      updatePasswordStrengthUI(e.target.value);
      updatePasswordMatchUI();
    });
  }
  document.getElementById('su-confirm')?.addEventListener('input', updatePasswordMatchUI);
  // Clear an old error banner as soon as the person edits a field
  document.getElementById('signup-form')?.addEventListener('input', () => {
    const m = document.getElementById('auth-msg'); if (m) m.innerHTML = '';
  });
  document.getElementById('s2-form')?.addEventListener('input', () => {
    const m = document.getElementById('auth-msg'); if (m) m.innerHTML = '';
  });
  ['su-name', 'su-email', 'su-pass', 'su-confirm'].forEach(id =>
    document.getElementById(id)?.addEventListener('keydown', e => e.key === 'Enter' && doSignUpNext())
  );
  document.getElementById('su-next-btn')?.addEventListener('click', doSignUpNext);

  // Page 2
  setupResumeDropzone('s2');
  initReferralInput('s2-refcode', 's2-refcode-msg');
  document.getElementById('s2-finish-btn')?.addEventListener('click', doSignUpFinish);
  document.getElementById('s2-phone')?.addEventListener('keydown', e => e.key === 'Enter' && doSignUpFinish());
  document.getElementById('s2-phone')?.focus();

  // Sign in / forgot / verify
  document.getElementById('si-btn')?.addEventListener('click', doSignIn);
  document.getElementById('si-email')?.addEventListener('keydown', e => e.key === 'Enter' && doSignIn());
  document.getElementById('si-pass')?.addEventListener('keydown', e => e.key === 'Enter' && doSignIn());
  document.getElementById('fp-btn')?.addEventListener('click', doForgot);
  document.getElementById('inbox-resend-btn')?.addEventListener('click', doInboxResend);
  document.getElementById('inbox-continue-btn')?.addEventListener('click', doInboxContinue);
}


/* ───────────────────────── Actions: sign in ───────────────────────── */

async function doSignIn() {
  if (authFlowBusy) return;   // Enter pressed twice, or Enter while the button is working
  const email = document.getElementById('si-email')?.value.trim();
  const pass = document.getElementById('si-pass')?.value;

  if (!email) { showMsg('auth-msg', 'Email is required'); return; }
  if (!validateEmail(email)) { showMsg('auth-msg', 'Enter a valid email address'); return; }
  if (!pass) { showMsg('auth-msg', 'Password is required'); return; }

  const btn = document.getElementById('si-btn');
  setLoading(btn, true, 'Sign in');
  authFlowBusy = true;

  try {
    const { auth, signInWithEmailAndPassword } = await getFirebaseAuthModules();
    const result = await signInWithEmailAndPassword(auth, email, pass);

    if (!result.user.emailVerified) {
      pendingVerificationEmail = result.user.email || email;
      authScreen = 'verify_email';
      startResendTimer();
      renderAuthScreen();
      return;
    }

    const { user } = ensureFirebaseProfile(result.user);
    await syncFirebaseRole(result.user, user);

    currentUserId = user.id;
    if (!(await connectApiSession(user))) return;
    currentView = 'groups';
    saveSelf();
    saveView();

    if (isSuperAdmin(user)) { staffSubTab = 'overview'; superAdminInApp = false; }

    render();
  } catch (error) {
    console.error('Email sign-in failed:', error);
    showMsg('auth-msg', escHtml(friendlyFirebaseAuthError(error)));
  } finally {
    authFlowBusy = false;
    setLoading(btn, false, 'Sign in');
  }
}


/* ───────────────────────── Actions: Google door ───────────────────────── */

async function handleGoogleDoor() {
  authFlowBusy = true;
  try {
    const { auth, googleProvider, signInWithPopup, getAdditionalUserInfo } =
      await getFirebaseAuthModules();

    const result = await signInWithPopup(auth, googleProvider);
    firebaseGoogleUser = result.user;

    // First time with Google? Then go straight to register page 2.
    const isNew = typeof getAdditionalUserInfo === 'function'
      ? !!getAdditionalUserInfo(result)?.isNewUser
      : false;
    // A returning person is asked for a phone only if the SAVED record has none.
    // (The in-memory profile is empty after every reload, so it cannot decide this.)
    let needsPage2 = isNew;
    if (!isNew) {
      try {
        const saved = await syncAccountWithServer({});
        needsPage2 = accountIncomplete(saved);
        if (needsPage2) completingAccount = { phone: saved?.phone || '' };
      } catch (error) {
        console.error('Could not read the saved profile:', error);
        const existing = findFirebaseProfile(firebaseGoogleUser);
        needsPage2 = !!(existing && !existing.phone);
      }
    }

    if (!needsPage2) {
      const { user } = ensureFirebaseProfile(firebaseGoogleUser);
      await syncFirebaseRole(firebaseGoogleUser, user);
      currentUserId = user.id;
      if (!(await connectApiSession(user))) return;
      currentView = 'groups';
      saveSelf();
      saveView();
      toast(`Welcome back, ${user.displayName}!`, 'success');
      render();
      return;
    }

    googleSignupProfile = {
      name: firebaseGoogleUser.displayName || '',
      email: firebaseGoogleUser.email || '',
      photo: firebaseGoogleUser.photoURL || ''
    };
    signupMethod = 'google';
    authScreen = 'signup2';
    renderAuthScreen();
  } catch (error) {
    console.error('Google sign-in failed:', error);
    showMsg('auth-msg', escHtml(friendlyFirebaseAuthError(error)));
  } finally {
    authFlowBusy = false;
  }
}

/* Leave page 2 of the Google path: also sign out of the half-finished Google session. */
async function cancelGoogleSignup(e) {
  e?.preventDefault();
  try {
    const { auth, signOut } = await getFirebaseAuthModules();
    await signOut(auth);
  } catch (error) {
    console.error('Could not clear the Google session:', error);
  }
  firebaseGoogleUser = null;
  resetSignupState();
  authScreen = 'signup';
  renderAuthScreen();
}


/* ───────────────────────── Actions: register ───────────────────────── */

/* Page 1 → page 2 (email path). Nothing is sent to Firebase yet. */
function doSignUpNext() {
  const name = document.getElementById('su-name')?.value.trim() || '';
  const email = document.getElementById('su-email')?.value.trim() || '';
  const pass = document.getElementById('su-pass')?.value || '';
  const confirm = document.getElementById('su-confirm')?.value || '';

  if (!name) return signupFail('Full name is required');
  if (!email || !validateEmail(email)) return signupFail('Please enter a valid email address');

  const check = evaluatePassword(pass);
  if (!check.len || !check.letter || !check.number) {
    return signupFail('Please meet all password requirements');
  }
  if (!confirm) return signupFail('Please confirm your password');
  if (pass !== confirm) return signupFail('Passwords do not match');

  signupDraft = { name, email, pass };
  signupMethod = 'email';
  googleSignupProfile = null;
  authScreen = 'signup2';
  renderAuthScreen();
}

/* Things that happen for every new account, whichever door they used:
   local profile, role, referral code, resume. */
async function finishRegistration(firebaseUser, { name, phone }) {
  const { user } = ensureFirebaseProfile(firebaseUser, {
    name,
    phone: normalizeIndianPhone(phone),
    photo: firebaseUser.photoURL || null
  });
  await syncFirebaseRole(firebaseUser, user);

  // Referral (owner decision): used once, now, on the server. The coins arrive when the email
  // is verified (at once for Google sign-ups).
  // Only a box the person can see counts: a hidden box (too late for a code) is never used.
  const refInput = document.getElementById('s2-refcode');
  const refCode = refInput && !refInput.disabled && !refInput.closest('[hidden]') ? refInput.value.trim().toUpperCase() : '';
  if (refCode && window.API && typeof API.applyReferralCode === 'function') {
    const refRes = await API.applyReferralCode(refCode);
    if (!refRes.ok) {
      toast(`Your account was created, but the referral code was not used: ${refRes.error}`, 'error');
    } else if (refRes.bonus) {
      toast(`Referral code used: ${refRes.bonus} bonus coins added.`, 'success');
    } else {
      toast('Referral code saved. You and your friend each get 10 coins once you verify your email.', 'info');
    }
  }

  // Uploaded by connectApiSession once the account may use its Drive.
  if (signupResumeFile) {
    pendingSignupResume = signupResumeFile;
    try { sessionStorage.setItem('ht_signup_resume_pending', user.id); } catch {}
    try { sessionStorage.removeItem('ht_signup_resume_draft'); } catch {}
    signupResumeFile = null;
  }

  saveState();
  return user;
}

/* Page 2 submit (both doors). */
async function doSignUpFinish() {
  if (authFlowBusy) return;   // a second Enter in the mobile box must not create the account twice
  const phone = document.getElementById('s2-phone')?.value.trim() || '';
  if (!phone || !isValidIndianPhone(phone)) {
    return signupFail('Please enter a valid 10-digit Indian mobile number');
  }
  if (!document.getElementById('s2-terms')?.checked) {
    return signupFail('Please accept the Terms and Conditions and Privacy Policy to continue.');
  }
  termsAcceptedVersion = TERMS_VERSION;

  const isGoogle = signupMethod === 'google';
  const defaultText = isGoogle ? 'Finish' : 'Create account';
  const btn = document.getElementById('s2-finish-btn');
  setLoading(btn, true, defaultText);
  authFlowBusy = true;

  try {
    if (isGoogle) {
      const { auth, updateProfile } = await getFirebaseAuthModules();

      if (!firebaseGoogleUser || auth.currentUser?.uid !== firebaseGoogleUser.uid) {
        throw new Error('Your Google session expired. Please sign in with Google again.');
      }
      const name = googleSignupProfile?.name || firebaseGoogleUser.displayName || '';
      if (name && name !== firebaseGoogleUser.displayName) {
        await updateProfile(firebaseGoogleUser, { displayName: name });
      }

      const user = await finishRegistration(firebaseGoogleUser, { name, phone });

      currentUserId = user.id;
      if (!(await connectApiSession(user))) return;
      currentView = 'groups';
      saveSelf();
      saveView();
      resetSignupState();
      toast(`Welcome to HireTrainers, ${user.displayName}!`, 'success');
      render();
      return;
    }

    // Email + password door: the account is created now, not on page 1,
    // so nobody is left half-registered if they stop after page 1.
    const { name, email, pass } = signupDraft;
    const {
      auth,
      createUserWithEmailAndPassword,
      updateProfile,
      sendEmailVerification
    } = await getFirebaseAuthModules();

    const result = await createUserWithEmailAndPassword(auth, email.toLowerCase(), pass);
    await updateProfile(result.user, { displayName: name });

    const user = await finishRegistration(result.user, { name, phone });
    await sendEmailVerification(result.user);

    // Not logged in yet: this saves the profile only. The wallet and the
    // app wait until the email is verified (see doInboxContinue).
    await connectApiSession(user);
    currentView = 'groups';
    saveView();

    pendingVerificationEmail = email;
    resetSignupState(); // forget the password
    startResendTimer();
    authScreen = 'verify_email';
    renderAuthScreen();
  } catch (error) {
    console.error('Registration failed:', error);
    termsAcceptedVersion = '';   // the tick must be given again on the next attempt
    signupFail(friendlyFirebaseAuthError(error));
    if (error?.code === 'auth/email-already-in-use' || error?.code === 'auth/invalid-email') {
      // The email is the problem, so send them back to page 1 to change it.
      authScreen = 'signup';
      renderAuthScreen();
      signupFail(friendlyFirebaseAuthError(error));
    }
  } finally {
    authFlowBusy = false;
    setLoading(document.getElementById('s2-finish-btn'), false, defaultText);
  }
}


/* ───────────────────────── Actions: forgot password / verify email ───────────────────────── */

async function doForgot() {
  const email = document.getElementById('fp-email')?.value.trim();

  if (!email) { showMsg('auth-msg', 'Email is required'); return; }
  if (!validateEmail(email)) { showMsg('auth-msg', 'Enter a valid email address'); return; }

  const btn = document.getElementById('fp-btn');
  setLoading(btn, true, 'Send reset link');

  try {
    const { auth, sendPasswordResetEmail } = await getFirebaseAuthModules();
    await sendPasswordResetEmail(auth, email);
  } catch (error) {
    console.error('Password reset failed:', error);
    // Same message either way, so the page never reveals whether an account exists.
  } finally {
    showMsg('auth-msg', 'If an account exists, a reset link was sent.', 'success');
    setLoading(btn, false, 'Send reset link');
  }
}

async function doInboxResend() {
  if (verifyResendSeconds > 0) return;

  try {
    const { auth, sendEmailVerification } = await getFirebaseAuthModules();

    if (!auth.currentUser) {
      toast('Please sign in again to resend verification.', 'error');
      return;
    }

    await sendEmailVerification(auth.currentUser);
    startResendTimer();
    toast('Verification email sent. Check your inbox.', 'success');
  } catch (error) {
    console.error('Resend verification failed:', error);
    toast(friendlyFirebaseAuthError(error), 'error');
  }
}

let inboxContinueBusy = false;
async function doInboxContinue() {
  if (inboxContinueBusy) return;   // a double tap must not upload the resume twice
  inboxContinueBusy = true;
  const btn = document.getElementById('inbox-continue-btn');
  if (btn) btn.disabled = true;
  try {
    await inboxContinueOnce();
  } finally {
    inboxContinueBusy = false;
    if (btn && btn.isConnected) btn.disabled = false;
  }
}
async function inboxContinueOnce() {
  try {
    const { auth } = await getFirebaseAuthModules();

    if (!auth.currentUser) {
      toast('Please sign in again.', 'error');
      authScreen = 'signin';
      renderAuthScreen();
      return;
    }

    await auth.currentUser.reload();

    if (!auth.currentUser.emailVerified) {
      toast('Your email is not verified yet. Open the link we emailed you, then tap Continue.', 'error');
      return;
    }

    if (verifyResendTimer) {
      clearInterval(verifyResendTimer);
      verifyResendTimer = null;
    }

    const { user } = ensureFirebaseProfile(auth.currentUser);
    await syncFirebaseRole(auth.currentUser, user); // fetches a fresh token that says "verified"
    currentUserId = user.id;
    if (!(await connectApiSession(user))) return;
    saveSelf();
  } catch (error) {
    console.error('Unable to refresh authentication session:', error);
    toast('Could not check your email status. Check your connection and try again.', 'error');
    return;
  }

  authScreen = 'signin'; // so a later sign-out lands on the sign-in page
  const user = me();
  toast(
    `Welcome, ${user ? user.displayName : 'there'}! Explore groups and jobs freely.`,
    'success'
  );
  render();
}


/* ───────────────────────── Sign out ───────────────────────── */

async function doSignOut() {
  try {
    const { auth, signOut } = await getFirebaseAuthModules();
    await signOut(auth);
  } catch (error) {
    console.error('Firebase sign-out failed:', error);
    toast(friendlyFirebaseAuthError(error), 'error');
    return false;
  }

  clearClientSession();

  if (window.location.hash !== '#/auth/signin') navigateTo('#/auth/signin');
  else render();
  return true;
}

// Firebase sign-out in another tab must clear the same private data as the button.
function clearClientSession() {
  currentUserId = null;
  if (window.API && typeof API.setCurrentUser === 'function') API.setCurrentUser(null);
  // Forget cached lists and close any open chat connection.
  if (typeof clearListCache === 'function') clearListCache();
  if (typeof stopChatLive === 'function') stopChatLive();
  if (typeof stopNotificationWatch === 'function') stopNotificationWatch();
  firebaseGoogleUser = null;
  pendingSignupResume = null;
  if (typeof resetSessionState === 'function') resetSessionState();
  resetSignupState();
  saveSelf();

  authScreen = 'signin';

}
