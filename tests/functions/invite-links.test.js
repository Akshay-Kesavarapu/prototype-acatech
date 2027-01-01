// Tests for blocking chat-group invite links (owner decision) in group posts and job chat.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");

beforeEach(() => { world.reset(); world.useTestGroup(); });

const BLOCKED = [
  "Join https://chat.whatsapp.com/AbCdEf123",
  "whatsapp.com/channel/0029Va",
  "msg me wa.me/919876543210",
  "Telegram: t.me/pythontrainers",
  "https://telegram.me/joinchat/xyz",
  "discord.gg/abc123",
  "https://discord.com/invite/abc",
  "signal.group/#CjQKI",
  "chat . whatsapp . com / AbC",
  "chat[dot]whatsapp[dot]com/AbC",
  "T.ME/Trainers"
];
const ALLOWED = [
  "See https://www.linkedin.com/in/someone",
  "Company site: https://example.com/careers",
  "Must know WhatsApp Business API and Telegram bots",
  "B.Tech / M.Tech preferred, start.me/now is fine",
  "Format: chat.example.com"
];

test("job posts with invite links are refused, nothing is charged; ordinary links pass", async () => {
  addUser("u1");
  await fns.ensureMyWallet(asUser("u1"));
  for (const text of BLOCKED) {
    await expectCode(fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Trainer", template: text } })),
      "invalid-argument", "INVITE_LINK");
  }
  await expectCode(fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Join t.me/x" } })),
    "invalid-argument", "INVITE_LINK");
  await expectCode(fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Trainer", skills: ["wa.me/91999"] } })),
    "invalid-argument", "INVITE_LINK");
  assert.equal(world.list("jobs").length, 0);
  assert.equal(world.get("wallets/u1").coins, 30);

  for (const text of ALLOWED) {
    await fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Trainer", template: text } }));
  }
  assert.equal(world.list("jobs").length, ALLOWED.length);
});

test("job chat messages with invite links are refused", async () => {
  addUser("poster");
  await fns.ensureMyWallet(asUser("poster"));
  const { job } = await fns.createJob(asUser("poster", { data: { groupId: "g0", title: "Java trainer" } }));
  addUser("a1");
  world.files["drive/a1/f1"] = { size: "1000", contentType: "application/pdf", metadata: { ownerUid: "a1", fileId: "f1" } };
  world.seed("driveFiles/a1/files/f1", { ownerId: "a1", name: "cv.pdf" });
  await fns.createJobApplication(asUser("a1", { data: { jobId: job.id, fileId: "f1" } }));

  const send = (uid, text) =>
    fns.sendJobMessage(asUser(uid, { data: { jobId: job.id, applicantId: "a1", text } }));
  await expectCode(send("a1", "Join my group chat.whatsapp.com/XYZ"), "invalid-argument", "INVITE_LINK");
  await expectCode(send("poster", "Ping me on t.me/poster"), "invalid-argument", "INVITE_LINK");
  await send("a1", "My portfolio: https://example.com/me");
});
