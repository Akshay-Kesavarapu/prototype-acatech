// Firestore rules tests. Run with:  npm run test:rules   (needs Java 21+ and the Firebase CLI)
// They run against the local emulator and never touch the live project.
const { test, before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, orderBy, limit, addDoc } =
  require('firebase/firestore');

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-hiretrainers-rules',
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080
    }
  });
});

after(async () => { await env.cleanup(); });

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    for (const uid of ['u', 'poster', 'app1', 'boss', 'stranger']) {
      await setDoc(doc(db, 'users', uid), { status: 'active', role: 'user' });
    }
    await setDoc(doc(db, 'groups/g1'), { name: 'Java', type: 'technical' });
    await setDoc(doc(db, 'jobs/open1'), { posterId: 'poster', removed: false, closed: false, title: 'Open job', createdAt: Date.now(), expiresAt: Date.now() + 86400000 });
    await setDoc(doc(db, 'jobs/gone1'), { posterId: 'poster', removed: true, title: 'Removed job', createdAt: Date.now(), expiresAt: Date.now() + 86400000 });
    await setDoc(doc(db, 'jobs/open1/applications/app1'), {
      applicantId: 'app1', posterId: 'poster', status: 'applied'
    });
    await setDoc(doc(db, 'jobs/open1/threads/app1/messages/m1'), { senderUid: 'app1', text: 'hi' });
    await setDoc(doc(db, 'wallets/app1'), { coins: 30 });
    await setDoc(doc(db, 'wallets/app1/ledger/l1'), { amount: 30 });
    await setDoc(doc(db, 'users/app1'), { email: 'a@example.com', role: 'user' });
    await setDoc(doc(db, 'notifications/poster/items/n1'), { title: 'x', read: false });
    await setDoc(doc(db, 'auditLog/a1'), { action: 'test' });
    await setDoc(doc(db, 'payments/p1'), { amount: 100 });
  });
});

const as = (uid, claims = {}) =>
  env.authenticatedContext(uid, { email_verified: true, ...claims }).firestore();
const unverified = (uid, claims = {}) =>
  env.authenticatedContext(uid, { email_verified: false, ...claims }).firestore();
const anon = () => env.unauthenticatedContext().firestore();

test('anonymous and unverified users read nothing', async () => {
  await assertFails(getDoc(doc(anon(), 'groups/g1')));
  await assertFails(getDoc(doc(unverified('u'), 'groups/g1')));
  await assertFails(getDoc(doc(unverified('u'), 'jobs/open1')));
});

test('group posts are private: normal users cannot read groups or jobs directly', async () => {
  await assertFails(getDoc(doc(as('u'), 'groups/g1')));
  await assertFails(getDoc(doc(as('u'), 'jobs/open1')));
  await assertFails(getDocs(query(collection(as('u'), 'jobs'), where('removed', '==', false))));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/open1')));
  await assertSucceeds(getDoc(doc(as('boss', { role: 'admin' }), 'groups/g1')));
  await assertSucceeds(getDoc(doc(as('boss', { role: 'admin' }), 'jobs/open1')));
});

test('removed jobs: only the poster and staff can read them', async () => {
  await assertFails(getDoc(doc(as('u'), 'jobs/gone1')));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/gone1')));
  await assertSucceeds(getDoc(doc(as('boss', { role: 'admin' }), 'jobs/gone1')));
  await assertSucceeds(getDoc(doc(as('boss', { role: 'super-admin' }), 'jobs/gone1')));
});

test('nobody writes jobs, groups, wallets or applications from a client', async () => {
  await assertFails(setDoc(doc(as('poster'), 'jobs/new1'), { posterId: 'poster' }));
  await assertFails(updateDoc(doc(as('poster'), 'jobs/open1'), { title: 'changed' }));
  await assertFails(deleteDoc(doc(as('poster'), 'jobs/open1')));
  await assertFails(setDoc(doc(as('boss', { role: 'super-admin' }), 'groups/g2'), { name: 'x' }));
  await assertFails(updateDoc(doc(as('app1'), 'wallets/app1'), { coins: 9999 }));
  await assertFails(setDoc(doc(as('app1'), 'jobs/open1/applications/app1'), { status: 'accepted' }));
});

test('applications: applicant and poster read, strangers do not', async () => {
  await assertSucceeds(getDoc(doc(as('app1'), 'jobs/open1/applications/app1')));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/open1/applications/app1')));
  await assertFails(getDoc(doc(as('stranger'), 'jobs/open1/applications/app1')));
});

test('application collection-group lists require the server to enforce job deadlines', async () => {
  const mine = query(collectionGroupRef(as('app1')), where('applicantId', '==', 'app1'));
  await assertFails(getDocs(mine));
  const others = query(collectionGroupRef(as('stranger')), where('applicantId', '==', 'app1'));
  await assertFails(getDocs(others));
});

function collectionGroupRef(db) {
  const { collectionGroup } = require('firebase/firestore');
  return collectionGroup(db, 'applications');
}

test('job chat: only the two people read, and nobody writes directly', async () => {
  await assertSucceeds(getDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m1')));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/open1/threads/app1/messages/m1')));
  await assertFails(getDoc(doc(as('stranger'), 'jobs/open1/threads/app1/messages/m1')));
  await assertFails(setDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m2'), {
    senderUid: 'app1', text: 'direct write', createdAt: new Date()
  }));
});

test('wallet and ledger: owner reads, nobody writes', async () => {
  await assertSucceeds(getDoc(doc(as('app1'), 'wallets/app1')));
  await assertSucceeds(getDoc(doc(as('app1'), 'wallets/app1/ledger/l1')));
  await assertFails(getDoc(doc(as('stranger'), 'wallets/app1')));
  await assertFails(getDoc(doc(as('stranger'), 'wallets/app1/ledger/l1')));
  await assertFails(setDoc(doc(as('app1'), 'wallets/app1/ledger/l2'), { amount: 100 }));
});

test('users: owner only', async () => {
  await assertSucceeds(getDoc(doc(as('app1'), 'users/app1')));
  await assertFails(getDoc(doc(as('stranger'), 'users/app1')));
  await assertFails(updateDoc(doc(as('app1'), 'users/app1'), { role: 'super-admin' }));
  await assertFails(updateDoc(doc(as('app1'), 'users/app1'), { pinnedGroups: ['g1'], mutedGroups: ['g1'] }));
  await assertFails(setDoc(doc(as('app1'), 'users/app1/groupActivity/g1'), { key: 'fake' }));
  await assertFails(getDoc(doc(as('app1'), 'users/app1/groupActivity/g1')));
});

test('private DM deletion blocks old reads and broad queries; only new messages and the other participant remain readable', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'jobs/open1/threads/app1/messages/m1'), { text: 'old', sentAt: 10 });
    await setDoc(doc(db, 'jobs/open1/threads/app1/messages/m2'), { text: 'new', sentAt: 30 });
    await setDoc(doc(db, 'users/app1/jobChats/5_open1_app1'), { deletedBefore: 20 });
  });
  await assertFails(getDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m1')));
  await assertSucceeds(getDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m2')));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/open1/threads/app1/messages/m1')));
  await assertFails(getDocs(collection(as('app1'), 'jobs/open1/threads/app1/messages')));
  await assertSucceeds(getDocs(query(collection(as('app1'), 'jobs/open1/threads/app1/messages'), where('sentAt', '>', 20))));
  await assertFails(setDoc(doc(as('app1'), 'users/app1/jobChats/5_open1_app1'), { deletedBefore: 0 }));
  await assertFails(getDoc(doc(as('poster'), 'users/app1/jobChats/5_open1_app1')));
});

test('notifications: writes go through functions, including marking read', async () => {
  await assertFails(updateDoc(doc(as('poster'), 'notifications/poster/items/n1'), { read: true }));
  await assertFails(updateDoc(doc(as('poster'), 'notifications/poster/items/n1'), { title: 'hacked' }));
  await assertFails(updateDoc(doc(as('poster'), 'notifications/poster/items/n1'), { read: 'yes' }));
  await assertFails(deleteDoc(doc(as('poster'), 'notifications/poster/items/n1')));
  await assertFails(updateDoc(doc(as('stranger'), 'notifications/poster/items/n1'), { read: true }));
});

test('existing verified tokens lose access when an account is locked or deleted', async () => {
  const db = as('app1');
  for (const status of ['disabled', 'deletion_pending', 'deleting']) {
    await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), 'users/app1'), { status }));
    for (const path of ['users/app1', 'groups/g1', 'jobs/open1', 'wallets/app1', 'jobs/open1/threads/app1/messages/m1']) {
      await assertFails(getDoc(doc(db, path)));
    }
  }
  await env.withSecurityRulesDisabled(ctx => deleteDoc(doc(ctx.firestore(), 'users/app1')));
  await assertFails(getDoc(doc(db, 'groups/g1')));
});

test('audit log: staff read it, normal users do not, nobody writes', async () => {
  await assertSucceeds(getDoc(doc(as('boss', { role: 'admin' }), 'auditLog/a1')));
  await assertSucceeds(getDoc(doc(as('boss', { role: 'super-admin' }), 'auditLog/a1')));
  await assertFails(getDoc(doc(as('u'), 'auditLog/a1')));
  await assertFails(getDoc(doc(unverified('boss', { role: 'admin' }), 'auditLog/a1')));
  await assertFails(setDoc(doc(as('boss', { role: 'super-admin' }), 'auditLog/a2'), { action: 'fake' }));
});

test('money records and unknown collections are closed to everyone', async () => {
  await assertFails(getDoc(doc(as('boss', { role: 'super-admin' }), 'payments/p1')));
  await assertFails(getDoc(doc(as('app1'), 'somethingNew/x')));
});

test('interview availability is shared only with the poster and invited accepted applicants', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'jobs/open1/interviewSlots/current'), { dates: ['2027-01-22'], slots: { s1: { booked: false } } });
    await setDoc(doc(db, 'jobs/open1/interviewPrivate/config'), { link: 'https://example.com/secret-meeting' });
    await setDoc(doc(db, 'jobs/open1/interviewBookings/app1'), { slotId: 's1' });
  });
  const path = 'jobs/open1/interviewSlots/current';
  await assertSucceeds(getDoc(doc(as('poster'), path)));
  await assertFails(getDoc(doc(as('app1'), path)));
  await assertFails(getDoc(doc(as('stranger'), path)));
  await env.withSecurityRulesDisabled(ctx => updateDoc(doc(ctx.firestore(), 'jobs/open1/applications/app1'), { status: 'accepted', interviewInvited: true }));
  await assertSucceeds(getDoc(doc(as('app1'), path)));
  await assertFails(updateDoc(doc(as('app1'), path), { slots: {} }));
  for (const uid of ['app1', 'poster', 'stranger']) {
    await assertFails(getDoc(doc(as(uid), 'jobs/open1/interviewPrivate/config')));
    await assertFails(getDoc(doc(as(uid), 'jobs/open1/interviewBookings/app1')));
  }
  await env.withSecurityRulesDisabled(ctx => updateDoc(doc(ctx.firestore(), 'jobs/open1/applications/app1'), { status: 'withdrawn' }));
  await assertFails(getDoc(doc(as('app1'), path)));
});


// Owner rule (1 Jan 2027): a job expires after 60 days WITHOUT ACTIVITY, so an expired job is
// one whose last activity (and posting) is over 60 days old.
test('expired jobs cannot expose cards, applications, messages or interview availability before the daily physical purge', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    const quiet = Date.now() - 61 * 86400000;
    await updateDoc(doc(db, 'jobs/open1'), { createdAt: quiet, firstPostedAt: quiet, lastActivity: quiet, expiresAt: Date.now() - 1000 });
    await setDoc(doc(db, 'jobs/open1/interviewSlots/current'), { slots: {} });
  });
  for (const uid of ['app1', 'poster']) for (const path of ['jobs/open1', 'jobs/open1/applications/app1', 'jobs/open1/threads/app1/messages/m1', 'jobs/open1/interviewSlots/current']) await assertFails(getDoc(doc(as(uid), path)));
});

test('recent activity keeps a job readable even if an older expiresAt was stored', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await updateDoc(doc(ctx.firestore(), 'jobs/open1'), { createdAt: Date.now() - 100 * 86400000, lastActivity: Date.now() - 86400000, expiresAt: Date.now() - 1000 });
  });
  await assertSucceeds(getDoc(doc(as('app1'), 'jobs/open1/applications/app1')));
  await assertSucceeds(getDoc(doc(as('poster'), 'jobs/open1')));
});

test('a partially purged or missing-parent conversation cannot be read directly', async () => {
  await env.withSecurityRulesDisabled(ctx => updateDoc(doc(ctx.firestore(), 'jobs/open1/applications/app1'), { chatDeletedAt: Date.now() }));
  await assertFails(getDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m1')));
  await env.withSecurityRulesDisabled(ctx => deleteDoc(doc(ctx.firestore(), 'jobs/open1')));
  await assertFails(getDoc(doc(as('app1'), 'jobs/open1/threads/app1/messages/m1')));
});

// Live DM inbox (cost plan, 1 Jan 2027): a person can listen to their own inbox rows only.
test('DM inbox: the owner can list their own inbox rows; nobody else can', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await setDoc(doc(ctx.firestore(), 'users/app1/jobChats/5_open1_app1'), { visible: true, pinned: false, lastMessageAt: 10, jobId: 'open1', applicantId: 'app1' });
  });
  const inbox = uid => query(collection(as(uid), `users/app1/jobChats`), where('visible', '==', true), orderBy('pinned', 'desc'), orderBy('lastMessageAt', 'desc'), limit(50));
  await assertSucceeds(getDocs(inbox('app1')));
  await assertFails(getDocs(inbox('poster')));
  await assertFails(getDocs(inbox('boss')));
});
