// A small in-memory stand-in for Firestore, Auth, Storage and the Functions SDK, so the
// Cloud Functions can be tested with plain `node --test` (no emulator, no internet, no
// node_modules in the functions folders).
//
// It copies the rules that matter for our bugs:
//  - a transaction that reads AFTER it has written is an error (as in real Firestore),
//  - create() fails when the document exists, update() fails when it does not,
//  - writes in a transaction are applied only if the whole callback succeeds.
// It is a test aid, not proof that the live service behaves identically.

const Module = require("node:module");
const path = require("node:path");

class Timestamp {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
}

const SERVER_TS = { __sentinel: "serverTimestamp" };
const increment = n => ({ __sentinel: "increment", n });

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function storeError(code, message) {
  const error = new Error(message);
  error.storeCode = code;
  return error;
}

function resolveValue(value, existing) {
  if (value && value.__sentinel === "serverTimestamp") return new Timestamp(Date.now());
  if (value && value.__sentinel === "increment") return Number(existing || 0) + value.n;
  return value;
}

function resolveFields(fields, existing = {}) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) out[key] = resolveValue(value, existing[key]);
  return out;
}

class World {
  constructor() {
    this.reset();
  }

  reset() {
    this.createdTimes = new Map();
    this.docs = new Map();      // path -> data
    this.authUsers = new Map(); // uid -> record
    this.files = {};            // storage path -> metadata
    this.calls = [];            // recorded Auth calls
    this.reads = 0;             // documents read (a query that finds nothing counts 1, like Firestore)
    this.idCounter = 0;
    this.beforeTransaction = null;
    this.failAuthDeletion = false;
    this.failRecursiveDelete = false;
    this.failRecursiveDeletePaths = new Set();
    this.failFileDeletionPaths = new Set();
    this.failGetFilesPrefixes = new Set();
    this.testGroup = false;
    this.version = 0;
    this.versions = new Map();
  }

  nextId() { return `auto${++this.idCounter}`; }

  // ── helpers for tests ──
  seed(docPath, data) { if (!this.createdTimes.has(docPath)) this.createdTimes.set(docPath, Date.now()); this.docs.set(docPath, { ...data }); }
  get(docPath) { return this.docs.get(docPath); }
  list(collectionPath) {
    return [...this.docs.entries()]
      .filter(([p]) => parentOf(p) === collectionPath)
      .map(([p, data]) => ({ id: p.split("/").pop(), path: p, data }));
  }
  // Every document in any collection with this name (like collectionGroup).
  listGroup(name) {
    return [...this.docs.entries()]
      .filter(([p]) => parentOf(p).split("/").pop() === name)
      .map(([p, data]) => ({ id: p.split("/").pop(), path: p, data }));
  }
  // Every job belongs to a group (owner rule, 1 Jan 2027). Tests that post jobs without caring
  // about groups call this: it creates group "g0" and new users join it by default.
  useTestGroup() {
    this.testGroup = true;
    this.seed('groups/g0', { name: 'Test group', type: 'technical', createdAt: 1, memberCount: 0 });
  }
  addAuthUser(uid, record = {}) {
    this.authUsers.set(uid, {
      uid,
      email: `${uid}@example.com`,
      emailVerified: true,
      disabled: false,
      customClaims: {},
      metadata: { creationTime: "x", lastSignInTime: "y" },
      ...record
    });
  }

  // ── write primitives ──
  applyWrite(kind, docPath, data, options) {
    if (!this.createdTimes.has(docPath)) this.createdTimes.set(docPath, Date.now());
    this.versions.set(docPath, ++this.version);
    const existing = this.docs.get(docPath);
    if (kind === "create") {
      if (existing) throw storeError(6, `ALREADY_EXISTS: ${docPath}`);
      this.docs.set(docPath, resolveFields(data));
    } else if (kind === "update") {
      if (!existing) throw storeError(5, `NOT_FOUND: ${docPath}`);
      this.docs.set(docPath, { ...existing, ...resolveFields(data, existing) });
    } else if (kind === "set") {
      if (options && options.merge && existing) {
        this.docs.set(docPath, { ...existing, ...resolveFields(data, existing) });
      } else {
        this.docs.set(docPath, resolveFields(data));
      }
    } else if (kind === "delete") {
      this.docs.delete(docPath);
    }
  }
}

function parentOf(docPath) {
  const parts = docPath.split("/");
  parts.pop();
  return parts.join("/");
}

class DocSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
    this.createTime = new Timestamp(ref.world.createdTimes.get(ref.path) || Date.now());
  }
  data() { return this._data === undefined ? undefined : { ...this._data }; }
}

class DocRef {
  constructor(world, docPath) {
    this.world = world;
    this.path = docPath;
    this.id = docPath.split("/").pop();
  }
  collection(name) { return new CollRef(this.world, `${this.path}/${name}`); }
  async get() { this.world.reads += 1; return new DocSnapshot(this, this.world.docs.get(this.path)); }
  async create(data) { this.world.applyWrite("create", this.path, data); }
  async set(data, options) { this.world.applyWrite("set", this.path, data, options); }
  async update(data) { this.world.applyWrite("update", this.path, data); }
  async delete() { this.world.applyWrite("delete", this.path); }
}

class Query {
  constructor(world, collectionPath, filters = [], order = null, max = Infinity, after = undefined) {
    this.world = world; this.collectionPath = collectionPath;
    this.filters = filters; this.order = order; this.max = max; this.after = after;
  }
  copy(changes) {
    const q = new Query(this.world, this.collectionPath, this.filters, this.order, this.max, this.after);
    q.group = this.group;
    return Object.assign(q, changes);
  }
  where(field, op, value) {
    if (!["==", ">", ">=", "<", "in", "array-contains"].includes(op)) throw new Error(`fake Firestore does not support ${op}`);
    return this.copy({ filters: [...this.filters, [field, op, value]] });
  }
  orderBy(field, dir = "asc") { return this.copy({ order: [...(this.order || []), { field, dir }] }); }
  limit(n) { return this.copy({ max: n }); }
  startAfter(...values) { return this.copy({ after: values }); }
  // Like Firestore's count() aggregation.
  count() { return { get: async () => { const snap = await this.get(); return { data: () => ({ count: snap.docs.length }) }; } }; }
  async get() {
    let rows = this.group ? this.world.listGroup(this.group) : this.world.list(this.collectionPath);
    const fieldValue = (data, field) => field.split('.').reduce((value, key) => value?.[key], data);
    const test = { "==": (a, b) => a === b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "in": (a, b) => b.includes(a), "array-contains": (a, b) => Array.isArray(a) && a.includes(b) };
    for (const [field, op, value] of this.filters) {
      rows = rows.filter(r => fieldValue(r.data, field) !== undefined && test[op](fieldValue(r.data, field), value));
    }
    if (this.order) {
      const orders = this.order.some(o => o.field === '__name__') ? this.order
        : [...this.order, { field: '__name__', dir: this.order.at(-1).dir }];
      const key = (r, field) => {
        if (field === "__name__") return r.path;
        const v = r.data[field]; return v && v.toMillis ? v.toMillis() : v;
      };
      const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
      const compareKeys = (row, values) => {
        for (let i = 0; i < values.length; i++) {
          const { field, dir } = orders[i];
          let value = values[i];
          if (field === '__name__' && typeof value === 'string' && !value.includes('/') && this.collectionPath) value = `${this.collectionPath}/${value}`;
          const result = (dir === 'desc' ? -1 : 1) * compare(key(row, field), value);
          if (result) return result;
        }
        return 0;
      };
      rows.sort((a, b) => compareKeys(a, orders.map(o => key(b, o.field))));
      if (this.after !== undefined) {
        const first = this.after[0];
        const values = first instanceof DocSnapshot
          ? orders.map(o => key({ path: first.ref.path, data: first.data() }, o.field))
          : this.after.map(value => value?.path || value);
        rows = rows.filter(r => compareKeys(r, values) > 0);
      }
    }
    rows = rows.slice(0, this.max);
    this.world.reads += Math.max(1, rows.length);
    return {
      docs: rows.map(r => new DocSnapshot(new DocRef(this.world, r.path), r.data))
    };
  }
}

class CollRef extends Query {
  constructor(world, collectionPath) { super(world, collectionPath); this.path = collectionPath; }
  doc(id) { return new DocRef(this.world, `${this.path}/${id || this.world.nextId()}`); }
}

class Transaction {
  constructor(world) { this.world = world; this.writes = []; this.readVersions = new Map(); }
  async get(ref) {
    if (this.writes.length) {
      throw new Error("Firestore transactions require all reads to be executed before all writes.");
    }
    if (ref instanceof DocRef) this.readVersions.set(ref.path, this.world.versions.get(ref.path) || 0);
    else this.queryVersion = this.world.version;
    return ref.get();
  }
  create(ref, data) { this.writes.push(["create", ref.path, data]); return this; }
  set(ref, data, options) { this.writes.push(["set", ref.path, data, options]); return this; }
  update(ref, data) { this.writes.push(["update", ref.path, data]); return this; }
  delete(ref) { this.writes.push(["delete", ref.path]); return this; }
  commit() {
    if ((this.queryVersion !== undefined && this.queryVersion !== this.world.version) ||
        [...this.readVersions].some(([path, version]) => (this.world.versions.get(path) || 0) !== version)) {
      const error = new Error('Transaction conflict'); error.conflict = true; throw error;
    }
    for (const w of this.writes) this.world.applyWrite(...w);
  }
}

class FakeFirestore {
  constructor(world) { this.world = world; }
  async recursiveDelete(ref) {
    if (this.world.failRecursiveDelete || this.world.failRecursiveDeletePaths.has(ref.path)) throw new Error('Temporary recursive deletion failure');
    for (const path of [...this.world.docs.keys()]) {
      if (path === ref.path || path.startsWith(`${ref.path}/`)) this.world.applyWrite('delete', path);
    }
  }
  collection(name) { return new CollRef(this.world, name); }
  doc(docPath) { return new DocRef(this.world, docPath); }
  collectionGroup(name) {
    const q = new Query(this.world, null);
    q.group = name;
    return q;
  }
  async runTransaction(fn) {
    const before = this.world.beforeTransaction;
    this.world.beforeTransaction = null;
    if (before) await before();
    for (let attempt = 0; attempt < 5; attempt++) {
      const transaction = new Transaction(this.world);
      try {
        const result = await fn(transaction);
        transaction.commit();
        return result;
      } catch (error) {
        if (!error.conflict || attempt === 4) throw error;
      }
    }
  }
  batch() {
    const writes = [];
    const world = this.world;
    const batch = {
      create: (ref, data) => { writes.push(["create", ref.path, data]); return batch; },
      set: (ref, data, options) => { writes.push(["set", ref.path, data, options]); return batch; },
      update: (ref, data) => { writes.push(["update", ref.path, data]); return batch; },
      delete: ref => { writes.push(["delete", ref.path]); return batch; },
      commit: async () => { for (const w of writes) world.applyWrite(...w); }
    };
    return batch;
  }
}

class FakeAuth {
  constructor(world) { this.world = world; }
  async getUser(uid) {
    const record = this.world.authUsers.get(uid);
    if (!record) { const error = new Error("auth/user-not-found"); error.code = "auth/user-not-found"; throw error; }
    return record;
  }
  async setCustomUserClaims(uid, claims) {
    (await this.getUser(uid)).customClaims = claims;
    this.world.calls.push(["setCustomUserClaims", uid, claims]);
  }
  async revokeRefreshTokens(uid) {
    (await this.getUser(uid)).tokensValidAfterTime = new Date().toUTCString();
    this.world.calls.push(["revokeRefreshTokens", uid]);
  }
  async updateUser(uid, fields) {
    Object.assign(await this.getUser(uid), fields);
    this.world.calls.push(["updateUser", uid, fields]);
  }
  async listUsers() { return { users: [...this.world.authUsers.values()], pageToken: undefined }; }
  async getUserByEmail(email) {
    const record = [...this.world.authUsers.values()].find(u => u.email === email);
    if (!record) { const e = new Error("no user"); e.code = "auth/user-not-found"; throw e; }
    return record;
  }
  async createUser(fields) {
    const uid = this.world.nextId();
    this.world.addAuthUser(uid, { ...fields, customClaims: {} });
    this.world.calls.push(["createUser", uid, fields]);
    return this.world.authUsers.get(uid);
  }
  async deleteUser(uid) {
    if (this.world.failAuthDeletion) throw new Error("temporary Auth deletion failure");
    this.world.authUsers.delete(uid);
    this.world.calls.push(["deleteUser", uid]);
  }
}

// Loads one of the functions folders with every Firebase module replaced by the fakes.
// Returns { world, fns } where fns is the folder's exports (each function is a plain async
// function taking a request).
const world = new World();
const fakes = {
  // onCall(handler) or onCall(options, handler), like the real one.
  "firebase-functions/v2/https": { onCall: (options, handler) => (typeof options === "function" ? options : handler), HttpsError },
  "firebase-functions/v2": { setGlobalOptions() {} },
  "firebase-functions/v2/storage": { onObjectFinalized: (options, handler) => handler },
  "firebase-functions/v2/firestore": { onDocumentWritten: (options, handler) => handler },
  "firebase-functions/v2/scheduler": { onSchedule: (options, handler) => handler },
  "firebase-admin/app": { initializeApp() {} },
  "firebase-admin/firestore": {
    getFirestore: () => new FakeFirestore(world),
    FieldPath: { documentId: () => "__name__" },
    FieldValue: { serverTimestamp: () => SERVER_TS, increment }
  },
  "firebase-admin/auth": { getAuth: () => new FakeAuth(world) },
  "firebase-admin/storage": {
    getStorage: () => ({
      bucket: () => ({
        // Like Cloud Storage: names in order; with maxResults, one page and the next page token.
        async getFiles({ prefix = "", maxResults, pageToken } = {}) {
          if (world.failGetFilesPrefixes.has(prefix)) throw new Error('Temporary Storage listing failure');
          const all = Object.keys(world.files).filter(name => name.startsWith(prefix)).sort()
            .map(name => ({ name, metadata: world.files[name] }));
          if (!maxResults) return [all];
          const start = pageToken ? all.findIndex(file => file.name > pageToken) : 0;
          const rows = start < 0 ? [] : all.slice(start, start + maxResults);
          const more = start >= 0 && start + maxResults < all.length;
          return [rows, more ? { prefix, maxResults, pageToken: rows[rows.length - 1].name } : null];
        },
        file: filePath => ({
          async exists() { return [Boolean(world.files[filePath])]; },
          async delete() {
            if (world.failFileDeletionPaths.has(filePath)) throw new Error('Temporary Storage deletion failure');
            if (!world.files[filePath]) throw new Error("No such object");
            delete world.files[filePath];
          },
          async getMetadata() {
            const meta = world.files[filePath];
            if (!meta) throw new Error("No such object");
            return [meta];
          },
          // Like Cloud Storage: custom metadata keys are merged, not replaced.
          async setMetadata(changes) {
            const meta = world.files[filePath];
            if (!meta) throw new Error("No such object");
            meta.metadata = { ...(meta.metadata || {}), ...(changes.metadata || {}) };
            return [meta];
          }
        })
      })
    })
  }
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(fakes, request)) return fakes[request];
  return originalLoad.apply(this, arguments);
};

function loadFolder(folder) {
  const root = path.join(__dirname, "..", "..", folder);
  const entry = path.join(root, "index.js");
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) delete require.cache[key];
  }
  return require(entry);
}

// Builds the "request" object a callable function receives.
function asUser(uid, { verified = true, role, authTime, data = {} } = {}) {
  const token = { email_verified: verified, email: `${uid}@example.com` };
  if (role) token.role = role;
  token.auth_time = authTime !== undefined ? authTime : Math.floor(Date.now() / 1000) - 10;
  // app: a valid App Check token, as the real website sends.
  return { auth: { uid, token }, app: { appId: "test-app" }, data };
}

function anonymous(data = {}) { return { auth: null, app: { appId: "test-app" }, data }; }

// Registers a normal user's profile and sign-in record in the fake world.
function addUser(uid, { role = "user", status = "active", verified = true, joinedGroups } = {}) {
  world.addAuthUser(uid, { emailVerified: verified, customClaims: { role } });
  world.seed(`users/${uid}`, {
    uid, role, status, email: `${uid}@example.com`, phone: '9876543210', termsVersion: '2027-01-01', ...(joinedGroups ? { joinedGroups } : world.testGroup ? { joinedGroups: ['g0'] } : {})
  });
}

async function expectCode(promise, code, reason) {
  try {
    await promise;
  } catch (error) {
    if (error.code !== code) {
      throw new Error(`Expected error code "${code}" but got "${error.code}": ${error.message}`);
    }
    if (reason && !(error.details && error.details.reason === reason)) {
      throw new Error(`Expected reason "${reason}" but got ${JSON.stringify(error.details)}`);
    }
    return error;
  }
  throw new Error(`Expected the call to fail with "${code}", but it succeeded.`);
}

module.exports = { world, loadFolder, asUser, anonymous, addUser, expectCode, Timestamp };
