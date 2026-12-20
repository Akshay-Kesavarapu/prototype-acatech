const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('audit pagination retains entries with identical timestamps', async () => {
  const source = fs.readFileSync('functions-groups/index.js', 'utf8');
  const start = source.indexOf('exports.getAuditLog =');
  const end = source.indexOf('exports.adminDeleteAccount =', start);
  const docs = Array.from({ length: 53 }, (_, i) => ({
    id: String(99 - i), data: () => ({ at: 1000 })
  }));
  function query(after = null, limit = 51) {
    return {
      orderBy() { return this; },
      startAfter(at, id) { return query({ at, id }, limit); },
      limit(n) { return query(after, n); },
      async get() {
        const offset = after ? docs.findIndex(d => d.id === after.id) + 1 : 0;
        return { docs: docs.slice(offset, offset + limit) };
      }
    };
  }
  const context = vm.createContext({
    exports: {}, onCall: fn => fn, requireStaff: async () => {},
    FieldPath: { documentId: () => 'id' },
    getFirestore: () => ({ collection: () => query() }),
    publicAuditEntry: (id, data) => ({ id, ...data })
  });
  vm.runInContext(source.slice(start, end), context);
  const first = await context.exports.getAuditLog({ data: {} });
  const second = await context.exports.getAuditLog({ data: { before: first.nextBefore } });
  assert.equal(first.entries.length, 50);
  assert.equal(second.entries.length, 3);
  assert.equal(new Set([...first.entries, ...second.entries].map(e => e.id)).size, 53);
  assert.equal(second.nextBefore, null);
});
