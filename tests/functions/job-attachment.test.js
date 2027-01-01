// Tests for the job post attachment (owner decision: one file, at most 5 MB, PDF, JPG, PNG,
// XLSX, DOC, DOCX, separate from the drive, deleted with the job).
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

beforeEach(async () => {
  world.reset(); world.useTestGroup();
  addUser("u1");
  await fns.ensureMyWallet(asUser("u1"));
});

const upload = (requestId, contentType, size = 1000, uid = "u1") => {
  world.files[`jobFiles/${uid}/${requestId}`] = { size: String(size), contentType, metadata: {} };
};
const post = (data) => fns.createJob(asUser("u1", { data: { groupId: "g0", title: "Trainer", ...data } }));

test("a post with a good attachment stores its name, size and a link", async () => {
  upload("r1", XLSX, 2048);
  const { job } = await post({ requestId: "r1", attachmentName: "Course plan.xlsx" });
  assert.equal(job.attachment.name, "Course plan.xlsx");
  assert.equal(job.attachment.size, 2048);
  assert.equal(job.attachment.path, "jobFiles/u1/r1");
  assert.match(job.attachment.url, /jobFiles%2Fu1%2Fr1\?alt=media&token=/);
  // Without an attachment the field is empty.
  const plain = await post({ requestId: "r2" });
  assert.equal(plain.job.attachment, null);
});

test("wrong type, wrong extension, too big or missing files are refused and nothing is charged", async () => {
  upload("big", "application/pdf", 5 * 1024 * 1024 + 1);
  await expectCode(post({ requestId: "big", attachmentName: "a.pdf" }), "invalid-argument", "BAD_ATTACHMENT");
  assert.equal(world.files["jobFiles/u1/big"], undefined);

  upload("zip", "application/zip");
  await expectCode(post({ requestId: "zip", attachmentName: "a.zip" }), "invalid-argument", "BAD_ATTACHMENT");

  upload("mismatch", "application/pdf");
  await expectCode(post({ requestId: "mismatch", attachmentName: "a.exe" }), "invalid-argument", "BAD_ATTACHMENT");

  await expectCode(post({ requestId: "none", attachmentName: "a.pdf" }), "not-found");
  await expectCode(post({ attachmentName: "a.pdf" }), "invalid-argument");
  upload("link", "application/pdf");
  await expectCode(post({ requestId: "link", attachmentName: "join chat.whatsapp.com/x.pdf" }),
    "invalid-argument", "INVITE_LINK");

  assert.equal(world.list("jobs").length, 0);
  assert.equal(world.get("wallets/u1").coins, 30);
});

test("sending the same post twice keeps one job and its file", async () => {
  upload("r1", "application/pdf");
  const first = await post({ requestId: "r1", attachmentName: "outline.pdf" });
  const again = await post({ requestId: "r1", attachmentName: "outline.pdf" });
  assert.equal(again.job.id, first.job.id);
  assert.equal(again.job.attachment.name, "outline.pdf");
  assert.equal(world.list("jobs").length, 1);
});

test("removing the job deletes its attachment at once", async () => {
  upload("r1", "image/png");
  const { job } = await post({ requestId: "r1", attachmentName: "flyer.png" });
  await fns.removeJob(asUser("u1", { data: { jobId: job.id } }));
  assert.equal(world.files["jobFiles/u1/r1"], undefined);
  assert.equal(world.get(`jobs/${job.id}`), undefined);
});
