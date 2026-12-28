// Tests for trainings step 1 (owner decisions, 19 Dec 2026): requests with the trainer's
// details from the account, staff approve/reject, staff post directly, list, join free ones,
// private session link.
// Run with:  npm run test:functions
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { world, loadFolder, asUser, addUser, expectCode } = require("./fakes");

const fns = loadFolder("functions-groups");
const DAY = 24 * 60 * 60 * 1000;
const ymd = ms => new Date(ms + 5.5 * 3600000).toISOString().slice(0, 10);

beforeEach(() => {
  world.reset();
  addUser("t1");
  Object.assign(world.get("users/t1"), { displayName: "Tara Trainer", phone: "9876543210" });
  addUser("s1", { role: "admin" });
  addUser("l1");
});

const course = (over = {}) => ({
  title: "Spring Boot in 3 weekends",
  linkedinUrl: "https://www.linkedin.com/in/tara",
  demoUrl: "https://youtu.be/abc",
  content: "REST APIs, JPA, security and testing with real projects.",
  feeInr: 0,
  startDate: ymd(Date.now() + 3 * DAY),
  endDate: ymd(Date.now() + 17 * DAY),
  startTime: "19:00",
  endTime: "21:00",
  ...over
});
const submit = (over, uid = "t1") => fns.submitTrainingRequest(asUser(uid, { data: course(over) }));

test('course dates match the supported 366-day schedule without silent truncation', async () => {
  const start = Date.now() + 3 * DAY;
  await submit({ startDate: ymd(start), endDate: ymd(start + 365 * DAY) });
  await expectCode(submit({ startDate: ymd(start), endDate: ymd(start + 366 * DAY) }), 'invalid-argument');
  await expectCode(submit({ startDate: '2099-02-31', endDate: '2099-03-04' }), 'invalid-argument');
});
const staff = data => asUser("s1", { role: "admin", data });

test("a request stores the course and the trainer's name, email and mobile from the account", async () => {
  const { request } = await submit({ trainerName: "Fake Name", trainerPhone: "1111111111" });
  assert.equal(request.trainerName, "Tara Trainer");
  assert.equal(request.trainerEmail, "t1@example.com");
  assert.equal(request.trainerPhone, "9876543210");
  assert.equal(request.status, "pending");
  assert.equal(request.demoUrl, "https://youtu.be/abc");
  const mine = await fns.getMyTrainingRequests(asUser("t1"));
  assert.equal(mine.requests.length, 1);
  assert.equal(mine.requests[0].trainerPhone, undefined);       // not echoed to the requester
});

test("request checks: LinkedIn required, dates, timing, fee, links, staff refused, 5 waiting at most", async () => {
  await expectCode(submit({ linkedinUrl: "" }), "invalid-argument");
  await expectCode(submit({ linkedinUrl: "https://example.com/me" }), "invalid-argument");
  await expectCode(submit({ demoUrl: "http://insecure.com" }), "invalid-argument");
  await expectCode(submit({ startDate: ymd(Date.now() - 2 * DAY) }), "invalid-argument");
  await expectCode(submit({ endDate: ymd(Date.now() + DAY) }), "invalid-argument");
  await expectCode(submit({ startTime: "21:00", endTime: "19:00" }), "invalid-argument");
  await expectCode(submit({ feeInr: 99.5 }), "invalid-argument");
  await expectCode(submit({ content: "short" }), "invalid-argument");
  await expectCode(submit({ content: "Join our group chat.whatsapp.com/abc for the course details" }), "invalid-argument", "INVITE_LINK");
  await expectCode(fns.submitTrainingRequest(staff(course())), "permission-denied");
  for (let i = 0; i < 5; i++) await submit({ title: `Course number ${i}` });
  await expectCode(submit(), "resource-exhausted");
  // The demo video is optional.
  addUser("t2");
  await submit({ demoUrl: "" }, "t2");
});

test("staff see the trainer's details; approve publishes and tells the trainer; decisions are final", async () => {
  const { request } = await submit();
  await expectCode(fns.getTrainingRequests(asUser("t1")), "permission-denied");
  const list = await fns.getTrainingRequests(staff({}));
  assert.equal(list.requests[0].trainerPhone, "9876543210");
  assert.equal(list.requests[0].trainerEmail, "t1@example.com");

  const res = await fns.decideTrainingRequest(staff({ requestId: request.id, decision: "approve", sessionLink: "https://meet.example.com/x" }));
  const training = world.get(`trainings/${res.trainingId}`);
  assert.equal(training.trainer.name, "Tara Trainer");
  assert.equal(training.trainerId, "t1");
  assert.equal(training.status, "published");
  assert.ok(training.endAt > training.startAt);
  assert.equal(world.get(`trainings/${res.trainingId}/private/link`).link, "https://meet.example.com/x");
  assert.ok(world.list("notifications/t1/items").some(n => n.data.type === "training_approved"));
  assert.ok(world.list("auditLog").some(e => e.data.action === "approveTrainingRequest"));
  await expectCode(fns.decideTrainingRequest(staff({ requestId: request.id, decision: "reject", reason: "late" })), "failed-precondition");
});

test("reject needs a reason, which the trainer receives", async () => {
  const { request } = await submit();
  await expectCode(fns.decideTrainingRequest(staff({ requestId: request.id, decision: "reject" })), "invalid-argument");
  await fns.decideTrainingRequest(staff({ requestId: request.id, decision: "reject", reason: "Please add more detail on the syllabus" }));
  const note = world.list("notifications/t1/items").find(n => n.data.type === "training_rejected");
  assert.match(note.data.message, /more detail on the syllabus/);
  assert.equal((await fns.getMyTrainingRequests(asUser("t1"))).requests[0].rejectReason, "Please add more detail on the syllabus");
});

test("staff post directly; users join free trainings once; paid ones wait for payments", async () => {
  await expectCode(fns.createTraining(asUser("l1", { data: course({ trainerName: "X" }) })), "permission-denied");
  const { training } = await fns.createTraining(staff(course({ trainerName: "HireTrainers Team", linkedinUrl: "" })));
  const { training: paid } = await fns.createTraining(staff(course({ trainerName: "Team", title: "Paid course", feeInr: 499 })));

  const listed = await fns.getTrainings(asUser("l1"));
  assert.deepEqual(listed.trainings.map(t => t.title).sort(), ["Paid course", "Spring Boot in 3 weekends"]);

  await fns.joinTraining(asUser("l1", { data: { trainingId: training.id } }));
  assert.equal((await fns.joinTraining(asUser("l1", { data: { trainingId: training.id } }))).alreadyJoined, true);
  assert.equal(world.get(`trainings/${training.id}`).enrolledCount, 1);
  await expectCode(fns.joinTraining(asUser("l1", { data: { trainingId: paid.id } })), "failed-precondition", "PAYMENT_SOON");
  await expectCode(fns.joinTraining(staff({ trainingId: training.id })), "permission-denied");

  const learning = await fns.getMyLearning(asUser("l1"));
  assert.deepEqual(learning.items.map(i => i.training.id), [training.id]);
});

test("the trainer cannot join their own training; ended trainings are hidden and closed", async () => {
  const { request } = await submit();
  const { trainingId } = await fns.decideTrainingRequest(staff({ requestId: request.id, decision: "approve" }));
  await expectCode(fns.joinTraining(asUser("t1", { data: { trainingId } })), "failed-precondition");

  world.get(`trainings/${trainingId}`).endAt = Date.now() - 1000;
  assert.equal((await fns.getTrainings(asUser("l1"))).trainings.length, 0);
  await expectCode(fns.joinTraining(asUser("l1", { data: { trainingId } })), "failed-precondition");
});

test("session link: staff set it; only people who joined, the trainer and staff can read it", async () => {
  const { request } = await submit();
  const { trainingId } = await fns.decideTrainingRequest(staff({ requestId: request.id, decision: "approve" }));
  assert.equal((await fns.getTrainingLink(asUser("t1", { data: { trainingId } }))).link, null);
  await expectCode(fns.setTrainingLink(asUser("t1", { data: { trainingId, link: "https://meet.example.com/a" } })), "permission-denied");
  await fns.setTrainingLink(staff({ trainingId, link: "https://meet.example.com/a" }));

  await expectCode(fns.getTrainingLink(asUser("l1", { data: { trainingId } })), "permission-denied");
  await fns.joinTraining(asUser("l1", { data: { trainingId } }));
  assert.equal((await fns.getTrainingLink(asUser("l1", { data: { trainingId } }))).link, "https://meet.example.com/a");
  assert.equal((await fns.getTrainingLink(asUser("t1", { data: { trainingId } }))).link, "https://meet.example.com/a");
  assert.equal((await fns.getTrainingLink(staff({ trainingId }))).link, "https://meet.example.com/a");
});

test("approve uses the details staff checked in the form; the trainer's name stays from the request", async () => {
  const { request } = await submit();
  const edited = course({ title: "Spring Boot weekends", feeInr: 499, trainerName: "Someone Else" });
  const res = await fns.decideTrainingRequest(staff({ requestId: request.id, decision: "approve", course: edited }));
  const training = world.get(`trainings/${res.trainingId}`);
  assert.equal(training.title, "Spring Boot weekends");
  assert.equal(training.priceInr, 499);
  assert.equal(training.trainer.name, "Tara Trainer");
  const audit = world.list("auditLog").find(e => e.data.action === "approveTrainingRequest");
  assert.equal(audit.data.detail.changed, "title, feeInr");
  // Edited details are checked like a new request.
  const second = await submit({ title: "Another course" });
  await expectCode(fns.decideTrainingRequest(staff({ requestId: second.request.id, decision: "approve",
    course: course({ startDate: ymd(Date.now() - 2 * DAY) }) })), "invalid-argument");
  // A request whose start date has passed cannot go live unchanged.
  world.get(`trainingRequests/${second.request.id}`).startDate = ymd(Date.now() - 2 * DAY);
  await expectCode(fns.decideTrainingRequest(staff({ requestId: second.request.id, decision: "approve" })), "invalid-argument");
  assert.equal(world.get(`trainingRequests/${second.request.id}`).status, "pending");
});
