// Tests for the staff functions (setUserRole, setUserDisabled, listAuthUsers), syncMyAccount,
// and the shared guards file. Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { world, loadFolder, asUser, anonymous, addUser, expectCode } = require("./fakes");

const staff = loadFolder("functions");
const accounts = loadFolder("functions-accounts");

beforeEach(() => world.reset());

const asSuper = (data, over = {}) => asUser("s1", { role: "super-admin", data, ...over });

function setup() {
  addUser("s1", { role: "super-admin" });
  addUser("u1");
}

// ── Shared guards file ──────────────────────────────────────────────────────

test("the three copies of lib/guards.js are identical", () => {
  const read = folder => fs.readFileSync(path.join(__dirname, "..", "..", folder, "lib", "guards.js"), "utf8");
  assert.equal(read("functions"), read("functions-groups"));
  assert.equal(read("functions"), read("functions-accounts"));
});

// ── setUserRole ─────────────────────────────────────────────────────────────

test("setUserRole: refuses signed-out, unverified, normal users and admins", async () => {
  setup(); addUser("a1", { role: "admin" });
  const data = { uid: "u1", role: "admin" };
  await expectCode(staff.setUserRole(anonymous(data)), "unauthenticated");
  await expectCode(staff.setUserRole(asSuper(data, { verified: false })), "failed-precondition", "EMAIL_NOT_VERIFIED");
  await expectCode(staff.setUserRole(asUser("u1", { data })), "permission-denied");
  await expectCode(staff.setUserRole(asUser("a1", { role: "admin", data })), "permission-denied");
});

test("setUserRole: a demoted super-admin with an old token is refused at once", async () => {
  setup();
  world.authUsers.get("s1").customClaims = { role: "user" };   // demoted a minute ago
  await expectCode(staff.setUserRole(asSuper({ uid: "u1", role: "admin" })), "permission-denied");
  assert.equal(world.calls.length, 0);
});

test("setUserRole: changes the claim, ends sessions, updates the profile, writes the audit entry", async () => {
  setup();
  const result = await staff.setUserRole(asSuper({ uid: "u1", role: "admin" }));
  assert.equal(result.success, true);
  assert.equal(world.authUsers.get("u1").customClaims.role, "admin");
  assert.ok(world.calls.some(c => c[0] === "revokeRefreshTokens" && c[1] === "u1"));
  assert.equal(world.get("users/u1").role, "admin");
  const audit = world.list("auditLog");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].data.action, "setUserRole");
  assert.deepEqual(audit[0].data.detail, { from: "user", to: "admin" });
});

test("setUserRole: your own role, bad roles, unverified or disabled targets are refused", async () => {
  setup();
  await expectCode(staff.setUserRole(asSuper({ uid: "s1", role: "user" })), "failed-precondition");
  await expectCode(staff.setUserRole(asSuper({ uid: "u1", role: "owner" })), "invalid-argument");
  world.authUsers.get("u1").emailVerified = false;
  await expectCode(staff.setUserRole(asSuper({ uid: "u1", role: "admin" })), "failed-precondition");
  world.authUsers.get("u1").emailVerified = true;
  world.authUsers.get("u1").disabled = true;
  await expectCode(staff.setUserRole(asSuper({ uid: "u1", role: "admin" })), "failed-precondition");
  assert.equal(world.list("auditLog").length, 0);
});

test("setUserRole: works for a person who has no profile record yet", async () => {
  addUser("s1", { role: "super-admin" });
  world.addAuthUser("newbie", { customClaims: {} });
  await staff.setUserRole(asSuper({ uid: "newbie", role: "admin" }));
  assert.equal(world.authUsers.get("newbie").customClaims.role, "admin");
  assert.equal(world.get("users/newbie"), undefined);
});

// ── setUserDisabled ─────────────────────────────────────────────────────────

test("setUserDisabled: disables, ends sessions, marks the profile, writes the audit entry", async () => {
  setup();
  await staff.setUserDisabled(asSuper({ uid: "u1", disabled: true }));
  assert.equal(world.authUsers.get("u1").disabled, true);
  assert.ok(world.calls.some(c => c[0] === "revokeRefreshTokens" && c[1] === "u1"));
  assert.equal(world.get("users/u1").status, "disabled");
  assert.equal(world.list("auditLog")[0].data.action, "disableUser");

  await staff.setUserDisabled(asSuper({ uid: "u1", disabled: false }));
  assert.equal(world.get("users/u1").status, "active");
  assert.equal(world.list("auditLog").length, 2);
});

test("setUserDisabled: not yourself, super-admin only, valid input", async () => {
  setup();
  await expectCode(staff.setUserDisabled(asSuper({ uid: "s1", disabled: true })), "failed-precondition");
  await expectCode(staff.setUserDisabled(asUser("u1", { data: { uid: "s1", disabled: true } })), "permission-denied");
  await expectCode(staff.setUserDisabled(asSuper({ uid: "u1", disabled: "yes" })), "invalid-argument");
});

// ── listAuthUsers ───────────────────────────────────────────────────────────

test("listAuthUsers: super-admin only, same fields as before", async () => {
  setup();
  await expectCode(staff.listAuthUsers(asUser("u1", {})), "permission-denied");
  const { users } = await staff.listAuthUsers(asSuper({}));
  assert.deepEqual(Object.keys(users[0]).sort(),
    ["creationTime", "disabled", "displayName", "email", "lastSignInTime", "role", "uid"]);
});

// ── syncMyAccount ───────────────────────────────────────────────────────────

const sync = (uid, data, over = {}) => accounts.syncMyAccount(asUser(uid, { data, ...over }));

test("syncMyAccount: creates one active profile in users, even before the email is verified", async () => {
  await sync("n1", { displayName: "Asha", phone: "+91 98765 43210" }, { verified: false });
  const saved = world.get("users/n1");
  assert.equal(saved.status, "active");
  assert.equal(saved.phone, "9876543210");
  assert.equal(saved.role, "user");
  assert.ok(saved.createdAt);
  await expectCode(accounts.syncMyAccount(anonymous({})), "unauthenticated");
});

test("syncMyAccount: a blank value never erases saved details, and status is never reset", async () => {
  await sync("n1", { displayName: "Asha", phone: "9876543210" });
  world.get("users/n1").status = "disabled";
  await sync("n1", { displayName: "", phone: "", photoURL: "" });
  const saved = world.get("users/n1");
  assert.equal(saved.displayName, "Asha");
  assert.equal(saved.phone, "9876543210");
  assert.equal(saved.status, "disabled");
});

test("syncMyAccount: copies the role from the token and keeps only https photo links", async () => {
  await sync("s1", { photoURL: "javascript:alert(1)" }, { role: "super-admin" });
  assert.equal(world.get("users/s1").role, "super-admin");
  assert.equal(world.get("users/s1").photoURL, undefined);
  await sync("s1", { photoURL: "https://example.com/me.png" }, { role: "super-admin" });
  assert.equal(world.get("users/s1").photoURL, "https://example.com/me.png");
});

test("syncMyAccount: carries details over from an old admins record, and leaves the old record alone", async () => {
  world.seed("admins/a1", { phone: "9000000001", createdAt: "OLD", referralCode: "RC1", status: "active", displayName: "Old Admin" });
  await sync("a1", { displayName: "" }, { role: "admin" });
  const saved = world.get("users/a1");
  assert.equal(saved.phone, "9000000001");
  assert.equal(saved.createdAt, "OLD");
  assert.equal(saved.displayName, "Old Admin");
  assert.equal(saved.migratedFrom, "admins/a1");
  assert.ok(world.get("admins/a1"), "the old record must not be deleted automatically");
});

test("syncMyAccount: returns the saved phone even when the app sends a blank one (after a reload)", async () => {
  await sync("n1", { displayName: "Asha", phone: "9876543210" });
  const result = await sync("n1", { displayName: "", phone: "" });
  assert.equal(result.profile.phone, "9876543210");
  assert.equal(result.profile.displayName, "Asha");
  assert.equal(result.profile.status, "active");
});

test("syncMyAccount: returns phone carried over from an old admins record", async () => {
  world.seed("admins/a1", { phone: "9000000001", status: "active" });
  const result = await sync("a1", {}, { role: "admin" });
  assert.equal(result.profile.phone, "9000000001");
});

test("syncMyAccount: accepts +91 and 0 prefixes, refuses bad numbers without saving", async () => {
  assert.equal((await sync("n1", { phone: "+91 98765 43210" })).profile.phone, "9876543210");
  assert.equal((await sync("n2", { phone: "09876543210" })).profile.phone, "9876543210");
  await expectCode(sync("n1", { phone: "12345" }), "invalid-argument");
  await expectCode(sync("n1", { phone: "5876543210" }), "invalid-argument");
  assert.equal(world.get("users/n1").phone, "9876543210");
});
