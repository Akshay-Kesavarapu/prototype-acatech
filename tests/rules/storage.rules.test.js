// Storage rules tests. Run with:  npm run test:rules   (needs Java 21+ and the Firebase CLI)
const { test, before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { ref, uploadBytes, getBytes, deleteObject } = require('firebase/storage');
const { doc, setDoc, deleteDoc } = require('firebase/firestore');

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-hiretrainers-rules',
    firestore: { host: '127.0.0.1', port: 8080 },
    storage: {
      rules: fs.readFileSync(path.join(__dirname, '..', '..', 'storage.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 9199
    }
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async ctx => {
    for (const uid of ['u1', 'u2', 'staff1']) await setDoc(doc(ctx.firestore(), 'users', uid), { status: 'active' });
  });
});

after(async () => { await env.cleanup(); });

const storageAs = (uid, verified = true) =>
  env.authenticatedContext(uid, { email_verified: verified }).storage();

const bytes = n => new Uint8Array(n).fill(1);
const PDF = { contentType: 'application/pdf' };

test('owner uploads an allowed type', async () => {
  await assertSucceeds(uploadBytes(ref(storageAs('u1'), 'drive/u1/file_1'), bytes(100), PDF));
  await assertSucceeds(uploadBytes(ref(storageAs('u1'), 'drive/u1/file_2'), bytes(100), { contentType: 'image/png' }));
  await assertSucceeds(uploadBytes(ref(storageAs('u1'), 'drive/u1/file_3'), bytes(100), {
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }));
});

test('a registered or deleting Drive file ID cannot receive a replacement upload during deletion', async () => {
  for (const deleting of [false, true]) {
    const id = deleting ? 'pending_delete' : 'registered';
    await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), `driveFiles/u1/files/${id}`), { ownerId: 'u1', deleting }));
    await assertFails(uploadBytes(ref(storageAs('u1'), `drive/u1/${id}`), bytes(100), PDF));
  }
});

test('disallowed type, empty file, oversize and bad file id are refused', async () => {
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/a'), bytes(100), { contentType: 'application/x-msdownload' }));
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/b'), bytes(100), { contentType: 'application/octet-stream' }));
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/c'), bytes(0), PDF));
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/d'), bytes(10 * 1024 * 1024), PDF));
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/bad id!'), bytes(10), PDF));
});

test('another person or an unverified account cannot upload to my folder', async () => {
  await assertFails(uploadBytes(ref(storageAs('u2'), 'drive/u1/x1'), bytes(10), PDF));
  await assertFails(uploadBytes(ref(storageAs('u1', false), 'drive/u1/x2'), bytes(10), PDF));
  await assertFails(uploadBytes(ref(env.unauthenticatedContext().storage(), 'drive/u1/x3'), bytes(10), PDF));
});

test('only the verified owner reads a resume', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await uploadBytes(ref(ctx.storage(), 'drive/u1/r1'), bytes(10), PDF);
  });
  await assertSucceeds(getBytes(ref(storageAs('u1'), 'drive/u1/r1')));
  await assertFails(getBytes(ref(storageAs('u2'), 'drive/u1/r1')));
  await assertFails(getBytes(ref(storageAs('u1', false), 'drive/u1/r1')));
});

test('nobody overwrites or deletes from the app, and other paths are closed', async () => {
  await env.withSecurityRulesDisabled(async ctx => {
    await uploadBytes(ref(ctx.storage(), 'drive/u1/r2'), bytes(10), PDF);
  });
  await assertFails(uploadBytes(ref(storageAs('u1'), 'drive/u1/r2'), bytes(11), PDF));
  await assertFails(deleteObject(ref(storageAs('u1'), 'drive/u1/r2')));
  await assertFails(uploadBytes(ref(storageAs('u1'), 'public/anything'), bytes(10), PDF));
});

test('admins and super-admins cannot upload to the drive', async () => {
  for (const role of ['admin', 'super-admin']) {
    const storage = env.authenticatedContext('staff1', { email_verified: true, role }).storage();
    await assertFails(uploadBytes(ref(storage, 'drive/staff1/file_x'), bytes(100), PDF));
  }
});

test('locked and missing accounts cannot read or upload with an existing token', async () => {
  await env.withSecurityRulesDisabled(ctx => uploadBytes(ref(ctx.storage(), 'drive/u1/existing'), bytes(10), PDF));
  const storage = storageAs('u1');
  for (const status of ['disabled', 'deletion_pending', 'deleting']) {
    await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), 'users/u1'), { status }));
    await assertFails(getBytes(ref(storage, 'drive/u1/existing')));
    await assertFails(uploadBytes(ref(storage, `drive/u1/${status}`), bytes(10), PDF));
    await assertFails(uploadBytes(ref(storage, `jobFiles/u1/${status}`), bytes(10), PDF));
  }
  await env.withSecurityRulesDisabled(ctx => deleteDoc(doc(ctx.firestore(), 'users/u1')));
  await assertFails(uploadBytes(ref(storage, 'drive/u1/missing'), bytes(10), PDF));
});
