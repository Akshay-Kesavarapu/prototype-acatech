const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('a lost metadata response retries the same upload', async () => {
  const source = fs.readFileSync('api.js', 'utf8');
  const start = source.indexOf('async uploadDriveFile(');
  const end = source.indexOf('async deleteDriveFile(', start);
  const calls = [];
  let uploads = 0;
  const context = vm.createContext({
    currentUserId: 'user',
    console,
    jobAttachmentType: () => 'application/msword',
    getFirebaseDataModules: async () => ({
      auth: { currentUser: { uid: 'user' } }, storage: {}, functions: {},
      storageApi: { ref: () => ({}), uploadBytes: async () => { uploads++; } },
      httpsCallable: () => async data => {
        calls.push(data);
        if (calls.length === 1) throw Object.assign(new Error('offline'), { code: 'functions/unavailable' });
        return { data: { success: true } };
      }
    })
  });
  vm.runInContext('globalThis.api = {' + source.slice(start, end) + '}', context);
  const result = await context.api.uploadDriveFile({ name: 'resume.doc', size: 100, type: '' });
  assert.equal(result.ok, true);
  assert.equal(result.file.contentType, 'application/msword');
  assert.equal(uploads, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].fileId, calls[1].fileId);
});
