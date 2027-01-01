const crypto = require("node:crypto");
const { onCall: plainOnCall, HttpsError } = require("firebase-functions/v2/https");
const { onObjectFinalized } = require("firebase-functions/v2/storage");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, FieldPath } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { getAuth } = require("firebase-admin/auth");
const { prepareInbox, writeInbox, inboxRef } = require('./lib/dms');
const { CHAT_RETENTION_DAYS, createChatCleanup } = require('./lib/chat-cleanup');
const { DAY, JOB_QUIET_MS, millis, cacheBirth, firstPublication, jobActivity, jobDeadline, jobExpired, assertJobLive, documents, all, attempt, setBudget, outOfTime, budgetHit } = require('./lib/retention');
const { syncJobLabels } = require('./lib/message-edits');
const { prepareRelease } = require('./lib/interview-release');
const { purgeDriveFile } = require('./lib/file-cleanup');
const { preserveTrainingRecords } = require('./lib/training-deletion');

const {
  STAFF_ROLES,
  requireSignedIn,
  requireVerified,
  assertNotStaff,
  loadActiveProfile,
  requireStaff,
  writeAudit,
  appCheckedCall
} = require("./lib/guards");

// Every callable function checks App Check (watch or enforce, see lib/guards.js).
const onCall = handler => appCheckedCall(plainOnCall, handler);

initializeApp();
// Up to 30 instances for busy moments (5 queued or refused requests at launch). Idle instances cost
// nothing (no minimum instances). Each instance serves many requests at once (Cloud Run default).
setGlobalOptions({ region: "asia-south1", maxInstances: 30 });

const STARTING_COINS = 30;
const JOB_POST_COST = 1;
// A job can be reposted at most once every 2 hours, for free (owner decision).
const REPOST_GAP_MS = 2 * 60 * 60 * 1000;
// Each posting time of a job is one message in its group. The newest 50 are kept.
const MAX_POSTED_TIMES = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
// Rejected/withdrawn application content expires after five days. Reports are
// independent records and never extend the job's absolute lifetime.
const READ_ONLY_CHAT_DAYS = CHAT_RETENTION_DAYS;
// Ended trainings have no extra retention period; payments and learning history are preserved.
const MESSAGE_MAX_CHARS = 2000;
const MESSAGE_MIN_GAP_MS = 1000; // one message per second per person
const STORAGE_BUCKET =
  process.env.STORAGE_BUCKET || "hiretrainers-acatechnologies.firebasestorage.app";

// Owner decision: every user has their own 10 MB drive (total of all their files).
const DRIVE_QUOTA_BYTES = 10 * 1024 * 1024;

// Bytes stored in one person's drive folder, counted from Storage itself (so nothing can
// drift out of step, including uploads that skipped the website).
async function driveBytesUsed(uid) {
  const [files] = await getStorage().bucket(STORAGE_BUCKET).getFiles({ prefix: `drive/${uid}/` });
  return files.reduce((sum, f) => sum + (Number(f.metadata?.size) || 0), 0);
}

const ALLOWED_RESUME_TYPES = {
  ".pdf": ["application/pdf"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".png": ["image/png"],
  ".doc": ["application/msword"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]
};

// ── Small helpers ────────────────────────────────────────────────────────────

function walletRef(db, uid) {
  return db.collection("wallets").doc(uid);
}

function ledgerRef(db, uid) {
  return walletRef(db, uid).collection("ledger");
}

// Staff (admin, super-admin) post for free and have no wallet (owner decision: "infinite
// coins"). The role is read from the server-written profile and the token.
function isStaffCaller(request, profile) {
  return STAFF_ROLES.includes(request.auth.token.role) || STAFF_ROLES.includes(profile?.role);
}

// Groups a user has joined, kept on their users/{uid} record (owner decision: join a group to
// read and post in it; staff see every group without joining).
const MAX_JOINED_GROUPS = 500;
const joinedGroupsOf = profile => (Array.isArray(profile?.joinedGroups) ? profile.joinedGroups : []);

// WhatsApp-style "New" dot (owner rule, 1 Jan 2027): the user's record keeps, per group, the
// time of the newest post they have seen (groupSeenAt). It is written only when the group
// really has something newer, inside calls that already run, so opening a group with nothing
// new costs no write at all. There are no per-member "new post" notices any more.
const groupSeenOf = (profile, groupId) => Number(profile?.groupSeenAt?.[groupId]) || 0;
const withGroupSeen = (profile, groupId, at) => ({ ...(profile?.groupSeenAt || {}), [groupId]: at });

function assertCanUseGroup(request, profile, groupId) {
  if (isStaffCaller(request, profile)) return;
  if (!joinedGroupsOf(profile).includes(groupId)) {
    throw new HttpsError("permission-denied", "Join this group to see its posts and post in it.", {
      reason: "JOIN_REQUIRED"
    });
  }
}

// Owner decision: group and channel invite links of outside chat apps (WhatsApp, Telegram,
// Discord, Signal and similar) are refused in group posts and job chat. Ordinary links
// (a company site, LinkedIn) stay allowed. Spaces or "[dot]" inside the address don't help.
const INVITE_LINK_PATTERNS = [
  /chat\.whatsapp\.com/, /whatsapp\.com\/(channel|invite)/, /\bwa\.me\//, /\bwa\.link\//,
  /\bt\.me\//, /telegram\.(me|dog|org\/join)/, /tg:\/\/(join|resolve)/,
  /discord\.gg\//, /discord(app)?\.com\/invite/,
  /signal\.group/, /signal\.me\//,
  /join\.skype\.com/, /line\.me\/(r\/)?ti\/g/, /\bm\.me\/j\//,
  /invite\.viber\.com/, /\bvb\.me\//, /chat\.google\.com\/invite/
];

function normalizeForLinks(text) {
  return String(text || "").toLowerCase()
    .replace(/\s*(\[\s*dot\s*\]|\(\s*dot\s*\))\s*/g, ".")
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s*\/\s*/g, "/");
}

function hasInviteLink(...texts) {
  return texts.some(text => {
    const value = normalizeForLinks(text);
    return INVITE_LINK_PATTERNS.some(pattern => pattern.test(value));
  });
}

function assertNoInviteLinks(...texts) {
  if (hasInviteLink(...texts)) {
    throw new HttpsError("invalid-argument",
      "Links to WhatsApp, Telegram or other chat groups are not allowed. Please remove the link.",
      { reason: "INVITE_LINK" });
  }
}

function cleanString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

// spotsTotal 0 means "unlimited" (owner decision). Otherwise the job is full when every
// spot is filled.
function isJobFull(job) {
  const total = Number(job.spotsTotal) || 0;
  return total > 0 && (Number(job.spotsFilled) || 0) >= total;
}

function cleanId(value, label) {
  // Job IDs combine a UID and request ID; report IDs combine several IDs.
  // Never truncate an identifier: that would address a different document.
  const max = label === 'job' ? 257 : label === 'report' ? 1024 : 128;
  const id = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]+$/.test(id) || id.length > max) {
    throw new HttpsError("invalid-argument", `Invalid ${label}.`);
  }
  return id;
}

// Queues an in-app notification. Use inside a transaction, after every read.
// notifications/{uid} holds the unread count the bell shows; its items are the notifications.
// The newest 50 are kept (owner decision); getMyNotifications deletes older ones.
const NOTIFICATIONS_KEPT = 50;
const CHAT_PAGE = 50;
const NOTIFICATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// fields.fromUid (optional): who caused it. Pass recipientProfile to honour the recipient's
// mute list; a muted person's notices are not written.
function notify(transaction, db, userId, fields, recipientProfile = null) {
  if (fields.fromUid && recipientProfile && listOf(recipientProfile, "muted").includes(fields.fromUid)) return;
  const now = Date.now();
  const ref = db.collection("notifications").doc(userId).collection("items").doc();
  transaction.create(ref, {
    id: ref.id,
    userId,
    read: false,
    createdAt: now,
    // Firestore TTL deletes it after 30 days (no reads, no function time).
    expireAt: new Date(now + NOTIFICATION_TTL_MS),
    ...fields
  });
  // listsChangedAt tells this person's open app to reload their Applied/Posted/Learning lists.
  // Chat messages do not set it (they are live in the chat), so busy chats cause no reloads.
  transaction.set(db.collection("notifications").doc(userId),
    { unread: FieldValue.increment(1), latestAt: now, ...(fields.type === "chat_message" ? {} : { listsChangedAt: now }) }, { merge: true });
}

// Chat messages give ONE notification per conversation (owner decision): "3 new messages".
// Reads the existing one, so call it before the transaction writes anything.
async function prepareChatNotification(transaction, db, recipientId, jobId, applicantId) {
  const ref = db.collection("notifications").doc(recipientId)
    .collection("items").doc(`chat_${jobId}_${applicantId}`);
  const snapshot = await transaction.get(ref);
  return { ref, existing: snapshot.exists ? snapshot.data() : null };
}

function writeChatNotification(transaction, db, recipientId, prepared, fields) {
  const now = Date.now();
  const wasUnread = prepared.existing && prepared.existing.read === false;
  const count = wasUnread ? (Number(prepared.existing.count) || 1) + 1 : 1;
  transaction.set(prepared.ref, {
    id: prepared.ref.id,
    userId: recipientId,
    type: "chat_message",
    read: false,
    count,
    createdAt: now,
    expireAt: new Date(now + NOTIFICATION_TTL_MS),
    ...fields(count)
  });
  if (!wasUnread) {
    transaction.set(db.collection("notifications").doc(recipientId),
      { unread: FieldValue.increment(1), latestAt: now }, { merge: true });
  } else {
    transaction.set(db.collection("notifications").doc(recipientId), { latestAt: now }, { merge: true });
  }
}

// Whether the poster and applicant can still write to each other (owner decision):
// open while the application is applied or accepted; read-only once it is rejected or
// withdrawn, the job is removed, or the job is closed while the application is still waiting.
// block: null, "you" (the viewer blocked the other person) or "them" (the other person
// blocked the viewer; shown only as "closed" so they are not told).
function chatState(job, application, block = null) {
  if (application.chatDeletedAt || expiredApplication(application)) return { open: false, reason: "deleted" };
  if (job.removed || jobExpired(job)) return { open: false, reason: "job_removed" };
  if ((job.posterDeletionPending || application.posterDeletionPending) && ["applied", "accepted"].includes(application.status)) return { open: false, reason: "poster_deletion_pending" };
  if (application.chatClosedByStaff) return { open: false, reason: "closed_by_staff" };
  if (block === "you") return { open: false, reason: "you_blocked" };
  // Owner rule (1 Jan 2027): the blocked person is told who blocked them; the chat stays read-only.
  if (block === "them") return { open: false, reason: "blocked_by_them" };
  if (application.status === "rejected") return { open: false, reason: "rejected" };
  if (application.status === "withdrawn") return { open: false, reason: "withdrawn" };
  if (application.status === "applied" && job.closed) return { open: false, reason: "job_closed" };
  if (application.status === "applied" || application.status === "accepted") {
    return { open: true, reason: null };
  }
  return { open: false, reason: "closed" };
}

// Block and mute (owner decision), kept on users/{uid}: "blocked" closes every chat between
// the two people (applying is still allowed); "muted" stops bell notices caused by that person.
const MAX_BLOCK_LIST = 500;
const listOf = (profile, field) => (Array.isArray(profile?.[field]) ? profile[field] : []);

// Who blocked whom between the viewer and the other person, from both profiles.
function blockBetween(viewerProfile, viewerId, otherProfile, otherId) {
  if (listOf(viewerProfile, "blocked").includes(otherId)) return "you";
  if (listOf(otherProfile, "blocked").includes(viewerId)) return "them";
  return null;
}

async function readProfile(reader, db, uid) {
  const snapshot = await reader.get(db.collection("users").doc(uid));
  return snapshot.exists ? snapshot.data() : {};
}

// Only rejection/withdrawal starts an expiry clock. Merely closing a chat does not.
function readOnlyChatFields(application, now, terminalTransition = false) {
  const terminal = ['rejected', 'withdrawn'].includes(application.status);
  if (terminalTransition || terminal) {
    const decided = application.status === 'withdrawn' ? application.withdrawnAt : application.decidedAt;
    const started = terminalTransition ? now : Number(decided) || Number(application.chatReadOnlyAt) || now;
    return { chatReadOnlyAt: started, chatDeleteAfter: started + READ_ONLY_CHAT_DAYS * DAY_MS };
  }
  return { chatReadOnlyAt: Number(application.chatReadOnlyAt) || now, chatDeleteAfter: null };
}

function expiredApplication(data) {
  if (data.expiredApplication === true) return true;
  if (!['rejected', 'withdrawn'].includes(data.status)) return false;
  const decided = data.status === 'withdrawn' ? data.withdrawnAt : data.decidedAt;
  const started = millis(decided) || millis(data.chatReadOnlyAt) || 0;
  return started ? started + READ_ONLY_CHAT_DAYS * DAY_MS <= Date.now() : Boolean(data.chatDeletedAt);
}

// The parts of an application the app shows. Never includes phone or email.
function publicApplication(id, data) {
  return {
    id,
    jobId: data.jobId,
    jobTitle: data.jobTitle || "",
    applicantId: data.applicantId,
    applicantName: data.applicantName || "Applicant",
    posterId: data.posterId,
    fileId: data.fileId,
    resumeName: data.resumeName || "",
    status: data.status,
    appliedAt: Number(data.appliedAt) || 0,
    decidedAt: Number(data.decidedAt) || null,
    withdrawnAt: Number(data.withdrawnAt) || null,
    lastActivity: Number(data.lastActivity) || 0,
    chatReadOnlyAt: Number(data.chatReadOnlyAt) || null,
    chatDeleteAfter: Number(data.chatDeleteAfter) || null,
    posterDeletionPending: data.posterDeletionPending === true,
    posterDeletionAfter: Number(data.posterDeletionAfter) || null
  };
}

// Creates a wallet with the welcome bonus (plus an optional extra amount) and its ledger
// entries. Call it only inside a transaction, after every read, and only when the wallet is
// missing. Shared by ensureMyWallet and grantCoins so the bonus is defined once.
function createWalletWithWelcome(transaction, db, uid, extraCoins = 0) {
  transaction.create(walletRef(db, uid), {
    uid,
    coins: STARTING_COINS + extraCoins,
    initialized: true,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  transaction.create(ledgerRef(db, uid).doc(), {
    type: "welcome",
    amount: STARTING_COINS,
    note: "Welcome bonus",
    createdAt: FieldValue.serverTimestamp()
  });
}

// A permanent download link for a stored file: reuses the file's download token, or creates
// one the first time.
async function downloadUrlFor(file, storagePath, objectMetadata) {
  let token = String(objectMetadata.metadata?.firebaseStorageDownloadTokens || "")
    .split(",")[0].trim();
  if (!token) {
    token = crypto.randomUUID();
    await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } });
  }
  return `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/` +
    `${encodeURIComponent(storagePath)}?alt=media&token=${token}`;
}

// Job post attachment (owner decision): one file per post, at most 5 MB, separate from the
// 10 MB resume drive. The website uploads it to jobFiles/{uid}/{requestId} before calling
// createJob. It is deleted when the job is removed.
const JOB_FILE_MAX_BYTES = 5 * 1024 * 1024;
const JOB_FILE_TYPES = {
  "application/pdf": [".pdf"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "application/msword": [".doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"]
};

// Checks an uploaded job attachment; a wrong file is deleted. Returns what the job stores.
async function checkJobAttachment(uid, requestId, rawName) {
  const name = cleanString(rawName, 120).replace(/[\\/]/g, "_");
  const path = `jobFiles/${uid}/${requestId}`;
  const file = getStorage().bucket(STORAGE_BUCKET).file(path);
  let objectMetadata;
  try {
    [objectMetadata] = await file.getMetadata();
  } catch (error) {
    throw new HttpsError("not-found", "The attachment was not uploaded. Please attach it again.");
  }
  const extension = (name.toLowerCase().match(/\.[a-z0-9]+$/) || [""])[0];
  const allowedExtensions = JOB_FILE_TYPES[objectMetadata.contentType];
  const size = Number(objectMetadata.size) || 0;
  if (!allowedExtensions || !allowedExtensions.includes(extension) || size <= 0 || size > JOB_FILE_MAX_BYTES) {
    await file.delete().catch(() => {});
    throw new HttpsError("invalid-argument",
      "Attach one PDF, JPG, PNG, XLSX, DOC or DOCX file of at most 5 MB.", { reason: "BAD_ATTACHMENT" });
  }
  return {
    name,
    size,
    contentType: objectMetadata.contentType,
    path,
    url: await downloadUrlFor(file, path, objectMetadata)
  };
}

// ── Groups ───────────────────────────────────────────────────────────────────

// Group info (owner decision): optional description and icon, set by staff only.
const GROUP_DESCRIPTION_MAX = 500;
const GROUP_ICON_MAX_BYTES = 1024 * 1024;
const GROUP_ICON_TYPES = ["image/jpeg", "image/png"];

// Staff create a group. Names are unique ignoring case and extra spaces.
exports.createGroup = onCall(async (request) => {
  const actor = await requireStaff(request);

  const name = cleanString(request.data?.name, 200).replace(/\s+/g, " ");
  const type = request.data?.type;
  const description = cleanString(request.data?.description, GROUP_DESCRIPTION_MAX + 1);
  if (description.length > GROUP_DESCRIPTION_MAX) {
    throw new HttpsError("invalid-argument", `The description can be at most ${GROUP_DESCRIPTION_MAX} characters.`);
  }
  assertNoInviteLinks(name, description);

  if (name.length < 2 || name.length > 80) {
    throw new HttpsError("invalid-argument", "Group name must contain 2 to 80 characters.");
  }
  if (type !== "technical" && type !== "non-technical") {
    throw new HttpsError("invalid-argument", "Group type must be technical or non-technical.");
  }

  const db = getFirestore();
  const nameKey = crypto
    .createHash("sha256")
    .update(name.toLowerCase())
    .digest("hex")
    .slice(0, 40);
  const nameRef = db.collection("groupNames").doc(nameKey);
  const groupRef = db.collection("groups").doc();
  const now = Date.now();
  const group = { name, type, description, iconUrl: "", createdBy: actor.uid, createdAt: now, updatedAt: now };

  await db.runTransaction(async (transaction) => {
    const taken = await transaction.get(nameRef);
    if (taken.exists) {
      throw new HttpsError("already-exists", "A group with this name already exists.");
    }
    transaction.create(groupRef, group);
    transaction.create(nameRef, { groupId: groupRef.id, createdAt: now });
    await writeAudit(transaction, {
      actor,
      action: "createGroup",
      targetType: "group",
      targetId: groupRef.id,
      detail: { name, type }
    });
  });

  return { success: true, group: { id: groupRef.id, ...group } };
});

// Staff change a group's description and/or icon. To set an icon, upload it first to
// groupIcons/{groupId}/{fileName} (JPG or PNG, at most 1 MB), then pass iconFileName.
// removeIcon: true takes the icon away.
exports.updateGroupInfo = onCall(async (request) => {
  const actor = await requireStaff(request);
  const data = request.data || {};
  const groupId = cleanId(data.groupId, "group");
  const db = getFirestore();
  const groupRef = db.collection("groups").doc(groupId);

  const preview = await groupRef.get();
  if (!preview.exists) {
    throw new HttpsError("not-found", "This group could not be found.");
  }
  const before = preview.data();
  const changes = {};

  if (data.description !== undefined) {
    const description = cleanString(data.description, GROUP_DESCRIPTION_MAX + 1);
    if (description.length > GROUP_DESCRIPTION_MAX) {
      throw new HttpsError("invalid-argument", `The description can be at most ${GROUP_DESCRIPTION_MAX} characters.`);
    }
    assertNoInviteLinks(description);
    changes.description = description;
  }

  const bucket = getStorage().bucket(STORAGE_BUCKET);
  if (data.iconFileName !== undefined) {
    const fileName = cleanId(data.iconFileName, "icon file");
    const iconPath = `groupIcons/${groupId}/${fileName}`;
    const file = bucket.file(iconPath);
    let objectMetadata;
    try {
      [objectMetadata] = await file.getMetadata();
    } catch (error) {
      throw new HttpsError("not-found", "The icon was not uploaded. Please try again.");
    }
    if (!GROUP_ICON_TYPES.includes(objectMetadata.contentType) ||
        Number(objectMetadata.size) > GROUP_ICON_MAX_BYTES) {
      await file.delete().catch(() => {});
      throw new HttpsError("invalid-argument", "The icon must be a JPG or PNG of at most 1 MB.");
    }
    changes.iconUrl = await downloadUrlFor(file, iconPath, objectMetadata);
    changes.iconPath = iconPath;
  } else if (data.removeIcon === true) {
    changes.iconUrl = "";
    changes.iconPath = "";
  }

  if (!Object.keys(changes).length) {
    throw new HttpsError("invalid-argument", "Nothing to change.");
  }
  changes.updatedAt = Date.now();

  await db.runTransaction(async (transaction) => {
    transaction.update(groupRef, changes);
    await writeAudit(transaction, {
      actor,
      action: "updateGroupInfo",
      targetType: "group",
      targetId: groupId,
      detail: {
        description: changes.description !== undefined,
        icon: changes.iconUrl !== undefined ? (changes.iconUrl ? "set" : "removed") : "unchanged"
      }
    });
  });

  // The old icon file is no longer used.
  if (changes.iconPath !== undefined && before.iconPath && before.iconPath !== changes.iconPath) {
    await bucket.file(before.iconPath).delete().catch(() => {});
  }

  return {
    success: true,
    group: {
      id: groupId,
      description: changes.description ?? before.description ?? "",
      iconUrl: changes.iconUrl ?? before.iconUrl ?? ""
    }
  };
});

// A user joins a group (free, instant). Staff don't need to: they see every group.
exports.joinGroup = onCall(async (request) => {
  const uid = requireVerified(request);
  const groupId = cleanId(request.data?.groupId, "group");
  const db = getFirestore();
  const groupRef = db.collection("groups").doc(groupId);
  const userRef = db.collection("users").doc(uid);

  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    if (isStaffCaller(request, profile)) {
      throw new HttpsError("failed-precondition", "Staff see every group without joining.");
    }
    const groupSnapshot = await transaction.get(groupRef);
    if (!groupSnapshot.exists) {
      throw new HttpsError("not-found", "This group could not be found.");
    }
    const joined = joinedGroupsOf(profile);
    if (joined.includes(groupId)) {
      return { success: true, joined: true, memberCount: Number(groupSnapshot.data().memberCount) || 0 };
    }
    if (joined.length >= MAX_JOINED_GROUPS) {
      throw new HttpsError("resource-exhausted", `You can join at most ${MAX_JOINED_GROUPS} groups.`);
    }
    const now = Date.now();
    const memberCount = (Number(groupSnapshot.data().memberCount) || 0) + 1;
    transaction.update(userRef, { joinedGroups: [...joined, groupId], updatedAt: now });
    transaction.update(groupRef, { memberCount, updatedAt: now });
    return { success: true, joined: true, memberCount };
  });
});

// A user leaves a group. Their jobs and applications in it stay; they just stop seeing the
// group until they join again.
exports.leaveGroup = onCall(async (request) => {
  const uid = requireVerified(request);
  const groupId = cleanId(request.data?.groupId, "group");
  const db = getFirestore();
  const groupRef = db.collection("groups").doc(groupId);
  const userRef = db.collection("users").doc(uid);

  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    const joined = joinedGroupsOf(profile);
    if (!joined.includes(groupId)) return { success: true, joined: false };
    const groupSnapshot = await transaction.get(groupRef);
    const now = Date.now();
    const groupMuteUntil = { ...(profile.groupMuteUntil || {}) };
    delete groupMuteUntil[groupId];
    const groupSeenAt = { ...(profile.groupSeenAt || {}) };
    delete groupSeenAt[groupId];
    transaction.update(userRef, { joinedGroups: joined.filter(id => id !== groupId),
      pinnedGroups: listOf(profile, 'pinnedGroups').filter(id => id !== groupId),
      mutedGroups: listOf(profile, 'mutedGroups').filter(id => id !== groupId), groupMuteUntil, groupSeenAt, updatedAt: now });
    if (groupSnapshot.exists) {
      const memberCount = Math.max(0, (Number(groupSnapshot.data().memberCount) || 0) - 1);
      transaction.update(groupRef, { memberCount, updatedAt: now });
    }
    return { success: true, joined: false };
  });
});

// ── Wallet ───────────────────────────────────────────────────────────────────

// Creates the wallet once. Existing balances are never reset.
exports.ensureMyWallet = onCall(async (request) => {
  const uid = requireVerified(request);
  const db = getFirestore();
  const ref = walletRef(db, uid);

  const coins = await db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    if (isStaffCaller(request, profile)) return null; // staff: no wallet, unlimited posting
    const snapshot = await transaction.get(ref);

    if (snapshot.exists) {
      return Number(snapshot.data().coins || 0);
    }
    createWalletWithWelcome(transaction, db, uid);
    return STARTING_COINS;
  });

  // A verified email is the moment a referral pays out (owner decision, 20 Dec 2026).
  if (coins !== null) {
    const paid = await payReferralIfDue(db, uid);
    if (paid) {
      const fresh = await ref.get();
      return { success: true, coins: Number(fresh.data()?.coins || 0), referralBonus: paid };
    }
  }

  return coins === null
    ? { success: true, coins: null, unlimited: true }
    : { success: true, coins };
});

// Returns the signed-in user's balance and recent ledger.
exports.getMyWallet = onCall(async (request) => {
  const uid = requireVerified(request);
  const db = getFirestore();

  const profile = await loadActiveProfile(uid);
  if (isStaffCaller(request, profile)) {
    return { success: true, coins: null, unlimited: true, ledger: [] };
  }

  const snapshot = await walletRef(db, uid).get();
  if (!snapshot.exists) {
    throw new HttpsError(
      "failed-precondition",
      "Wallet is not initialized. Please refresh and try again."
    );
  }

  const ledgerSnapshot = await ledgerRef(db, uid)
    .orderBy("createdAt", "desc")
    .limit(50)
    .get();

  return {
    success: true,
    coins: snapshot.data().coins ?? 0,
    ledger: ledgerSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
      at: doc.data().createdAt?.toMillis?.() ?? Date.now()
    }))
  };
});

// Only a super-admin can grant coins to another account. A request ID makes a retry or a
// double click safe: the same ID can never pay twice.
exports.grantCoins = onCall(async (request) => {
  const actor = await requireStaff(request, ["super-admin"]);

  // The Grant coins screen finds the person by email (owner decision, 20 Dec 2026).
  let targetUid = cleanString(request.data?.targetUid, 128);
  const targetEmail = cleanString(request.data?.targetEmail, 200).toLowerCase();
  if (!targetUid && targetEmail) {
    try {
      targetUid = (await getAuth().getUserByEmail(targetEmail)).uid;
    } catch (error) {
      throw new HttpsError("not-found", "No account uses this email.");
    }
  }
  const amount = Number(request.data?.amount);
  const reason = cleanString(request.data?.reason, 200);
  const requestId = cleanString(request.data?.requestId, 64);

  if (!targetUid || targetUid === actor.uid) {
    throw new HttpsError("invalid-argument", "Choose a valid target account.");
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
    throw new HttpsError("invalid-argument", "Amount must be between 1 and 10000.");
  }
  if (!reason) {
    throw new HttpsError("invalid-argument", "A reason is required.");
  }
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "A unique request ID is required.");
  }

  const db = getFirestore();
  const grantRef = db.collection("coinGrants").doc(requestId);
  const targetProfileRef = db.collection("users").doc(targetUid);
  const targetWallet = walletRef(db, targetUid);
  const entry = ledgerRef(db, targetUid).doc();

  const result = await db.runTransaction(async (transaction) => {
    const [grantSnap, profileSnap, walletSnap] = await Promise.all([
      transaction.get(grantRef),
      transaction.get(targetProfileRef),
      transaction.get(targetWallet)
    ]);

    // Same request ID again: return the first result, never pay twice.
    if (grantSnap.exists) {
      const previous = grantSnap.data();
      if (previous.targetUid !== targetUid || previous.amount !== amount) {
        throw new HttpsError(
          "already-exists",
          "This request ID was already used for a different grant."
        );
      }
      return { coins: previous.balanceAfter, duplicate: true };
    }

    if (!profileSnap.exists) {
      throw new HttpsError("not-found", "Target account was not found.");
    }
    if ((profileSnap.data().status || "active") !== "active") {
      throw new HttpsError("failed-precondition", "Target account is disabled.");
    }
    if (STAFF_ROLES.includes(profileSnap.data().role)) {
      throw new HttpsError("failed-precondition", "Staff accounts do not use coins.");
    }

    let balanceAfter;
    if (walletSnap.exists) {
      balanceAfter = Number(walletSnap.data().coins || 0) + amount;
      transaction.update(targetWallet, {
        coins: balanceAfter,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      createWalletWithWelcome(transaction, db, targetUid, amount);
      balanceAfter = STARTING_COINS + amount;
    }

    transaction.create(entry, {
      type: "grant",
      amount,
      note: reason,
      grantedBy: actor.uid,
      requestId,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(grantRef, {
      requestId,
      targetUid,
      amount,
      reason,
      grantedBy: actor.uid,
      balanceAfter,
      createdAt: FieldValue.serverTimestamp()
    });
    notify(transaction, db, targetUid, {
      type: "coins_granted",
      title: "Coins received",
      message: `You received ${amount} coin${amount === 1 ? "" : "s"}. Reason: ${reason}`
    });
    await writeAudit(transaction, {
      actor,
      action: "grantCoins",
      targetType: "user",
      targetId: targetUid,
      detail: { amount, reason, requestId }
    });

    return { coins: balanceAfter, duplicate: false };
  });

  return { success: true, coins: result.coins, duplicate: result.duplicate };
});

// ── Jobs ─────────────────────────────────────────────────────────────────────

// "Post on behalf of" (owner decision, 20 Dec 2026): a user posts for someone else (who may not
// be a user). The post has no Apply option; it shows "Contact {name} on {phone} for the training
// and details." to everyone who sees it. Name optional (2 to 60 characters); phone an Indian
// mobile number (10 digits starting 6 to 9; +91 or a leading 0 is accepted and removed).
// Returns null when the post is not on someone's behalf.
function cleanOnBehalf(value) {
  if (value === undefined || value === null || value === false) return null;
  if (typeof value !== "object") throw new HttpsError("invalid-argument", "Invalid 'on behalf of' details.");
  const name = cleanString(value.name, 61).replace(/\s+/g, " ");
  if (name && (name.length < 2 || name.length > 60)) {
    throw new HttpsError("invalid-argument", "The name must have 2 to 60 characters (or leave it empty).");
  }
  let digits = String(value.phone || "").replace(/[\s()-]/g, "");
  if (digits.startsWith("+91")) digits = digits.slice(3);
  else if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) {
    throw new HttpsError("invalid-argument", "Enter a 10-digit Indian mobile number (for example 98765 43210).",
      { reason: "BAD_PHONE" });
  }
  assertNoInviteLinks(name);
  return { name, phone: `+91${digits}` };
}

// Creates a job and takes its posting fee in one transaction.
exports.createJob = onCall(async (request) => {
  const uid = requireVerified(request);
  const data = request.data || {};

  const title = cleanString(data.title, 1000);
  const groupId = data.groupId ? cleanId(data.groupId, 'group') : '';

  if (!title || title.length > 120) {
    throw new HttpsError("invalid-argument", "Job title must contain 1 to 120 characters.");
  }
  // Every job belongs to a group (owner rule, 1 Jan 2027): jobs are found only through groups.
  // The chat composer and the form both send the group.
  if (!groupId) throw new HttpsError("invalid-argument", "Choose a group to post in.", { reason: "GROUP_REQUIRED" });
  assertNoInviteLinks(title, data.template, data.location, data.pay, data.endDate, data.attachmentName,
    ...(Array.isArray(data.skills) ? data.skills : []));

  if (data.skills !== undefined && !Array.isArray(data.skills)) {
    throw new HttpsError("invalid-argument", "Skills must be a list.");
  }

  const skills = (data.skills || [])
    .filter(skill => typeof skill === "string")
    .map(skill => skill.trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 30);

  const rawSpots = data.spotsTotal ?? 0;
  const spotsTotal =
    typeof rawSpots === "number"
      ? rawSpots
      : /^\d{1,5}$/.test(String(rawSpots).trim())
        ? Number.parseInt(String(rawSpots).trim(), 10)
        : NaN;

  if (!Number.isInteger(spotsTotal) || spotsTotal < 0 || spotsTotal > 10000) {
    throw new HttpsError("invalid-argument", "Invalid number of available spots.");
  }

  // The website sends a new requestId for each post it composes. A second send of the same
  // post (double tap, slow network retry) returns the first job instead of making a duplicate.
  const requestId = data.requestId === undefined ? "" : cleanId(data.requestId, "request");
  const onBehalf = cleanOnBehalf(data.onBehalf);
  if (data.attachmentName && !requestId) {
    throw new HttpsError("invalid-argument", "An attachment needs a request ID.");
  }

  const db = getFirestore();
  const wallet = walletRef(db, uid);
  const jobRef = requestId
    ? db.collection("jobs").doc(`${uid}_${requestId}`)
    : db.collection("jobs").doc();
  const ledgerEntry = ledgerRef(db, uid).doc();
  const groupRef = groupId ? db.collection("groups").doc(groupId) : null;

  // The attachment is checked before the transaction (Storage is not part of it). A repeat
  // send of a post that already exists skips the check: that job already has its file.
  let attachment = null;
  if (data.attachmentName && !(await jobRef.get()).exists) {
    attachment = await checkJobAttachment(uid, requestId, data.attachmentName);
  }

  const result = await db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    const staff = isStaffCaller(request, profile);

    if (requestId) {
      const earlier = await transaction.get(jobRef);
      // Same requestId but another group: never return the post from the other group.
      if (earlier.exists && (earlier.data().groupId || "") !== (groupId || "")) {
        throw new HttpsError("failed-precondition",
          "This post was already published in another group. Please post it again.", { reason: "OTHER_GROUP" });
      }
      if (earlier.exists) {
        const walletNow = staff ? null : await transaction.get(wallet);
        return {
          job: { id: jobRef.id, ...earlier.data() },
          coins: staff ? null : Number(walletNow.data()?.coins || 0),
          duplicate: true
        };
      }
    }

    const walletSnapshot = staff ? null : await transaction.get(wallet);
    const groupSnapshot = groupRef ? await transaction.get(groupRef) : null;

    if (!staff && !walletSnapshot.exists) {
      throw new HttpsError("failed-precondition", "Wallet is not initialized. Please refresh.");
    }
    if (groupRef && !groupSnapshot.exists) {
      throw new HttpsError("not-found", "The selected group could not be found.");
    }
    if (groupRef) assertCanUseGroup(request, profile, groupId);

    const balance = staff ? null : Number(walletSnapshot.data().coins || 0);
    if (!staff && balance < JOB_POST_COST) {
      throw new HttpsError("failed-precondition", "You need at least 1 coin to post a job.");
    }

    const now = Date.now();
    const nextBalance = staff ? null : balance - JOB_POST_COST;

    const newJob = {
      id: jobRef.id,
      jobId: jobRef.id,
      posterId: uid,
      // Owner decision (20 Dec 2026): posts show the poster's real name. Kept up to date by
      // syncMyAccount when the person changes their name.
      posterName: cleanString(profile.displayName, 100) || "HireTrainers user",
      groupId: groupId || null,
      title,
      location: cleanString(data.location, 150),
      skills,
      spotsTotal: onBehalf ? 0 : spotsTotal,   // no applications on an "on behalf of" post
      spotsFilled: 0,
      applicantCount: 0,
      postType: data.postType === "template" ? "template" : "form",
      template: cleanString(data.template, 5000),
      pay: cleanString(data.pay, 150),
      endDate: cleanString(data.endDate, 50),
      attachment,
      // Posted for someone else: no Apply option, their contact is shown instead.
      onBehalf,
      createdAt: now,
      firstPostedAt: now,
      // Removed after 60 days without activity (see jobActivity in lib/retention.js).
      expiresAt: now + JOB_QUIET_MS,
      // Every time this job was posted (first post, then each repost): one group message each.
      postedTimes: [now],
      // Any change to a job sets updatedAt; the cached feeds use it to pick up changes.
      updatedAt: now,
      // One format everywhere: milliseconds as a number (the 60-day clean-up depends on it).
      lastActivity: now,
      closed: false,
      removed: false
    };

    if (!staff) {
      transaction.update(wallet, { coins: nextBalance, updatedAt: FieldValue.serverTimestamp() });
    }
    transaction.create(jobRef, newJob);
    // Your own post never marks your group as "New" for you.
    transaction.update(db.collection("users").doc(uid), { groupSeenAt: withGroupSeen(profile, groupId, now) });
    // The groups list shows each group's latest post and post count without loading jobs.
    if (groupRef) {
      transaction.update(groupRef, {
        lastPostAt: now,
        lastPostTitle: title,
        postCount: FieldValue.increment(1),
        updatedAt: now
      });
    }
    if (!staff) {
      transaction.create(ledgerEntry, {
        type: "spend",
        amount: -JOB_POST_COST,
        note: `Post: ${title}`,
        jobId: jobRef.id,
        createdAt: FieldValue.serverTimestamp()
      });
    }

    return { job: newJob, coins: nextBalance };
  });

  return { success: true, job: result.job, coins: result.coins, duplicate: Boolean(result.duplicate) };
});

// ── Cached feeds and paged lists ─────────────────────────────────────────────
// Lists are served from small "feed" documents (feeds/{id}) instead of reading every job on
// every visit. A refresh reads only the items changed since the last one (by updatedAt).
// Owner decision on freshness for other people's changes:
//   job posts (Jobs page, group posts): within 2 minutes = 1 min here + 1 min in the website
//   groups list:                        within 5 minutes = 2 min here + 3 min in the website

const JOB_FEED_TTL_MS = 60 * 1000;
const GROUPS_FEED_TTL_MS = 2 * 60 * 1000;
const FEED_MAX_BYTES = 900 * 1024;   // stay safely under Firestore's 1 MiB document limit
const FEED_OVERLAP_MS = 60 * 1000; // re-read a little before the last refresh, in case of late commits
const JOBS_FEED_SIZE = 40;
const GROUP_FEED_SIZE = 50;
const GROUPS_FEED_SIZE = 500;
const PAGE_SIZE = 10;
const GROUP_FIRST_LOAD_MIN = 25;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Midnight today in India, as milliseconds.
function startOfTodayIndia(now = Date.now()) {
  return Math.floor((now + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
}

// Returns { items, mayHaveMore } for one feed, refreshing it if it is older than "ttl".
//   fullQuery():         the newest items, already ordered (limit is added here)
//   changedQuery(since): items whose updatedAt is after "since"
//   keep(item):          whether an item belongs in the feed
//   sortKey(item):       newest first by this number
async function readFeed(db, feedId, { fullQuery, changedQuery, keep, sortKey, size, ttl }) {
  const ref = db.collection("feeds").doc(feedId);
  const snapshot = await ref.get();
  const now = Date.now();
  const cached = snapshot.exists ? snapshot.data() : null;
  const feed = cached && now < cacheBirth(cached, snapshot) + DAY ? cached : null;

  if (feed && now - Number(feed.builtAt) < ttl) {
    return { items: (feed.items || []).filter(keep), mayHaveMore: Boolean(feed.mayHaveMore) };
  }

  const toItem = doc => ({ id: doc.id, ...doc.data() });
  const finish = list => list.filter(keep).sort((x, y) => sortKey(y) - sortKey(x) || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));

  let items = null;
  let mayHaveMore = false;

  if (feed) {
    const changed = await changedQuery(Number(feed.builtAt) - FEED_OVERLAP_MS).limit(200).get();
    if (changed.docs.length < 200) {
      const byId = new Map((feed.items || []).map(item => [item.id, item]));
      for (const doc of changed.docs) byId.set(doc.id, toItem(doc));
      const merged = finish([...byId.values()]);
      mayHaveMore = Boolean(feed.mayHaveMore) || merged.length > size;
      items = merged.slice(0, size);
      // Items dropped out (removed or closed) and older ones may exist: rebuild fully.
      if (items.length < size && feed.mayHaveMore) items = null;
    }
  }

  if (items === null) {
    const full = await fullQuery().limit(size + 1).get();
    const list = finish(full.docs.map(toItem));
    mayHaveMore = full.docs.length > size;
    items = list.slice(0, size);
  }

  const born = feed ? cacheBirth(feed, snapshot) : now;
  // Written only when something changed (cost plan): a quiet group's cache is not rewritten every
  // minute. The next reader simply re-checks for changes (1 small read) instead.
  const unchanged = feed && JSON.stringify(feed.items || []) === JSON.stringify(items) && Boolean(feed.mayHaveMore) === mayHaveMore;
  if (unchanged) return { items, mayHaveMore };
  // Firestore documents hold at most 1 MiB. A cache that would be too big (for example many
  // trainings with long daily schedules) is not saved; the list is then served without caching.
  if (JSON.stringify(items).length > FEED_MAX_BYTES) {
    console.warn(JSON.stringify({ severity: 'WARNING', event: 'feed_too_large', feed: feedId, items: items.length }));
    return { items, mayHaveMore };
  }
  // Firestore TTL deletes a cache a day after it was first built.
  await ref.set({ items, mayHaveMore, builtAt: now, cacheCreatedAt: born, expireAt: new Date(born + DAY) });
  return { items, mayHaveMore };
}

function openJobsFeed(db) {
  const jobs = db.collection("jobs");
  return readFeed(db, "jobs", {
    fullQuery: () => jobs.where("removed", "==", false).where("closed", "==", false)
      .orderBy("createdAt", "desc"),
    changedQuery: since => jobs.where("updatedAt", ">", since),
    keep: job => !job.removed && !job.closed && !jobExpired(job),
    sortKey: job => Number(job.createdAt) || 0,
    size: JOBS_FEED_SIZE,
    ttl: JOB_FEED_TTL_MS
  });
}

function groupJobsFeed(db, groupId) {
  const jobs = db.collection("jobs");
  return readFeed(db, `group_${groupId}`, {
    fullQuery: () => jobs.where("groupId", "==", groupId).where("removed", "==", false)
      .orderBy("createdAt", "desc"),
    changedQuery: since => jobs.where("groupId", "==", groupId).where("updatedAt", ">", since),
    keep: job => !job.removed && !jobExpired(job) && job.groupId === groupId,
    sortKey: job => Number(job.createdAt) || 0,
    size: GROUP_FEED_SIZE,
    ttl: JOB_FEED_TTL_MS
  });
}

// Next page after "cursor" (a createdAt value): from the feed when it holds a full page,
// otherwise straight from the jobs collection.
async function pageAfter(feed, cursor, liveQuery) {
  const at = typeof cursor === 'object' ? cursor.at : cursor;
  const fromFeed = feed.items.filter(job => Number(job.createdAt) < at ||
    (Number(job.createdAt) === at && typeof cursor === 'object' && job.id < cursor.id));
  if (fromFeed.length >= PAGE_SIZE || !feed.mayHaveMore) {
    const page = fromFeed.slice(0, PAGE_SIZE);
    const hasMore = fromFeed.length > PAGE_SIZE || feed.mayHaveMore;
    return { jobs: page, hasMore };
  }
  let query = liveQuery().orderBy(FieldPath.documentId(), 'desc');
  query = typeof cursor === 'object' ? query.startAfter(cursor.at, cursor.id) : query.startAfter(cursor);
  const snapshot = await query.limit(PAGE_SIZE + 1).get();
  const jobs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return { jobs: jobs.slice(0, PAGE_SIZE), hasMore: jobs.length > PAGE_SIZE };
}

const nextCursorOf = (jobs, hasMore) => {
  const last = jobs[jobs.length - 1];
  return hasMore && last ? { at: Number(last.createdAt), id: last.id } : null;
};

function jobCursor(value) {
  if (value == null) return null;
  if (typeof value === 'object' && Number.isFinite(value.at) && value.at > 0 &&
      typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,300}$/.test(value.id)) return { at: value.at, id: value.id };
  if (Number.isFinite(Number(value)) && Number(value) > 0) return Number(value);
  throw new HttpsError('invalid-argument', 'Invalid page cursor. Refresh the jobs list.');
}

// Jobs page: open jobs, newest first, 10 at a time.
// No cursor: the first page. Then pass nextCursor to get the next 10.
// Every open job in every group. Staff only: users read posts only inside groups they joined.
exports.getPublicJobs = onCall(async (request) => {
  await requireStaff(request);
  const cursor = jobCursor(request.data?.cursor);

  const db = getFirestore();
  const feed = await openJobsFeed(db);

  let jobs;
  let hasMore;
  if (cursor) {
    ({ jobs, hasMore } = await pageAfter(feed, cursor, () =>
      db.collection("jobs").where("removed", "==", false).where("closed", "==", false)
        .orderBy("createdAt", "desc")));
  } else {
    jobs = feed.items.slice(0, PAGE_SIZE);
    hasMore = feed.items.length > PAGE_SIZE || feed.mayHaveMore;
  }

  return { success: true, jobs: jobs.filter(job => !jobExpired(job)), nextCursor: nextCursorOf(jobs, hasMore) };
});

// A group's posts, newest first (the website shows them WhatsApp-style, newest at the bottom).
// First load (no "before"): today's posts (India time), but at least 25 when today has fewer.
// Older posts: pass the answer's nextCursor as "before" to get 20 more.
exports.getGroupJobs = onCall(async (request) => {
  const uid = requireVerified(request);
  const profile = await loadActiveProfile(uid);
  const groupId = cleanId(request.data?.groupId, "group");
  assertCanUseGroup(request, profile, groupId);
  const before = jobCursor(request.data?.before);

  const db = getFirestore();
  const feed = await groupJobsFeed(db, groupId);

  let jobs;
  let hasMore;
  if (before) {
    ({ jobs, hasMore } = await pageAfter(feed, before, () =>
      db.collection("jobs").where("groupId", "==", groupId).where("removed", "==", false)
        .orderBy("createdAt", "desc")));
  } else {
    const today = startOfTodayIndia();
    const todays = feed.items.filter(job => Number(job.createdAt) >= today);
    jobs = todays.length >= GROUP_FIRST_LOAD_MIN ? todays : feed.items.slice(0, GROUP_FIRST_LOAD_MIN);
    hasMore = feed.items.length > jobs.length || feed.mayHaveMore;
    // Opening the group shows its newest posts: remember that, but only when there is
    // something newer than last time (no write when nothing is new).
    const newest = Math.max(0, ...feed.items.map(job => Number(job.createdAt) || 0));
    if (newest > groupSeenOf(profile, groupId)) {
      await db.collection("users").doc(uid).update({ groupSeenAt: withGroupSeen(profile, groupId, newest) });
    }
  }

  return { success: true, jobs: jobs.filter(job => !jobExpired(job)), nextCursor: nextCursorOf(jobs, hasMore) };
});

// The groups list, most recently active first (like WhatsApp), with each group's latest
// post title and post count.
exports.getGroups = onCall(async (request) => {
  const uid = requireVerified(request);
  const profile = await loadActiveProfile(uid);
  const staff = isStaffCaller(request, profile);
  const joined = new Set(joinedGroupsOf(profile));

  const db = getFirestore();
  const groups = db.collection("groups");
  const lastActive = group => Number(group.lastPostAt) || Number(group.createdAt) || 0;
  const feed = await readFeed(db, "groups", {
    fullQuery: () => groups.orderBy("createdAt", "desc"),
    changedQuery: since => groups.where("updatedAt", ">", since),
    keep: () => true,
    sortKey: lastActive,
    size: GROUPS_FEED_SIZE,
    ttl: GROUPS_FEED_TTL_MS
  });

  return {
    success: true,
    groups: feed.items.map(group => ({
      id: group.id,
      name: group.name,
      type: group.type,
      createdAt: Number(group.createdAt) || 0,
      lastPostAt: Number(group.lastPostAt) || null,
      // Post text stays private to members: an unjoined group shows no post title.
      lastPostTitle: (staff || joined.has(group.id)) ? (group.lastPostTitle || "") : "",
      postCount: Number(group.postCount) || 0,
      memberCount: Number(group.memberCount) || 0,
      description: group.description || "",
      iconUrl: group.iconUrl || "",
      pinned: listOf(profile, 'pinnedGroups').includes(group.id),
      muted: listOf(profile, 'mutedGroups').includes(group.id) && (!profile.groupMuteUntil?.[group.id] || profile.groupMuteUntil[group.id] > Date.now()),
      muteUntil: profile.groupMuteUntil?.[group.id] || 0,
      // Staff see every group; users see the posts of groups they joined.
      joined: staff || joined.has(group.id),
      // "New" dot: posts newer than the newest one this person has seen in the group.
      unread: (staff || joined.has(group.id)) && (Number(group.lastPostAt) || 0) > groupSeenOf(profile, group.id)
    })),
    seesAllGroups: staff
  };
});

// "My postings": the signed-in person's own jobs (not removed), newest first.
exports.getMyJobs = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);

  const snapshot = await getFirestore().collection("jobs")
    .where("posterId", "==", uid)
    .orderBy("createdAt", "desc")
    .limit(200)
    .get();

  return {
    success: true,
    jobs: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })).filter(job => !job.removed && !jobExpired(job))
  };
});

// Group messaging is switched off and stays off (owner decision: groups hold job posts only).
// Kept only so old copies of the website get a clear message instead of "not found".
// Delete after the website no longer calls them (see docs/DELETE-CHECKLIST.md).
exports.sendGroupMessage = onCall(async () => {
  throw new HttpsError("permission-denied", "Group messaging is disabled.");
});

exports.getGroupMessages = onCall(async () => {
  throw new HttpsError("permission-denied", "Group messaging is disabled.");
});

// ── Resume Drive ─────────────────────────────────────────────────────────────

// Register a private resume file after verifying its Storage object.
exports.saveDriveFileMetadata = onCall(async (request) => {
  const uid = requireVerified(request);
  assertNotStaff(request, await loadActiveProfile(uid));

  const fileId = String(request.data?.fileId || "").trim();
  const name = String(request.data?.name || "").trim();
  const size = Number(request.data?.size);

  if (!/^[A-Za-z0-9_-]{1,128}$/.test(fileId)) {
    throw new HttpsError("invalid-argument", "Invalid file ID.");
  }

  const extension = name.toLowerCase().match(/\.[^.]+$/)?.[0];
  if (!name || name.length > 255 || !ALLOWED_RESUME_TYPES[extension]) {
    throw new HttpsError("invalid-argument", "Unsupported file name or type.");
  }

  if (!Number.isSafeInteger(size) || size <= 0 || size >= 10 * 1024 * 1024) {
    throw new HttpsError("invalid-argument", "File must be smaller than 10 MB.");
  }

  const storagePath = `drive/${uid}/${fileId}`;
  const file = getStorage().bucket(STORAGE_BUCKET).file(storagePath);

  let objectMetadata;
  try {
    [objectMetadata] = await file.getMetadata();
  } catch (error) {
    throw new HttpsError("not-found", "Uploaded file was not found in Storage.");
  }

  const actualSize = Number(objectMetadata.size || 0);
  const customMetadata = objectMetadata.metadata || {};
  const storedType = String(objectMetadata.contentType || "").toLowerCase();

  if (
    actualSize !== size ||
    customMetadata.ownerUid !== uid ||
    customMetadata.fileId !== fileId
  ) {
    throw new HttpsError("permission-denied", "Uploaded file verification failed.");
  }

  // The stored content type must be one of the allowed types AND match the file extension.
  if (!ALLOWED_RESUME_TYPES[extension].includes(storedType)) {
    throw new HttpsError("invalid-argument", "The uploaded file type does not match its name.");
  }

  // 10 MB per person in total (this file included). Over the limit: remove the upload.
  const usedBytes = await driveBytesUsed(uid);
  if (usedBytes > DRIVE_QUOTA_BYTES) {
    await file.delete().catch(() => {});
    throw new HttpsError(
      "resource-exhausted",
      "Your drive is full (10 MB in total). Delete a file to make space.",
      { reason: "DRIVE_FULL", usedBytes: usedBytes - actualSize, quotaBytes: DRIVE_QUOTA_BYTES }
    );
  }

  const db = getFirestore();
  const fileRef = db.collection("driveFiles").doc(uid).collection("files").doc(fileId);

  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(fileRef);
    if (existing.exists) {
      const saved = existing.data();
      if (saved.deleting) throw new HttpsError("failed-precondition", "This file is being deleted.");
      if (saved.ownerId === uid && saved.name === name && saved.size === actualSize && saved.contentType === storedType) return;
      throw new HttpsError("already-exists", "This file is already registered.");
    }

    transaction.create(fileRef, {
      id: fileId,
      ownerId: uid,
      name,
      size: actualSize,
      contentType: storedType,
      storagePath,
      hidden: false,
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return { success: true, fileId, storagePath, usedBytes, quotaBytes: DRIVE_QUOTA_BYTES };
});

// ── Applications ─────────────────────────────────────────────────────────────

// Submit a job application. One per person per job (the document ID is the applicant's ID).
// Status words in the database: applied, accepted, rejected, withdrawn.
exports.createJobApplication = onCall(async (request) => {
  const uid = requireVerified(request);

  const jobId = String(request.data?.jobId || "").trim();
  const fileId = String(request.data?.fileId || "").trim();

  if (!jobId || !fileId) {
    throw new HttpsError("invalid-argument", "Job and resume are required.");
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(fileId) || jobId.includes("/")) {
    throw new HttpsError("invalid-argument", "Invalid job or resume.");
  }

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);
  const resumeRef = db.collection("driveFiles").doc(uid).collection("files").doc(fileId);
  const applicationRef = jobRef.collection("applications").doc(uid);
  const now = Date.now();

  const application = await db.runTransaction(async (transaction) => {
    // All reads first, then all writes.
    const profile = await loadActiveProfile(uid, transaction);
    const jobSnapshot = await transaction.get(jobRef);
    const resumeSnapshot = await transaction.get(resumeRef);
    const existingApplication = await transaction.get(applicationRef);
    const previousReceipt = await transaction.get(jobRef.collection('applicationReceipts').doc(uid));
    const posterProfile = jobSnapshot.exists
      ? await readProfile(transaction, db, jobSnapshot.data().posterId) : {};

    assertNotStaff(request, profile);

    if (!jobSnapshot.exists) {
      throw new HttpsError("not-found", "This job no longer exists.");
    }
    if (jobSnapshot.data().onBehalf) {
      throw new HttpsError("failed-precondition",
        "This post takes no applications. Contact the number shown on the post.", { reason: "NO_APPLY" });
    }
    if (!resumeSnapshot.exists) {
      throw new HttpsError(
        "not-found",
        "The selected resume was not found in your Resume Drive."
      );
    }
    if (existingApplication.exists || previousReceipt.exists) {
      throw new HttpsError("already-exists", "You have already applied for this job.");
    }

    const job = jobSnapshot.data();
    assertJobLive(job);
    if (['deletion_pending', 'deleting'].includes(posterProfile.status)) {
      throw new HttpsError('failed-precondition', 'The poster has requested account deletion. This job is closed.', { reason: 'POSTER_DELETION_PENDING' });
    }
    const resume = resumeSnapshot.data();

    if (resume.deleting === true) {
      throw new HttpsError("failed-precondition", "This resume is being deleted. Choose another file.");
    }

    if (resume.ownerId !== uid) {
      throw new HttpsError("permission-denied", "You can only apply using your own resume.");
    }
    if (job.posterId === uid) {
      throw new HttpsError("permission-denied", "You cannot apply to your own job.");
    }
    if (job.closed || job.removed) {
      throw new HttpsError("failed-precondition", "This job is no longer accepting applications.");
    }

    if (isJobFull(job)) {
      throw new HttpsError("failed-precondition", "All positions for this job are filled.");
    }

    const newApplication = {
      id: uid,
      jobId,
      applicantId: uid,
      posterId: job.posterId,
      // Copied in so lists can show them without reading other records.
      jobTitle: job.title || "",
      applicantName: profile.displayName || "Applicant",
      fileId,
      resumeName: resume.name,
      status: "applied",
      appliedAt: now,
      lastActivity: now,
      seenByPoster: false
    };

    // Serialize application creation with deletion of this resume.
    transaction.update(resumeRef, { applicationVersion: FieldValue.increment(1) });
    transaction.create(applicationRef, {
      ...newApplication,
      createdAt: FieldValue.serverTimestamp()
    });

    // A new application is activity: the job's 60 days start again.
    transaction.update(jobRef, {
      ...jobActivity(now),
      updatedAt: now,
      applicantCount: FieldValue.increment(1)
    });

    notify(transaction, db, job.posterId, {
      type: "application",
      title: "New job application",
      message: `Someone applied for ${job.title || "your job"}.`,
      jobId,
      applicationId: uid,
      fromUid: uid
    }, posterProfile);

    return newApplication;
  });

  return { success: true, application: publicApplication(uid, application) };
});

// ── Job loop: lists, decisions, withdraw, close, remove, resumes ─────────────

// Everything the signed-in person needs for "My applications" and "My postings":
// the applications they sent, and the applications other people sent to their jobs.
exports.getMyJobApplications = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);

  const db = getFirestore();
  let sent;
  let received;
  try {
    [sent, received] = await Promise.all([
      db.collectionGroup("applications").where("applicantId", "==", uid).limit(500).get(),
      db.collectionGroup("applications").where("posterId", "==", uid).limit(500).get()
    ]);
  } catch (error) {
    // Code 9 (FAILED_PRECONDITION) here means a database index is missing or still building
    // (firestore.indexes.json: applications.applicantId / applications.posterId).
    console.error("getMyJobApplications query failed:", error);
    if (error?.code === 9 || /index/i.test(String(error?.message))) {
      throw new HttpsError(
        "failed-precondition",
        "The applications list is not ready yet: a database index is missing or still building."
      );
    }
    throw error;
  }

  const jobs = new Map();
  for (const doc of [...sent.docs, ...received.docs]) {
    const id = doc.data().jobId;
    if (id && !jobs.has(id)) jobs.set(id, (await db.collection('jobs').doc(id).get()).data());
  }
  const visible = doc => !expiredApplication(doc.data()) && jobs.get(doc.data().jobId) && !jobs.get(doc.data().jobId).removed && !jobExpired(jobs.get(doc.data().jobId));
  const item = doc => publicApplication(doc.id, { ...doc.data(), jobTitle: jobs.get(doc.data().jobId)?.title || doc.data().jobTitle });
  return { success: true,
    sent: sent.docs.filter(visible).map(item),
    received: received.docs.filter(visible).map(doc => ({ ...item(doc), seenByPoster: doc.data().seenByPoster === true }))
  };
});

// The poster opened a job's applicants: they are no longer "new" (on every device).
exports.markApplicationsSeen = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const jobId = cleanId(request.data?.jobId, "job");
  const db = getFirestore();
  const job = await db.collection("jobs").doc(jobId).get();
  if (!job.exists || job.data().posterId !== uid) throw new HttpsError("permission-denied", "This is not your job.");
  const apps = await db.collection("jobs").doc(jobId).collection("applications").where("seenByPoster", "==", false).limit(500).get();
  for (let i = 0; i < apps.docs.length; i += 400) {
    const batch = db.batch();
    apps.docs.slice(i, i + 400).forEach(doc => batch.update(doc.ref, { seenByPoster: true }));
    await batch.commit();
  }
  return { success: true, marked: apps.docs.length };
});

// The poster accepts or rejects an application. Decisions are final (owner decision);
// an accepted applicant can still withdraw.
exports.decideApplication = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");
  const applicantId = cleanId(request.data?.applicantId, "applicant");
  const decision = request.data?.decision;

  if (decision !== "accepted" && decision !== "rejected") {
    throw new HttpsError("invalid-argument", "Decision must be accepted or rejected.");
  }

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);
  const applicationRef = jobRef.collection("applications").doc(applicantId);
  const now = Date.now();

  const result = await db.runTransaction(async (transaction) => {
    await loadActiveProfile(uid, transaction);
    const jobSnapshot = await transaction.get(jobRef);
    const applicationSnapshot = await transaction.get(applicationRef);

    if (!jobSnapshot.exists || !applicationSnapshot.exists) {
      throw new HttpsError("not-found", "This application no longer exists.");
    }
    const job = jobSnapshot.data();
    assertJobLive(job);
    const application = applicationSnapshot.data();

    if (job.posterId !== uid) {
      throw new HttpsError("permission-denied", "Only the person who posted this job can decide.");
    }
    if (job.removed) {
      throw new HttpsError("failed-precondition", "This job was removed.");
    }
    if (application.status !== "applied") {
      throw new HttpsError("failed-precondition", "A decision was already made on this application.");
    }
    if (decision === "accepted" && isJobFull(job)) {
      throw new HttpsError("failed-precondition", "All spots are already filled.");
    }

    const release = decision === "rejected" ? await prepareRelease(transaction, jobRef, applicantId, now) : () => {};
    const spotsFilled = (Number(job.spotsFilled) || 0) + (decision === "accepted" ? 1 : 0);
    const changes = {
      status: decision,
      decidedAt: now,
      lastActivity: now,
      ...(decision === "rejected" ? readOnlyChatFields(application, now, true) : {})
    };

    release();
    transaction.update(applicationRef, changes);
    // Accepting or rejecting is activity: the job's 60 days start again.
    transaction.update(jobRef, { spotsFilled, ...jobActivity(now), updatedAt: now });
    notify(transaction, db, applicantId, {
      type: decision === "accepted" ? "application_accepted" : "application_rejected",
      title: decision === "accepted" ? "Application accepted" : "Application not selected",
      message: decision === "accepted"
        ? `Congratulations! Your application for ${job.title || "a job"} was accepted.`
        : `Your application for ${job.title || "a job"} was not selected.`,
      jobId,
      applicationId: applicantId
    });

    return {
      application: publicApplication(applicantId, { ...application, ...changes }),
      job: { id: jobId, spotsFilled, lastActivity: now }
    };
  });

  return { success: true, ...result };
});

// The applicant withdraws. Withdrawing an accepted application frees its spot.
// Withdrawing cannot extend the job deadline.
exports.withdrawApplication = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);
  const applicationRef = jobRef.collection("applications").doc(uid);
  const now = Date.now();

  const result = await db.runTransaction(async (transaction) => {
    await loadActiveProfile(uid, transaction);
    const jobSnapshot = await transaction.get(jobRef);
    const applicationSnapshot = await transaction.get(applicationRef);

    if (!jobSnapshot.exists || !applicationSnapshot.exists) {
      throw new HttpsError("not-found", "This application no longer exists.");
    }
    const job = jobSnapshot.data();
    assertJobLive(job);
    const application = applicationSnapshot.data();
    const posterProfile = await readProfile(transaction, db, job.posterId);

    if (application.status !== "applied" && application.status !== "accepted") {
      throw new HttpsError("failed-precondition", "This application can no longer be withdrawn.");
    }

    const release = await prepareRelease(transaction, jobRef, uid, now);
    const { changes, spotsFilled } =
      applyWithdrawal(transaction, db, { jobRef, job, applicationRef, application, now, posterProfile, release });

    return {
      application: publicApplication(uid, { ...application, ...changes }),
      job: { id: jobId, spotsFilled }
    };
  });

  return { success: true, ...result };
});

// Withdraws one application inside a transaction (after all reads): frees an accepted spot,
// starts the 5-day rejected/withdrawn cleanup countdown and tells the poster. Shared by withdrawApplication and
// deleteDriveFile.
function applyWithdrawal(transaction, db, { jobRef, job, applicationRef, application, now, note, posterProfile = null, release = () => {} }) {
  const wasAccepted = application.status === "accepted";
  const spotsFilled = Math.max(0, (Number(job.spotsFilled) || 0) - (wasAccepted ? 1 : 0));

  release();
  const changes = { status: "withdrawn", withdrawnAt: now, ...readOnlyChatFields(application, now, true) };
  transaction.update(applicationRef, changes);
  if (wasAccepted) {
    transaction.update(jobRef, { spotsFilled, updatedAt: now });
  }
  notify(transaction, db, job.posterId, {
    type: "application_withdrawn",
    title: "Application withdrawn",
    message: `An applicant withdrew from ${job.title || "your job"}.` +
      (note ? ` ${note}` : "") +
      (wasAccepted ? " A spot is available again." : ""),
    jobId: jobRef.id,
    applicationId: applicationRef.id,
    fromUid: applicationRef.id
  }, posterProfile);
  return { changes, spotsFilled };
}

// The poster stops new applications. Chats with applicants still waiting become read-only;
// chats with accepted applicants stay open (owner decision).
exports.closeJob = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);
  const now = Date.now();

  await db.runTransaction(async (transaction) => {
    await loadActiveProfile(uid, transaction);
    const jobSnapshot = await transaction.get(jobRef);
    const applications = await transaction.get(jobRef.collection("applications"));

    if (!jobSnapshot.exists) {
      throw new HttpsError("not-found", "This job no longer exists.");
    }
    const job = jobSnapshot.data();
    assertJobLive(job);
    if (job.posterId !== uid) {
      throw new HttpsError("permission-denied", "Only the person who posted this job can close it.");
    }
    if (job.removed) {
      throw new HttpsError("failed-precondition", "This job was removed.");
    }
    if (job.closed) return;

    transaction.update(jobRef, { closed: true, closedAt: now, updatedAt: now });
    for (const doc of applications.docs) {
      const application = doc.data();
      if (application.status === "applied") {
        const fields = readOnlyChatFields(application, now);
        if (Object.keys(fields).length) transaction.update(doc.ref, fields);
      }
    }
  });

  return { success: true, job: { id: jobId, closed: true } };
});

// Reposts a job (owner decision): the SAME job (same applicants and chats) is posted again as
// a new message at the bottom of its group; the earlier messages stay where they are. On the
// Jobs page it moves to the top. Its 60-day clock restarts. A closed job reopens; a removed job
// cannot be reposted. Free, at most once every 2 hours. "createdAt" is the job's place in the
// lists (its latest posting); "postedTimes" lists every posting; "firstPostedAt" the first.
exports.repostJob = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);

  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    const jobSnapshot = await transaction.get(jobRef);
    if (!jobSnapshot.exists) {
      throw new HttpsError("not-found", "This job no longer exists.");
    }
    const job = jobSnapshot.data();
    assertJobLive(job);
    if (job.posterId !== uid) {
      throw new HttpsError("permission-denied", "Only the person who posted this job can repost it.");
    }
    if (job.removed) {
      throw new HttpsError("failed-precondition", "A removed job cannot be reposted.");
    }

    const now = Date.now();
    const lastPosted = Number(job.createdAt) || 0;
    if (now - lastPosted < REPOST_GAP_MS) {
      const minutes = Math.ceil((lastPosted + REPOST_GAP_MS - now) / 60000);
      throw new HttpsError("failed-precondition",
        `You can repost this job once every 2 hours. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        { reason: "REPOST_TOO_SOON", retryAt: lastPosted + REPOST_GAP_MS });
    }

    const groupRef = job.groupId ? db.collection("groups").doc(job.groupId) : null;
    const groupSnapshot = groupRef ? await transaction.get(groupRef) : null;
    if (groupRef && groupSnapshot.exists) assertCanUseGroup(request, profile, job.groupId);

    // Reopening a closed job: chats of applicants still waiting were made read-only by the
    // close; they open again and any legacy deletion countdown is cancelled.
    const reopening = Boolean(job.closed);
    const waiting = reopening
      ? (await transaction.get(jobRef.collection("applications"))).docs
        .filter(doc => doc.data().status === "applied" && !doc.data().chatDeletedAt)
      : [];

    const earlierTimes = Array.isArray(job.postedTimes) && job.postedTimes.length
      ? job.postedTimes.map(Number).filter(Number.isFinite)
      : [lastPosted];
    const update = {
      createdAt: now,
      postedTimes: [...earlierTimes, now].slice(-MAX_POSTED_TIMES),
      firstPostedAt: firstPublication(job),
      // A repost is activity: the job's 60 days start again.
      ...jobActivity(now),
      lastRepostAt: now,
      repostCount: (Number(job.repostCount) || 0) + 1,
      updatedAt: now,
      closed: false,
      closedAt: null
    };
    transaction.update(jobRef, update);
    for (const doc of waiting) {
      transaction.update(doc.ref, { chatReadOnlyAt: null, chatDeleteAfter: null });
    }
    if (groupRef && groupSnapshot.exists) {
      transaction.update(groupRef, { lastPostAt: now, lastPostTitle: job.title, updatedAt: now });
      transaction.update(db.collection("users").doc(uid), { groupSeenAt: withGroupSeen(profile, job.groupId, now) });
    }

    return { success: true, job: { id: jobId, ...job, ...update }, reopened: reopening };
  });
});

// UI removals notify the poster and active applicants; scheduled removals are silent.
// A durable task makes the physical purge retryable after a partial failure.
const jobLifecycle = require('./lib/job-lifecycle')({ notify, bucketName: STORAGE_BUCKET });
const chatCleanup = createChatCleanup();
const dataCleanup = require('./lib/data-cleanup')();
async function reconcileJobEdits(db, now, summary) {
  for await (const doc of all(db.collection('jobs').where('editSyncPending', '==', true))) await attempt(summary, doc.ref.path, jobDeadline(doc.data()), () => syncJobLabels(db, doc.id));
}
const removeJobNow = (db, options) => jobLifecycle.remove(db, options);

// Permanently removes the job and its related data, including its reports (owner rule, 1 Jan 2027).
exports.removeJob = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");
  const reason = cleanString(request.data?.reason, 200);

  const db = getFirestore();
  const jobRef = db.collection("jobs").doc(jobId);

  // Staff removing someone else's job are checked against the live account.
  const preview = await jobRef.get();
  if (!preview.exists) {
    throw new HttpsError("not-found", "This job no longer exists.");
  }
  const byStaff = preview.data().posterId !== uid;
  const actor = byStaff ? await requireStaff(request) : null;
  if (byStaff && !reason) {
    throw new HttpsError("invalid-argument", "A reason is required when staff remove a job.");
  }

  const job = await removeJobNow(db, { jobId, uid, byStaff, actor, reason, preview });
  return { success: true, job };
});

// Gives the poster (or the applicant) a link to the resume sent with an application.
// Owner decision: the link does not expire. It is the file's Firebase download link, so
// anyone who has it can open the file; it stops working only if the file is deleted.
exports.getResumeLink = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const jobId = cleanId(request.data?.jobId, "job");
  const applicantId = cleanId(request.data?.applicantId, "applicant");

  const db = getFirestore();
  const applicationSnapshot = await db
    .collection("jobs").doc(jobId)
    .collection("applications").doc(applicantId)
    .get();

  if (!applicationSnapshot.exists) {
    throw new HttpsError("not-found", "This application no longer exists.");
  }
  const application = applicationSnapshot.data();
  if (expiredApplication(application) || application.chatDeletedAt) throw new HttpsError('not-found', 'This application has expired.');
  const parent = await db.collection('jobs').doc(jobId).get();
  if (!parent.exists) throw new HttpsError('not-found', 'Job not found.');
  assertJobLive(parent.data());
  const resume = application.fileId ? await db.collection('driveFiles').doc(application.applicantId).collection('files').doc(application.fileId).get() : null;
  if (!resume?.exists || resume.data().deleting) throw new HttpsError('not-found', 'The resume file was deleted.');

  if (application.posterId !== uid && application.applicantId !== uid) {
    throw new HttpsError("permission-denied", "You cannot open this resume.");
  }
  if (application.status === "withdrawn" && application.applicantId !== uid) {
    throw new HttpsError("failed-precondition", "This application was withdrawn.");
  }

  const storagePath = `drive/${application.applicantId}/${application.fileId}`;
  const file = getStorage().bucket(STORAGE_BUCKET).file(storagePath);

  let objectMetadata;
  try {
    [objectMetadata] = await file.getMetadata();
  } catch (error) {
    throw new HttpsError("not-found", "The resume file was deleted.");
  }

  const url = await downloadUrlFor(file, storagePath, objectMetadata);
  return { success: true, url, name: application.resumeName || "" };
});

// ── Job chat ─────────────────────────────────────────────────────────────────
// A private thread between a job's poster and one applicant:
//   jobs/{jobId}/threads/{applicantId}/messages/{messageId}
// Free (owner decision). Messages do not count as activity for the 60-day clock.

// Loads the job and application and checks the caller is the poster or that applicant.
// "reader" is a transaction, or { get: ref => ref.get() } outside one.
async function loadThread(reader, db, uid, jobId, applicantId) {
  const jobRef = db.collection("jobs").doc(jobId);
  const applicationRef = jobRef.collection("applications").doc(applicantId);
  const jobSnapshot = await reader.get(jobRef);
  const applicationSnapshot = await reader.get(applicationRef);

  if (!jobSnapshot.exists || !applicationSnapshot.exists) {
    throw new HttpsError("not-found", "This chat no longer exists.");
  }
  const job = jobSnapshot.data();
  if (jobExpired(job)) throw new HttpsError("failed-precondition", "This job has expired.", { reason: "JOB_EXPIRED" });
  const application = applicationSnapshot.data();
  if (uid !== applicantId && uid !== job.posterId) {
    throw new HttpsError("permission-denied", "You are not part of this chat.");
  }
  return { jobRef, job, application, threadRef: jobRef.collection("threads").doc(applicantId) };
}

exports.sendJobMessage = onCall(async (request) => {
  const uid = requireVerified(request);
  const jobId = cleanId(request.data?.jobId, "job");
  const applicantId = cleanId(request.data?.applicantId, "applicant");
  const text = typeof request.data?.text === "string" ? request.data.text.trim() : "";

  if (!text) {
    throw new HttpsError("invalid-argument", "Please type a message.");
  }
  if (text.length > MESSAGE_MAX_CHARS) {
    throw new HttpsError("invalid-argument", `Messages can be at most ${MESSAGE_MAX_CHARS} characters.`);
  }
  assertNoInviteLinks(text);

  const db = getFirestore();
  const now = Date.now();

  const message = await db.runTransaction(async (transaction) => {
    const senderProfile = await loadActiveProfile(uid, transaction);
    const { job, application, threadRef } =
      await loadThread(transaction, db, uid, jobId, applicantId);
    const threadSnapshot = await transaction.get(threadRef);
    const otherId = uid === applicantId ? job.posterId : applicantId;
    const otherProfile = await readProfile(transaction, db, otherId);
    const prepared = await prepareInbox(transaction, db, jobId, applicantId, job.posterId);
    const now = prepared.sentAt;

    if (otherId === job.posterId && ['deletion_pending', 'deleting'].includes(otherProfile.status)) job.posterDeletionPending = true;
    const state = chatState(job, application, blockBetween(senderProfile, uid, otherProfile, otherId));
    if (!state.open) {
      throw new HttpsError("failed-precondition", "This chat is read-only.", { reason: state.reason });
    }

    const senderRole = uid === applicantId ? "applicant" : "poster";
    const lastSentKey = `${senderRole}LastSentAt`;
    const thread = threadSnapshot.exists ? threadSnapshot.data() : {};
    if (now - (Number(thread[lastSentKey]) || 0) < MESSAGE_MIN_GAP_MS) {
      throw new HttpsError("resource-exhausted", "You are sending messages too fast.");
    }

    const recipientId = otherId;
    const recipientMutedMe = listOf(otherProfile, "muted").includes(uid);
    const chatNote = (recipientMutedMe || prepared.copies.find(copy => copy.uid === recipientId)?.snapshot.data()?.muted)
      ? null : await prepareChatNotification(transaction, db, recipientId, jobId, applicantId);

    const messageRef = threadRef.collection("messages").doc();
    const newMessage = { id: messageRef.id, senderId: uid, text, sentAt: now, jobId, jobTitle: job.title || application.jobTitle || 'Job posting' };

    transaction.create(messageRef, { ...newMessage, createdAt: FieldValue.serverTimestamp() });
    transaction.set(threadRef, {
      jobId,
      applicantId,
      posterId: job.posterId,
      lastMessageAt: now,
      lastSenderId: uid,
      lastMessageText: text.slice(0, 180),
      [lastSentKey]: now
    }, { merge: true });

    writeInbox(transaction, prepared, jobId, applicantId, job, application, text, now);
    const jobTitle = job.title || application.jobTitle || "a job";
    if (chatNote) writeChatNotification(transaction, db, recipientId, chatNote, count => ({
      title: "New messages",
      message: senderRole === "applicant"
        ? `${application.applicantName || "An applicant"}: ${count} new message${count === 1 ? "" : "s"} about ${jobTitle}`
        : `${count} new message${count === 1 ? "" : "s"} from the poster of ${jobTitle}`,
      jobId,
      applicantId
    }));

    return newMessage;
  });

  return { success: true, message };
});

// Returns a chat's messages (oldest first) and whether it is still open. The website uses
// this when its live connection is blocked (for example by an ad blocker).
// Pass "after" (a sentAt value) to get only newer messages.
exports.getJobMessages = onCall(async (request) => {
  const uid = requireVerified(request);
  const viewerProfile = await loadActiveProfile(uid);
  const jobId = cleanId(request.data?.jobId, "job");
  const applicantId = cleanId(request.data?.applicantId, "applicant");
  const editsCheckedAt = Date.now();
  const editsSince = request.data?.editsSince;
  const after = Number(request.data?.after) || 0;
  const before = request.data?.before;
  // stateOnly: just whether the chat is open/closed/blocked (a few reads, no messages). The
  // open chat checks this once a minute while live updates deliver the messages themselves.
  const stateOnly = request.data?.stateOnly === true;

  const db = getFirestore();
  const { job, application, threadRef } = await loadThread(
    { get: ref => ref.get() }, db, uid, jobId, applicantId
  );
  const otherId = uid === applicantId ? job.posterId : applicantId;
  const otherProfile = await readProfile({ get: ref => ref.get() }, db, otherId);
  if (otherId === job.posterId && ['deletion_pending', 'deleting'].includes(otherProfile.status)) job.posterDeletionPending = true;
  const state = chatState(job, application, blockBetween(viewerProfile, uid, otherProfile, otherId));
  const copy = (await inboxRef(db, uid, jobId, applicantId).get()).data() || {};
  const deletedBefore = Number(copy.deletedBefore) || 0;

  // Opening the chat clears its "new messages" notification for the reader.
  const noteRef = db.collection("notifications").doc(uid).collection("items").doc(`chat_${jobId}_${applicantId}`);
  if (!stateOnly) await db.runTransaction(async (transaction) => {
    const note = await transaction.get(noteRef);
    if (note.exists && note.data().read === false) {
      transaction.update(noteRef, { read: true });
      transaction.set(db.collection("notifications").doc(uid),
        { unread: FieldValue.increment(-1) }, { merge: true });
    }
  });

  let messages = [];
  let nextBefore = null;
  const changedMessages = [];
  const serialize = doc => {
    const data = doc.data();
    return { id: doc.id, senderId: data.senderId, text: data.text, sentAt: Number(data.sentAt) || 0, editedAt: Number(data.editedAt) || null, jobId, jobTitle: job.title || application.jobTitle || 'Job posting',
      ...(data.kind === 'interview_invitation' ? { kind: data.kind } : {}),
      ...(data.kind === 'interview_confirmation' ? { kind: data.kind, interview: data.interview } : {}) };
  };
  if (!stateOnly && !['deleted', 'job_removed'].includes(state.reason)) {
    const direction = after > 0 ? "asc" : "desc";
    let query = threadRef.collection("messages").orderBy("sentAt", direction).orderBy(FieldPath.documentId(), direction);
    if (deletedBefore) query = query.where('sentAt', '>', deletedBefore);
    if (after > 0) query = query.startAfter(after);
    else if (before && Number.isFinite(before.at) && typeof before.id === "string") {
      query = query.startAfter(before.at, before.id);
    }
    // A page is the newest 50 (cost plan, 1 Jan 2027); "Load older messages" pages back.
    const snapshot = await query.limit(CHAT_PAGE + 1).get();
    const docs = snapshot.docs.slice(0, CHAT_PAGE);
    if (after <= 0 && snapshot.docs.length > CHAT_PAGE) {
      const oldest = docs[docs.length - 1];
      nextBefore = { at: Number(oldest.data().sentAt), id: oldest.id };
    }
    messages = docs.map(serialize);
    if (Number.isFinite(editsSince)) {
      const since = Math.max(0, Math.min(editsCheckedAt, editsSince) - 1000);
      for await (const doc of documents(threadRef.collection('messages').where('editedAt', '>=', since).orderBy('editedAt', 'asc'))) {
        if (Number(doc.data().sentAt) > deletedBefore) changedMessages.push(serialize(doc));
      }
    }
    if (direction === "desc") messages.reverse();
  }

  return {
    success: true,
    messages,
    changedMessages, editsCheckedAt,
    nextBefore,
    chat: {
      jobTitle: job.title || application.jobTitle || 'Job posting',
      open: state.open,
      reason: state.reason,
      deleteAfter: Number(application.chatDeleteAfter) || null,
      deletedBefore, pinned: copy.pinned === true, muted: copy.muted === true
    }
  };
});

// ── Drive: delete, usage, upload limit ───────────────────────────────────────

// Deletes one of my resumes. If it is attached to applications that are still under review
// or accepted, the first call answers FILE_IN_USE with those jobs; the website warns the
// person, and if they confirm it calls again with withdrawApplications: true, which
// withdraws those applications (posters are told) and then deletes the file (owner decision).
exports.deleteDriveFile = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const fileId = cleanId(request.data?.fileId, "file");
  const confirmWithdraw = request.data?.withdrawApplications === true;

  const db = getFirestore();
  const fileRef = db.collection("driveFiles").doc(uid).collection("files").doc(fileId);

  const now = Date.now();
  const withdrawn = await db.runTransaction(async (transaction) => {
    const fileSnapshot = await transaction.get(fileRef);
    if (!fileSnapshot.exists) {
      throw new HttpsError("not-found", "This file is no longer in your drive.");
    }
    // No cap: every live use of this file must be checked in the same transaction.
    const mine = await transaction.get(db.collectionGroup("applications").where("fileId", "==", fileId));
    const live = mine.docs.filter(doc => {
      const data = doc.data();
      return data.applicantId === uid && (data.status === "applied" || data.status === "accepted");
    });

    if (live.length && !confirmWithdraw) {
      throw new HttpsError(
        "failed-precondition",
        "This resume is attached to applications that are still open.",
        {
          reason: "FILE_IN_USE",
          applications: live.map(doc => ({
            jobId: doc.data().jobId, jobTitle: doc.data().jobTitle || "", status: doc.data().status
          }))
        }
      );
    }

    // All reads first.
    const pairs = [];
    for (const doc of live) {
      const jobRef = db.collection("jobs").doc(doc.data().jobId);
      const applicationSnapshot = await transaction.get(doc.ref);
      const jobSnapshot = await transaction.get(jobRef);
      const posterProfile = jobSnapshot.exists
        ? await readProfile(transaction, db, jobSnapshot.data().posterId) : {};
      const release = await prepareRelease(transaction, jobRef, uid, now);
      pairs.push({ applicationSnapshot, jobSnapshot, jobRef, posterProfile, release });
    }

    let count = 0;
    for (const { applicationSnapshot, jobSnapshot, jobRef, posterProfile, release } of pairs) {
      const application = applicationSnapshot.exists ? applicationSnapshot.data() : null;
      if (!application || !jobSnapshot.exists) continue;
      if (application.status !== "applied" && application.status !== "accepted") continue;
      applyWithdrawal(transaction, db, {
        jobRef, job: jobSnapshot.data(), applicationRef: applicationSnapshot.ref, application, now,
        note: "They deleted the resume they applied with.",
        posterProfile, release
      });
      count += 1;
    }
    transaction.update(fileRef, { deleting: true, deletionRequestedAt: millis(fileSnapshot.data().deletionRequestedAt) || now });
    return count;
  });

  await purgeDriveFile(db, STORAGE_BUCKET, uid, fileId);

  return { success: true, withdrawn, usedBytes: await driveBytesUsed(uid), quotaBytes: DRIVE_QUOTA_BYTES };
});

// How much of my 10 MB drive is used.
exports.getDriveUsage = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  return { success: true, usedBytes: await driveBytesUsed(uid), quotaBytes: DRIVE_QUOTA_BYTES };
});

// Backstop: runs on every upload to the bucket. Storage rules cannot add up a folder, so a
// person could upload straight to Storage (skipping the website) past their 10 MB. Here the
// folder is added up and a file that takes it over the limit is deleted again.
exports.enforceDriveQuota = onObjectFinalized({ bucket: STORAGE_BUCKET }, async (event) => {
  const name = event.data?.name || "";
  const match = name.match(/^drive\/([^/]+)\/([^/]+)$/);
  if (!match) return;
  const [, uid, fileId] = match;

  if ((await driveBytesUsed(uid)) <= DRIVE_QUOTA_BYTES) return;

  await getStorage().bucket(STORAGE_BUCKET).file(name).delete().catch(() => {});
  // If it was already registered, remove the record too so the drive list stays honest.
  await getFirestore().collection("driveFiles").doc(uid).collection("files").doc(fileId)
    .delete().catch(() => {});
  console.warn(`Drive over 10 MB: deleted ${name}`);
});

// ── Notifications ────────────────────────────────────────────────────────────

function notificationTimestamp(value) {
  if (value?.toMillis) return value.toMillis();
  if (value && typeof value === 'object') return (Number(value.seconds ?? value._seconds) || 0) * 1000;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return Date.parse(value) || 0;
  const number = Number(value) || 0;
  return number > 1e9 && number < 1e12 ? number * 1000 : number;
}

const publicNotification = (id, data) => ({
  id,
  type: data.type || "",
  title: data.title || "",
  message: data.message || "",
  read: data.read === true,
  count: Number(data.count) || 0,
  createdAt: notificationTimestamp(data.createdAt),
  jobId: data.jobId || null,
  applicantId: data.applicantId || null,
  trainingId: data.trainingId || null,
  groupId: data.groupId || null
});

// The bell: the newest 50 notifications (owner decision). Older ones are deleted here, and
// the unread count is corrected from what is kept.
exports.getMyNotifications = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const db = getFirestore();
  const items = db.collection("notifications").doc(uid).collection("items");

  return db.runTransaction(async transaction => {
    const counterRef = db.collection("notifications").doc(uid);
    const counter = await transaction.get(counterRef);
    // TTL removes items after 30 days, so only a few beyond the newest 50 are ever present.
    const snapshot = await transaction.get(items.orderBy("createdAt", "desc").limit(NOTIFICATIONS_KEPT + 10));
    const ordered = snapshot.docs.slice().sort((a, b) =>
      publicNotification(b.id, b.data()).createdAt - publicNotification(a.id, a.data()).createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const kept = ordered.filter(doc => notificationTimestamp(doc.data().createdAt) > Date.now() - 30 * DAY).slice(0, NOTIFICATIONS_KEPT);
    const keptIds = new Set(kept.map(doc => doc.id));
    const old = ordered.filter(doc => !keptIds.has(doc.id));

    const unread = kept.filter(doc => doc.data().read !== true).length;
    old.forEach(doc => transaction.delete(doc.ref));
    // The counter self-heals (TTL deletes do not lower it), but is written only when it changed.
    if (Number(counter.data()?.unread) !== unread) transaction.set(counterRef, { unread }, { merge: true });

    return {
      success: true,
      unread,
      notifications: kept.map(doc => publicNotification(doc.id, doc.data()))
    };
  });
});

// Marks notifications read: { ids: [...] } or { all: true }.
exports.markNotificationsRead = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const db = getFirestore();
  const items = db.collection("notifications").doc(uid).collection("items");

  return db.runTransaction(async transaction => {
    const counterRef = db.collection("notifications").doc(uid);
    const counter = await transaction.get(counterRef);
    let docs;
    if (request.data?.all === true) {
      docs = (await transaction.get(items.where("read", "==", false))).docs;
    } else {
      const ids = Array.isArray(request.data?.ids) ? [...new Set(request.data.ids.slice(0, NOTIFICATIONS_KEPT))] : [];
      if (!ids.length) throw new HttpsError("invalid-argument", "Say which notifications to mark read.");
      const refs = ids.map(id => items.doc(cleanId(id, "notification")));
      docs = (await Promise.all(refs.map(ref => transaction.get(ref))))
        .filter(doc => doc.exists && doc.data().read !== true);
    }

    docs.forEach(doc => transaction.update(doc.ref, { read: true }));
    transaction.set(counterRef, { unread: Math.max(0, (Number(counter.data()?.unread) || 0) - docs.length) }, { merge: true });
    return { success: true, marked: docs.length };
  });
});

// ── Block and mute ───────────────────────────────────────────────────────────

async function updatePersonList(request, field, on) {
  const uid = requireVerified(request);
  const otherId = cleanId(request.data?.userId, "person");
  if (otherId === uid) {
    throw new HttpsError("invalid-argument", "You cannot do this to yourself.");
  }
  const db = getFirestore();
  const userRef = db.collection("users").doc(uid);
  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    const other = await transaction.get(db.collection("users").doc(otherId));
    if (on && !other.exists) {
      throw new HttpsError("not-found", "This person could not be found.");
    }
    const list = listOf(profile, field);
    const next = on ? [...new Set([...list, otherId])] : list.filter(id => id !== otherId);
    if (next.length > MAX_BLOCK_LIST) {
      throw new HttpsError("resource-exhausted", `You can have at most ${MAX_BLOCK_LIST} people in this list.`);
    }
    if (next.length !== list.length) {
      transaction.update(userRef, { [field]: next, updatedAt: Date.now() });
    }
    return { success: true, [field]: next.includes(otherId) };
  });
}

// Block or unblock a person (owner decision): every chat between you becomes read-only while
// blocked. They are not told. { userId, blocked: true | false }
exports.setBlocked = onCall(request => updatePersonList(request, "blocked", request.data?.blocked === true));

// Mute or unmute a person: no bell notices caused by them. { userId, muted: true | false }
exports.setMuted = onCall(request => updatePersonList(request, "muted", request.data?.muted === true));

// The people you blocked or muted, with names (for Me -> Blocked and muted).
exports.getMyBlockList = onCall(async (request) => {
  const uid = requireVerified(request);
  const profile = await loadActiveProfile(uid);
  const db = getFirestore();
  const blocked = listOf(profile, "blocked");
  const muted = listOf(profile, "muted");
  const ids = [...new Set([...blocked, ...muted])].slice(0, MAX_BLOCK_LIST);
  const snapshots = await Promise.all(ids.map(id => db.collection("users").doc(id).get()));
  const people = snapshots.map((snapshot, i) => ({
    userId: ids[i],
    name: (snapshot.exists && snapshot.data().displayName) || "HireTrainers user",
    blocked: blocked.includes(ids[i]),
    muted: muted.includes(ids[i])
  }));
  return { success: true, people };
});

// ── Reports (owner decision) ─────────────────────────────────────────────────
// Anyone except the poster can report a job. Staff see the reports and close each one with a
// note, keeping or removing the job. Only the reporter is told the outcome.
// Chat reports were removed on 1 Jan 2027 (owner rule): chats have Block, Delete, and Block
// and delete; a real problem is reported on the job. Chat reports made before that can still
// be closed by staff (resolveReport), but new ones are refused and staff no longer read chats.
const REPORT_CATEGORIES = [
  "Spam or unwanted advertising",
  "Harassment or abusive conduct",
  "Payment fraud or scam",
  "Misleading job description",
  "Other community violation"
];

exports.submitReport = onCall(async (request) => {
  const uid = requireVerified(request);
  const data = request.data || {};
  if (data.targetType === "chat") {
    throw new HttpsError("invalid-argument", "Chats cannot be reported. Block or delete the chat, or report the job.", { reason: "CHAT_REPORTS_REMOVED" });
  }
  const targetType = data.targetType === "job" ? "job" : "";
  if (!targetType) throw new HttpsError("invalid-argument", "Say what you are reporting.");
  const jobId = cleanId(data.jobId, "job");
  const applicantId = null;
  const category = typeof data.category === "string" ? data.category : "";
  if (!REPORT_CATEGORIES.includes(category)) {
    throw new HttpsError("invalid-argument", "Choose a reason for the report.");
  }
  const details = cleanString(data.details, 1001);
  if (details.length > 1000) {
    throw new HttpsError("invalid-argument", "Details can be at most 1000 characters.");
  }

  const db = getFirestore();
  const reportId = `${uid}_${targetType}_${jobId}${applicantId ? `_${applicantId}` : ""}`;
  const reportRef = db.collection("reports").doc(reportId);

  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    const existing = await transaction.get(reportRef);
    const jobSnapshot = await transaction.get(db.collection("jobs").doc(jobId));
    if (!jobSnapshot.exists || jobSnapshot.data().removed) {
      throw new HttpsError("not-found", "This job no longer exists.");
    }
    const job = jobSnapshot.data();
    if (job.posterId === uid) throw new HttpsError("invalid-argument", "You cannot report your own job.");
    const reportedUserId = job.posterId;
    const reported = await readProfile(transaction, db, reportedUserId);

    if (existing.exists && existing.data().status === "open") {
      return { success: true, alreadyReported: true, reportId };
    }

    const now = Date.now();
    // The earlier, closed report is kept under its own ID with staff's outcome and note.
    if (existing.exists) {
      const archiveId = `${reportId}_${millis(existing.data().createdAt) || now}`;
      transaction.set(db.collection("reports").doc(archiveId), { ...existing.data(), id: archiveId });
    }
    transaction.set(reportRef, {
      id: reportId,
      targetType,
      jobId,
      applicantId,
      jobTitle: job.title || "",
      reporterId: uid,
      reporterName: profile.displayName || "",
      reportedUserId,
      reportedName: reported.displayName || "",
      category,
      details,
      status: "open",
      submittedAt: millis(existing.data()?.submittedAt) || millis(existing.data()?.createdAt) || now,
      createdAt: Number(existing.data()?.createdAt) || now,
      updatedAt: now
    });
    return { success: true, alreadyReported: false, reportId };
  });
});

const publicReport = data => ({
  id: data.id,
  targetType: data.targetType,
  jobId: data.jobId,
  applicantId: data.applicantId || null,
  jobTitle: data.jobTitle || "",
  reporterId: data.reporterId,
  reporterName: data.reporterName || "",
  reportedUserId: data.reportedUserId,
  reportedName: data.reportedName || "",
  category: data.category,
  details: data.details || "",
  status: data.status,
  outcome: data.outcome || null,
  note: data.note || "",
  resolvedBy: data.resolvedBy || null,
  resolvedAt: Number(data.resolvedAt) || null,
  createdAt: Number(data.createdAt) || 0
});

// Page unresolved work independently of history so new closed records cannot hide it.
async function staffQueuePage(collectionName, pendingStatus, historyStatuses, cursor) {
  const collection = getFirestore().collection(collectionName);
  const read = async (phase, statuses) => {
    if (cursor && cursor[phase] === null) return { docs: [], next: null };
    let query = collection.where('status', 'in', statuses).orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
    const after = cursor?.[phase];
    if (after) {
      if (!Number.isFinite(after.at) || typeof after.id !== 'string' || !after.id || after.id.includes('/')) {
        throw new HttpsError('invalid-argument', 'Invalid queue cursor.');
      }
      query = query.startAfter(after.at, after.id);
    }
    const snapshot = await query.limit(51).get();
    const docs = snapshot.docs.slice(0, 50);
    const last = docs.at(-1);
    return { docs, next: snapshot.docs.length > 50 ? { at: Number(last.data().createdAt), id: last.id } : null };
  };
  const [pending, history] = await Promise.all([read('pending', [pendingStatus]), read('history', historyStatuses)]);
  return {
    docs: [...pending.docs, ...history.docs],
    nextCursor: pending.next || history.next ? { pending: pending.next, history: history.next } : null
  };
}

// Staff: open reports plus history, both paged independently.
exports.getReports = onCall(async (request) => {
  await requireStaff(request);
  const snapshot = await staffQueuePage('reports', 'open', ['closed'], request.data?.cursor);
  const reports = snapshot.docs.map(doc => publicReport(doc.data()))
    .sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.createdAt - a.createdAt);
  return { success: true, reports, nextCursor: snapshot.nextCursor };
});

// Staff: the reported job, as it is now.
exports.getReportedJob = onCall(async (request) => {
  await requireStaff(request);
  const reportId = cleanId(request.data?.reportId, "report");
  const db = getFirestore();
  const reportSnapshot = await db.collection("reports").doc(reportId).get();
  if (!reportSnapshot.exists) throw new HttpsError("not-found", "This report could not be found.");
  const report = reportSnapshot.data();
  const jobSnapshot = await db.collection("jobs").doc(report.jobId).get();
  if (!jobSnapshot.exists || jobExpired(jobSnapshot.data())) return { success: true, job: null };
  const j = jobSnapshot.data();
  return {
    success: true,
    job: {
      id: jobSnapshot.id, title: j.title || "", description: j.description || "", template: j.template || "",
      location: j.location || "", pay: j.pay || "", skills: Array.isArray(j.skills) ? j.skills : [],
      posterId: j.posterId || null, posterName: j.posterName || "", groupId: j.groupId || null,
      onBehalf: j.onBehalf || null, attachment: j.attachment ? { name: j.attachment.name || "", url: j.attachment.url || "" } : null,
      createdAt: Number(j.createdAt) || 0, closed: j.closed === true, removed: j.removed === true
    }
  };
});

// Staff close a report. { reportId, note, chatAction: "read_only" | "leave",
//   jobAction: "keep" | "remove", removeReason }
exports.resolveReport = onCall(async (request) => {
  const actor = await requireStaff(request);
  const data = request.data || {};
  const reportId = cleanId(data.reportId, "report");
  const note = cleanString(data.note, 501);
  if (note.length < 3 || note.length > 500) {
    throw new HttpsError("invalid-argument", "Write a note of 3 to 500 characters.");
  }
  const db = getFirestore();
  const reportRef = db.collection("reports").doc(reportId);
  const preview = await reportRef.get();
  if (!preview.exists) throw new HttpsError("not-found", "This report could not be found.");
  const report = preview.data();
  if (report.status !== "open") throw new HttpsError("failed-precondition", "This report is already closed.");

  let outcome;
  if (report.targetType === "job") {
    const jobAction = data.jobAction === "remove" ? "remove" : data.jobAction === "keep" ? "keep" : "";
    if (!jobAction) throw new HttpsError("invalid-argument", "Choose to keep or remove the job.");
    if (jobAction === "remove") {
      const removeReason = cleanString(data.removeReason, 200);
      if (!removeReason) throw new HttpsError("invalid-argument", "A reason is required to remove the job.");
      const jobPreview = await db.collection("jobs").doc(report.jobId).get();
      if (jobPreview.exists && !jobPreview.data().removed) {
        await removeJobNow(db, {
          jobId: report.jobId, uid: actor.uid, byStaff: true, actor, reason: removeReason, preview: jobPreview
        });
      }
      outcome = "job_removed";
    } else {
      outcome = "no_action";
    }
  } else {
    const chatAction = data.chatAction === "read_only" ? "read_only" : data.chatAction === "leave" ? "leave" : "";
    if (!chatAction) throw new HttpsError("invalid-argument", "Choose to make the chat read-only or leave it.");
    outcome = chatAction === "read_only" ? "chat_closed" : "no_action";
  }

  const OUTCOME_TEXT = {
    job_removed: "the job was removed",
    chat_closed: "the conversation was closed",
    no_action: "no action was needed"
  };

  await db.runTransaction(async (transaction) => {
    const fresh = await transaction.get(reportRef);
    // Removing the job deletes its reports (owner rule) and tells their reporters, so here only
    // the staff action is recorded.
    if (!fresh.exists && outcome === "job_removed") {
      await writeAudit(transaction, { actor, action: "resolveReport", targetType: "report", targetId: reportId,
        detail: { outcome, note, jobId: report.jobId, applicantId: report.applicantId || null } });
      return;
    }
    if (!fresh.exists || fresh.data().status !== "open") throw new HttpsError("failed-precondition", "This report is already closed.");
    let applicationRef = null;
    let application = null;
    if (report.targetType === "chat") {
      applicationRef = db.collection("jobs").doc(report.jobId).collection("applications").doc(report.applicantId);
      const applicationSnapshot = await transaction.get(applicationRef);
      application = applicationSnapshot.exists ? applicationSnapshot.data() : null;
    }

    const now = Date.now();
    if (applicationRef && application) {
      const changes = { openReports: Math.max(0, (Number(application.openReports) || 0) - 1) };
      if (outcome === "chat_closed") {
        Object.assign(changes, { chatClosedByStaff: true }, readOnlyChatFields(application, now));
      }
      transaction.update(applicationRef, changes);
    }
    transaction.update(reportRef, {
      status: "closed",
      outcome,
      note,
      resolvedBy: actor.uid,
      resolvedAt: now,
      updatedAt: now
    });
    notify(transaction, db, report.reporterId, {
      type: "report_resolved",
      title: "Your report was reviewed",
      message: `Thank you. We reviewed your report about ${report.jobTitle || "a job"}: ${OUTCOME_TEXT[outcome]}.`,
      jobId: report.jobId
    });
    await writeAudit(transaction, {
      actor,
      action: "resolveReport",
      targetType: "report",
      targetId: reportId,
      detail: { outcome, note, jobId: report.jobId, applicantId: report.applicantId || null }
    });
  });

  return { success: true, report: publicReport({ ...report, status: "closed", outcome, note, resolvedBy: actor.uid, resolvedAt: Date.now() }) };
});

// ── Trainings, step 1 (owner decisions, 19 Dec 2026) ─────────────────────────
// Users send training requests; staff approve (the training is published with the requester
// as trainer) or reject with a reason (the trainer is told). Staff can also post a training
// directly. Free trainings can be joined now; paid ones open with PhonePe in step 2.
// The trainer's name, email and mobile come from their account, never from the form.
const MAX_PENDING_TRAINING_REQUESTS = 5;
const TRAINING_FEE_MAX = 100000;

const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const isTime = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
// Milliseconds for a date (YYYY-MM-DD) and time (HH:MM) in India.
const indiaMs = (date, time) => Date.parse(`${date}T${time}:00+05:30`);

function cleanHttpsUrl(value, label, { required = false, linkedin = false } = {}) {
  const url = cleanString(value, 301);
  if (!url) {
    if (required) throw new HttpsError("invalid-argument", `${label} is required.`);
    return "";
  }
  let parsed;
  try { parsed = new URL(url); } catch (error) { parsed = null; }
  if (!parsed || parsed.protocol !== "https:" || url.length > 300) {
    throw new HttpsError("invalid-argument", `${label} must be a full https:// link.`);
  }
  if (linkedin && !/(^|\.)linkedin\.com$/i.test(parsed.hostname)) {
    throw new HttpsError("invalid-argument", "The LinkedIn profile must be a linkedin.com link.");
  }
  return url;
}

// Checks the course fields shared by requests and staff posts.
function cleanCourse(data, now = Date.now()) {
  let schedule;
  if (data.schedule !== undefined) {
    if (!Array.isArray(data.schedule) || !data.schedule.length || data.schedule.length > 366) {
      throw new HttpsError('invalid-argument', 'Add between 1 and 366 training dates.');
    }
    const seen = new Set();
    schedule = data.schedule.map(item => {
      const date = cleanString(item?.date, 11);
      const description = cleanString(item?.description, 5001);
      const assignment = cleanString(item?.assignment, 2001);
      const startTime = cleanString(item?.startTime, 6);
      const endTime = cleanString(item?.endTime, 6);
      if (!isDate(date) || seen.has(date)) throw new HttpsError('invalid-argument', 'Choose valid, unique training dates. Each date has one time slot.');
      if (!description || description.length > 5000 || assignment.length > 2000) {
        throw new HttpsError('invalid-argument', 'Each date needs a description (up to 5000 characters); assignments may contain up to 2000 characters.');
      }
      if (!isTime(startTime) || !isTime(endTime) || endTime <= startTime) {
        throw new HttpsError('invalid-argument', `Choose one valid start and end time for ${date}.`);
      }
      assertNoInviteLinks(description, assignment);
      seen.add(date);
      return { date, description, assignment, startTime, endTime };
    }).sort((a, b) => a.date.localeCompare(b.date));
    if (Buffer.byteLength(JSON.stringify(schedule), 'utf8') > 200000) {
      throw new HttpsError('invalid-argument', 'The schedule is too large. Shorten the descriptions or assignments.');
    }
    // Retain the existing summary/date fields for older screens and cleanup queries.
    data = { ...data,
      content: schedule.map(s => `${s.date}: ${s.description}`).join('\n').slice(0, 5000),
      startDate: schedule[0].date, endDate: schedule.at(-1).date,
      startTime: schedule[0].startTime, endTime: schedule.at(-1).endTime
    };
  }
  const title = cleanString(data.title, 121);
  if (title.length < 3 || title.length > 120) {
    throw new HttpsError("invalid-argument", "The course title must have 3 to 120 characters.");
  }
  const content = cleanString(data.content, 5001);
  if ((!schedule && content.length < 20) || content.length > 5000) {
    throw new HttpsError("invalid-argument", "Describe the course content in 20 to 5000 characters.");
  }
  const feeInr = Number(data.feeInr);
  if (!Number.isInteger(feeInr) || feeInr < 0 || feeInr > TRAINING_FEE_MAX) {
    throw new HttpsError("invalid-argument", `The fee must be a whole number of rupees from 0 to ${TRAINING_FEE_MAX}.`);
  }
  const startDate = cleanString(data.startDate, 11);
  const endDate = cleanString(data.endDate, 11);
  const startTime = cleanString(data.startTime, 5);
  const endTime = cleanString(data.endTime, 5);
  if (!isDate(startDate) || !isDate(endDate)) {
    throw new HttpsError("invalid-argument", "Choose a start date and an end date.");
  }
  if (!isTime(startTime) || !isTime(endTime) || (!schedule && endTime <= startTime)) {
    throw new HttpsError("invalid-argument", "Choose the session timing (the end time must be after the start time).");
  }
  if (endDate < startDate) {
    throw new HttpsError("invalid-argument", "The end date (last session) cannot be before the start date.");
  }
  if (indiaMs(endDate, '00:00') - indiaMs(startDate, '00:00') > 365 * DAY_MS) {
    throw new HttpsError('invalid-argument', 'A training can contain at most 366 daily sessions.');
  }
  if (indiaMs(startDate, "00:00") < startOfTodayIndia(now)) {
    throw new HttpsError("invalid-argument", "The start date cannot be in the past.");
  }
  const linkedinUrl = cleanHttpsUrl(data.linkedinUrl, "The LinkedIn profile", { linkedin: true, required: data.requireLinkedin });
  const demoUrl = cleanHttpsUrl(data.demoUrl, "The demo video link");
  assertNoInviteLinks(title, content, demoUrl);
  return { title, content, feeInr, startDate, endDate, startTime, endTime, linkedinUrl, demoUrl, ...(schedule ? { schedule } : {}) };
}

// A user asks to run a training.
exports.submitTrainingRequest = onCall(async (request) => {
  const uid = requireVerified(request);
  const db = getFirestore();
  const course = cleanCourse({ ...(request.data || {}), requireLinkedin: true });
  const ref = db.collection("trainingRequests").doc();
  const now = Date.now();
  const pendingQuery = db.collection("trainingRequests")
    .where("requesterId", "==", uid).where("status", "==", "pending").limit(MAX_PENDING_TRAINING_REQUESTS + 1);

  // The count and the new request happen together. The profile write makes two requests sent
  // at the same moment take turns, so neither can slip past the limit.
  const item = await db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    assertNotStaff(request, profile);
    const pending = await transaction.get(pendingQuery);
    if (pending.docs.length >= MAX_PENDING_TRAINING_REQUESTS) {
      throw new HttpsError("resource-exhausted",
        `You already have ${MAX_PENDING_TRAINING_REQUESTS} requests waiting. Please wait for staff to review them.`);
    }
    const created = {
    id: ref.id,
    requesterId: uid,
    // From the account, never from the form (owner decision).
    trainerName: profile.displayName || "",
    trainerEmail: profile.email || request.auth.token.email || "",
    trainerPhone: profile.phone || "",
    ...course,
    status: "pending",
    createdAt: now,
    updatedAt: now
    };
    transaction.create(ref, created);
    transaction.update(db.collection("users").doc(uid), { lastTrainingRequestAt: now });
    return created;
  });
  return { success: true, request: item };
});

const publicTrainingRequest = (data, { forStaff }) => {
  const item = {
    id: data.id,
    title: data.title,
    ...(Array.isArray(data.schedule) ? { schedule: data.schedule } : {}),
    linkedinUrl: data.linkedinUrl || "",
    demoUrl: data.demoUrl || "",
    content: data.content,
    feeInr: Number(data.feeInr) || 0,
    startDate: data.startDate,
    endDate: data.endDate,
    startTime: data.startTime,
    endTime: data.endTime,
    status: data.status,
    rejectReason: data.rejectReason || "",
    trainingId: data.trainingId || null,
    courseDeletedAt: millis(data.courseDeletedAt) || null,
    createdAt: Number(data.createdAt) || 0,
    decidedAt: Number(data.decidedAt) || null
  };
  if (forStaff) {
    Object.assign(item, {
      requesterId: data.requesterId,
      trainerName: data.trainerName || "",
      trainerEmail: data.trainerEmail || "",
      trainerPhone: data.trainerPhone || ""
    });
  }
  return item;
};

exports.getMyTrainingRequests = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const snapshot = await getFirestore().collection("trainingRequests")
    .where("requesterId", "==", uid).limit(100).get();
  const requests = snapshot.docs.map(doc => publicTrainingRequest(doc.data(), { forStaff: false }))
    .sort((a, b) => b.createdAt - a.createdAt);
  return { success: true, requests };
});

// Staff: pending requests and history are paged independently.
exports.getTrainingRequests = onCall(async (request) => {
  await requireStaff(request);
  const snapshot = await staffQueuePage('trainingRequests', 'pending', ['approved', 'rejected'], request.data?.cursor);
  const requests = snapshot.docs.map(doc => publicTrainingRequest(doc.data(), { forStaff: true }))
    .sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || b.createdAt - a.createdAt);
  return { success: true, requests, nextCursor: snapshot.nextCursor };
});

function newTraining(ref, course, { trainerId, trainerName, createdBy, requestId, now }) {
  return {
    id: ref.id,
    title: course.title,
    ...(course.schedule ? { schedule: course.schedule } : {}),
    summary: course.content.slice(0, 200),
    description: course.content,
    priceInr: course.feeInr,
    startDate: course.startDate,
    endDate: course.endDate,
    startTime: course.startTime,
    endTime: course.endTime,
    startAt: indiaMs(course.startDate, course.startTime),
    // End date = last session date; training cleanup uses the final session end time.
    endAt: indiaMs(course.endDate, course.endTime),
    demoUrl: course.demoUrl,
    trainer: { name: trainerName, linkedinUrl: course.linkedinUrl },
    trainerId: trainerId || null,
    requestId: requestId || null,
    status: "published",
    enrolledCount: 0,
    createdBy,
    createdAt: now,
    updatedAt: now
  };
}

// Staff approve (publishes the training) or reject (reason required) a request.
exports.decideTrainingRequest = onCall(async (request) => {
  const actor = await requireStaff(request);
  const data = request.data || {};
  const requestId = cleanId(data.requestId, "request");
  const decision = data.decision === "approve" ? "approve" : data.decision === "reject" ? "reject" : "";
  if (!decision) throw new HttpsError("invalid-argument", "Choose approve or reject.");
  const reason = cleanString(data.reason, 501);
  if (decision === "reject" && (reason.length < 3 || reason.length > 500)) {
    throw new HttpsError("invalid-argument", "Give the trainer a reason (3 to 500 characters).");
  }
  const sessionLink = decision === "approve" ? cleanHttpsUrl(data.sessionLink, "The session link") : "";

  const db = getFirestore();
  const requestRef = db.collection("trainingRequests").doc(requestId);
  const trainingRef = db.collection("trainings").doc();

  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(requestRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "This request could not be found.");
    const item = snapshot.data();
    if (item.status !== "pending") throw new HttpsError("failed-precondition", "This request was already decided.");
    const now = Date.now();
    let approvedChanges = [];

    if (decision === "approve") {
      // Staff approve from the New training form, filled in from the request; they may
      // correct the details there (the trainer's name always comes from the request).
      // Checked again here, so a request whose start date has passed cannot go live unchanged.
      const course = cleanCourse(data.course && typeof data.course === "object" ? data.course : item, now);
      const changed = ["title", "content", "feeInr", "startDate", "endDate", "startTime", "endTime", "linkedinUrl", "demoUrl", "schedule"]
        .filter(key => JSON.stringify(course[key] ?? '') !== JSON.stringify(item[key] ?? ''));
      approvedChanges = changed;
      const training = newTraining(trainingRef, course, {
        trainerId: item.requesterId, trainerName: item.trainerName, createdBy: actor.uid, requestId, now
      });
      transaction.create(trainingRef, training);
      if (sessionLink) {
        transaction.set(trainingRef.collection("private").doc("link"), { link: sessionLink, setBy: actor.uid, setAt: now });
      }
      transaction.update(requestRef, {
        status: "approved", trainingId: trainingRef.id, decidedAt: now, decidedBy: actor.uid, updatedAt: now
      });
      notify(transaction, db, item.requesterId, {
        type: "training_approved",
        title: "Training approved",
        message: `Your training ${course.title} was approved and is now listed.`,
        trainingId: trainingRef.id
      });
    } else {
      transaction.update(requestRef, {
        status: "rejected", rejectReason: reason, decidedAt: now, decidedBy: actor.uid, updatedAt: now
      });
      notify(transaction, db, item.requesterId, {
        type: "training_rejected",
        title: "Training request not approved",
        message: `Your training request ${item.title} was not approved. Reason: ${reason}`
      });
    }
    await writeAudit(transaction, {
      actor,
      action: decision === "approve" ? "approveTrainingRequest" : "rejectTrainingRequest",
      targetType: "trainingRequest",
      targetId: requestId,
      detail: decision === "approve" ? { trainingId: trainingRef.id, changed: approvedChanges.join(", ") } : { reason }
    });
    return { success: true, trainingId: decision === "approve" ? trainingRef.id : null };
  });
});

// Staff post a training directly (owner decision), with the trainer's name typed by staff.
exports.createTraining = onCall(async (request) => {
  const actor = await requireStaff(request);
  const data = request.data || {};
  const course = cleanCourse(data);
  const trainerName = cleanString(data.trainerName, 81);
  if (trainerName.length < 2 || trainerName.length > 80) {
    throw new HttpsError("invalid-argument", "Enter the trainer's name (2 to 80 characters).");
  }
  const sessionLink = cleanHttpsUrl(data.sessionLink, "The session link");
  const db = getFirestore();
  const ref = db.collection("trainings").doc();
  const now = Date.now();
  const training = newTraining(ref, course, { trainerId: null, trainerName, createdBy: actor.uid, now });
  await db.runTransaction(async (transaction) => {
    transaction.create(ref, training);
    if (sessionLink) transaction.set(ref.collection("private").doc("link"), { link: sessionLink, setBy: actor.uid, setAt: now });
    await writeAudit(transaction, { actor, action: "createTraining", targetType: "training", targetId: ref.id, detail: { title: training.title } });
  });
  return { success: true, training };
});

// Published trainings that have not ended, soonest first.
// Published trainings from one shared cache document (cost plan item 8): 1 read instead of up to
// 300, refreshed every 2 minutes by reading only trainings that changed.
const TRAININGS_FEED_SIZE = 300;
const TRAININGS_FEED_TTL_MS = 2 * 60 * 1000;
function trainingsFeed(db) {
  const trainings = db.collection("trainings");
  return readFeed(db, "trainings", {
    fullQuery: () => trainings.where("status", "==", "published"),
    changedQuery: since => trainings.where("updatedAt", ">", since),
    keep: training => training.status === "published" && !training.deleting,
    sortKey: training => -(Number(training.startAt) || 0),
    size: TRAININGS_FEED_SIZE,
    ttl: TRAININGS_FEED_TTL_MS
  });
}

exports.getTrainings = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const now = Date.now();
  const feed = await trainingsFeed(getFirestore());
  const trainings = feed.items.map(({ id, ...training }) => ({ id, ...training }))
    .filter(t => Number(t.endAt) >= now)
    .sort((a, b) => (Number(a.startAt) || 0) - (Number(b.startAt) || 0));
  return { success: true, trainings };
});

// Join a free training (paid trainings open with PhonePe in step 2).
exports.joinTraining = onCall(async (request) => {
  const uid = requireVerified(request);
  const trainingId = cleanId(request.data?.trainingId, "training");
  const db = getFirestore();
  const trainingRef = db.collection("trainings").doc(trainingId);
  const enrollmentRef = trainingRef.collection("enrollments").doc(uid);

  return db.runTransaction(async (transaction) => {
    const profile = await loadActiveProfile(uid, transaction);
    assertNotStaff(request, profile);
    const snapshot = await transaction.get(trainingRef);
    const existing = await transaction.get(enrollmentRef);
    if (!snapshot.exists || snapshot.data().status !== "published") {
      throw new HttpsError("not-found", "This training is not available.");
    }
    const training = snapshot.data();
    if (training.trainerId === uid) throw new HttpsError("failed-precondition", "You cannot join your own training.");
    if (Number(training.endAt) < Date.now()) throw new HttpsError("failed-precondition", "This training has ended.");
    if (existing.exists) return { success: true, alreadyJoined: true };
    if (Number(training.priceInr) > 0) {
      throw new HttpsError("failed-precondition", "Payments for paid trainings open soon.", { reason: "PAYMENT_SOON" });
    }
    const now = Date.now();
    transaction.create(enrollmentRef, {
      uid,
      trainingId,
      name: profile.displayName || "",
      status: "joined",
      amountInr: 0,
      joinedAt: now
    });
    transaction.update(trainingRef, { enrolledCount: FieldValue.increment(1), updatedAt: now });
    return { success: true, alreadyJoined: false };
  });
});

// My Learning: trainings I joined (newest first), and whether a session link is ready.
exports.getMyLearning = onCall(async (request) => {
  const uid = requireVerified(request);
  await loadActiveProfile(uid);
  const db = getFirestore();
  const enrollments = await db.collectionGroup("enrollments").where("uid", "==", uid).limit(200).get();
  // Current trainings come from the shared trainings cache (no read per training); finished ones
  // are shown from learningHistory below.
  const published = new Map((await trainingsFeed(db)).items.map(training => [training.id, training]));
  const items = enrollments.docs.map(doc => {
    const enrollment = doc.data(), training = published.get(enrollment.trainingId);
    if (!training) return null;
    return { training, status: enrollment.status, joinedAt: Number(enrollment.joinedAt) || 0 };
  });
  // Finished trainings: a short record shown under "Completed" (kept, no age limit).
  const history = await db.collection("users").doc(uid).collection("learningHistory").limit(500).get();
  const completed = history.docs.map(doc => ({ ...doc.data(), completedAt: millis(doc.data().completedAt) || millis(doc.createTime) })).sort((a, b) => (Number(b.completedAt) || 0) - (Number(a.completedAt) || 0));
  return { success: true, items: items.filter(Boolean).sort((a, b) => b.joinedAt - a.joinedAt), completed };
});

// The private session link: for people who joined, the trainer, and staff.
exports.getTrainingLink = onCall(async (request) => {
  const uid = requireVerified(request);
  const profile = await loadActiveProfile(uid);
  const trainingId = cleanId(request.data?.trainingId, "training");
  const db = getFirestore();
  const trainingRef = db.collection("trainings").doc(trainingId);
  const [trainingSnapshot, enrollment, linkSnapshot] = await Promise.all([
    trainingRef.get(), trainingRef.collection("enrollments").doc(uid).get(), trainingRef.collection("private").doc("link").get()
  ]);
  if (!trainingSnapshot.exists) throw new HttpsError("not-found", "This training could not be found.");
  if (trainingSnapshot.data().deleting || millis(trainingSnapshot.data().endAt) <= Date.now()) throw new HttpsError("failed-precondition", "This training has ended.");
  const allowed = isStaffCaller(request, profile) || trainingSnapshot.data().trainerId === uid ||
    (enrollment.exists && ["joined", "paid"].includes(enrollment.data().status));
  if (!allowed) throw new HttpsError("permission-denied", "Join the training to see its session link.");
  if (!linkSnapshot.exists || !linkSnapshot.data().link) {
    return { success: true, link: null };
  }
  return { success: true, link: linkSnapshot.data().link };
});

// Staff set or change the private session link (owner decision: staff fill it in).
exports.setTrainingLink = onCall(async (request) => {
  const actor = await requireStaff(request);
  const trainingId = cleanId(request.data?.trainingId, "training");
  const link = cleanHttpsUrl(request.data?.link, "The session link", { required: true });
  const db = getFirestore();
  const trainingRef = db.collection("trainings").doc(trainingId);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(trainingRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "This training could not be found.");
    if (snapshot.data().deleting || millis(snapshot.data().endAt) <= Date.now()) throw new HttpsError("failed-precondition", "This training has ended.");
    transaction.set(trainingRef.collection("private").doc("link"), { link, setBy: actor.uid, setAt: Date.now() });
    await writeAudit(transaction, { actor, action: "setTrainingLink", targetType: "training", targetId: trainingId, detail: {} });
  });
  return { success: true };
});


// ── Daily clean-up (owner decisions, 19 Dec 2026) ────────────────────────────
// Runs every day at 03:00 India time. Each step handles a limited number of items per run;
// anything left over is picked up the next day.
// All routine content and upload retention runs once daily at 03:00 IST.
// Expiry is determined from source records, independently of retry checkpoints.
const ORPHAN_FILE_GRACE_MS = DAY_MS;
const RECENT_UPLOAD_MS = 3 * DAY_MS;
// The nightly run stops starting new work after 7.5 minutes (the platform limit is 9).
const CLEANUP_BUDGET_MS = 7.5 * 60 * 1000;
const SYSTEM_ACTOR = { uid: "system", role: "system", email: "" };

// Deletes documents in batches of at most 400 writes.
async function deleteRefs(db, refs) {
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    refs.slice(i, i + 400).forEach(ref => batch.delete(ref));
    await batch.commit();
  }
}

async function deleteExpiredJobs(db, now, summary, { deep = true } = {}) {
  // Jobs are removed after 60 days without activity (owner rule, 1 Jan 2027). Backend clean-up
  // tells nobody (owner rule): removeJobNow with "auto" sends no notices. Older records get
  // expiresAt brought up to their latest activity.
  const seen = new Set();
  const due = documents(db.collection('jobs').where('expiresAt', '<', now + 1).orderBy('expiresAt', 'asc'));
  // Daily: only jobs whose stored deadline has passed. Monthly: also every job (older records).
  for (const source of deep ? [due, all(db.collection('jobs'))] : [due]) for await (const doc of source) {
    if (seen.has(doc.id)) continue;
    seen.add(doc.id);
    const data = doc.data();
    if (data.removed) continue;
    const evidence = [firstPublication(data), millis(doc.createTime)].filter(at => at > 0);
    const first = evidence.length ? Math.min(...evidence) : 0;
    const expiry = jobDeadline({ ...data, firstPostedAt: data.firstPostedAt || first }) || (first ? first + JOB_QUIET_MS : 0);
    await attempt(summary, doc.ref.path, expiry, async () => {
      if (expiry <= now) {
        // recheckExpiry: inside the removal transaction, activity after the scan keeps the job.
        const removed = await removeJobNow(db, { jobId: doc.id, uid: 'system', auto: { recheckExpiry: true }, reason: 'Removed after 60 days without activity.' });
        if (removed) summary.jobsRemoved++;
      } else if (data.firstPostedAt !== first || data.expiresAt !== expiry) {
        await db.runTransaction(async tx => {
          const current = await tx.get(doc.ref);
          if (current.exists && !current.data().removed) tx.update(doc.ref, { firstPostedAt: first, expiresAt: jobDeadline({ ...current.data(), firstPostedAt: first }) });
        });
      }
    });
  }
}

async function deleteRemovedJobs(db, now, summary) {
  // Finish interrupted UI deletions with their original notification checkpoints.
  for await (const task of all(db.collection('jobDeletions'))) {
    if (await attempt(summary, task.ref.path, millis(task.data().createdAt), () => jobLifecycle.runDeletion(db, task.id))) summary.jobsDeleted++;

  }
  const query = db.collection('jobs').where('removed', '==', true);
  for await (const doc of all(query)) {

    if (!doc.data().removed) continue;
    if (await attempt(summary, doc.ref.path, millis(doc.data().removedAt), () => removeJobNow(db, { jobId: doc.id, uid: 'system', auto: {} }))) summary.jobsDeleted++;
  }
}

// When a training really ended: its stored endAt, else the last scheduled date's end time, else
// endDate + endTime (all India time). 0 = unknown: such a training is never cleaned up by guess.
function trainingEndAt(training) {
  const stored = millis(training.endAt);
  if (stored) return stored;
  const schedule = Array.isArray(training.schedule) ? training.schedule.filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s?.date || '')) : [];
  const last = schedule.sort((a, b) => a.date.localeCompare(b.date)).at(-1);
  const date = last?.date || training.endDate, time = last?.endTime || training.endTime || '23:59';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(time)) return 0;
  const at = Date.parse(`${date}T${time === '24:00' ? '23:59' : time}:00+05:30`);
  return Number.isFinite(at) ? at : 0;
}

// Owner rule (1 Jan 2027): after the last session a training keeps only its title, a short
// description, its first and last date, who enrolled and its payments. Everything else (full
// content, daily schedule, session link, links) is deleted. Backend clean-up: nobody is told.
const TRAINING_SUMMARY_CHARS = 300;
async function deleteEndedTrainings(db, now, summary, { deep = true } = {}) {
  // Daily: published trainings only (finished ones are 'completed' and skipped). Monthly: all.
  for await (const doc of all(deep ? db.collection('trainings') : db.collection('trainings').where('status', '==', 'published'))) {
    const training = doc.data();
    if (training.status === 'completed') continue;
    const endAt = trainingEndAt(training);
    if (!endAt) {   // never delete on a guess; staff can fix the dates
      console.warn(JSON.stringify({ severity: 'WARNING', event: 'training_without_end', path: doc.ref.path }));
      continue;
    }
    if (endAt > now) continue;
    await attempt(summary, doc.ref.path, endAt, async () => {
      const exists = await db.runTransaction(async tx => {
        const current = await tx.get(doc.ref);
        if (!current.exists || current.data().status === 'completed') return false;
        tx.update(doc.ref, { deleting: true });
        return true;
      });
      if (!exists) return;
      // Payments stay under the training and are also copied to paymentRecords; approved
      // requests drop their duplicate course content.
      await preserveTrainingRecords(db, doc.ref, training.requestId);
      for await (const enrollment of all(doc.ref.collection('enrollments'))) {
        const e = enrollment.data(), uid = e.uid || enrollment.id;
        if (!['joined', 'paid'].includes(e.status)) continue;
        await db.runTransaction(async tx => {
          const owner = await tx.get(db.collection('users').doc(uid));
          if (!owner.exists || owner.data().status === 'deleting') return;
          tx.set(db.collection('users').doc(uid).collection('learningHistory').doc(doc.id), {
            trainingId: doc.id, title: training.title || '', trainerName: training.trainer?.name || '',
            startDate: training.startDate || '', endDate: training.endDate || '', completedAt: endAt
          });
        });
      }
      // The private session link and any other sub-records go; enrollments and payments stay.
      const subs = typeof doc.ref.listCollections === 'function' ? await doc.ref.listCollections() : [doc.ref.collection('private')];
      for (const sub of subs) {
        if (!['enrollments', 'payments'].includes(sub.id)) await db.recursiveDelete(sub);
      }
      const text = String(training.content || training.schedule?.[0]?.description || '').trim();
      await doc.ref.set({
        id: doc.id, status: 'completed', title: training.title || '',
        shortDescription: text.length > TRAINING_SUMMARY_CHARS ? `${text.slice(0, TRAINING_SUMMARY_CHARS - 1)}…` : text,
        startDate: training.startDate || '', endDate: training.endDate || '',
        startAt: millis(training.startAt) || null, endAt,
        feeInr: Number(training.feeInr) || 0, enrolledCount: Number(training.enrolledCount) || 0,
        trainerId: training.trainerId || null, trainer: training.trainer?.name ? { name: training.trainer.name } : null,
        ...(training.trainerAccountDeleted ? { trainerAccountDeleted: true } : {}),
        requestId: training.requestId || null, createdAt: training.createdAt || null,
        completedAt: endAt, contentDeletedAt: now, updatedAt: now
      });
      summary.trainingsDeleted++;
    });
  }
}

// List each upload area in pages and retain the cursor between runs.
const ORPHAN_PAGE_SIZE = 500;
async function deleteOrphanAttachments(db, now, summary, { deep = true } = {}) {
  const bucket = getStorage().bucket(STORAGE_BUCKET);
  const stateRef = db.collection("system").doc("orphanFilesCleanup");
  const state = await stateRef.get();
  const tokens = { ...(state.exists ? state.data().pageTokens || {} : {}) };
  for (const area of ["drive", "jobFiles", "groupIcons"]) {
    // Each area continues where the last run stopped. One area failing (for example a
    // Storage listing error) is recorded and the other areas still run.
    let pageToken = tokens[area] || undefined;
    try {
      for (;;) {
        if (outOfTime()) break;   // keep pageToken: the next run resumes here
        const list = token => bucket.getFiles({
          prefix: `${area}/`, maxResults: ORPHAN_PAGE_SIZE, pageToken: token, autoPaginate: false
        });
        const [files, nextQuery] = await list(pageToken).catch(error => {
          if (!pageToken) throw error;
          pageToken = undefined;   // an expired saved position starts the area again
          return list(undefined);
        });
        await deleteOrphansIn(db, now, summary, files, { deep });
        pageToken = nextQuery?.pageToken || undefined;
        if (!pageToken) break;
      }
    } catch (error) {
      console.error(`Could not list ${area} uploads:`, error);
      summary.failed.push(`attachments/${area}`);
    }
    tokens[area] = pageToken || null;
  }
  await stateRef.set({ pageTokens: tokens, orphanCheckedAt: now, processingCreatedAt: millis(state.data()?.processingCreatedAt) || millis(state.createTime) || now }, { merge: true });
}

// Keep registered drive files even when they have never been attached to an application.
async function uploadHasReference(db, name) {
  const parts = name.split("/");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return true;
  const [area, owner, id] = parts;
  if (area === "drive") {
    const file = await db.collection("driveFiles").doc(owner).collection("files").doc(id).get();
    if (file.exists) return true;
    const applications = await db.collectionGroup("applications").where("fileId", "==", id).limit(1).get();
    return applications.docs.length > 0;
  }
  if (area === "jobFiles") {
    const job = await db.collection("jobs").doc(`${owner}_${id}`).get();
    if (job.exists && job.data().attachment?.path === name) return true;
    const jobs = await db.collection("jobs").where("attachment.path", "==", name).limit(1).get();
    return jobs.docs.length > 0;
  }
  if (area === "groupIcons") {
    const group = await db.collection("groups").doc(owner).get();
    if (!group.exists) return false;
    const data = group.data();
    return data.iconPath === name || Boolean(data.iconUrl && (
      data.iconUrl.includes(encodeURIComponent(name)) || data.iconUrl.includes(name)
    ));
  }
  return true;
}

async function deleteOrphansIn(db, now, summary, files, { deep = true } = {}) {
  for (const file of files) {
    if (outOfTime()) return;
    const created = Date.parse(file.metadata?.timeCreated || "") || 0;
    if (!created || now - created < ORPHAN_FILE_GRACE_MS) continue;
    // Daily: check only uploads from the last few days (abandoned uploads are caught the day
    // after). Listing is cheap; the per-file lookups are what cost reads. Monthly: every file.
    if (!deep && now - created > RECENT_UPLOAD_MS) continue;
    try {
      if (await uploadHasReference(db, file.name)) continue;
      const options = file.metadata?.generation ? { ifGenerationMatch: file.metadata.generation } : {};
      await getStorage().bucket(STORAGE_BUCKET).file(file.name).delete(options);
      summary.filesDeleted++;
    } catch (error) {
      console.error("Could not check or remove an orphan upload:", file.name, error);
      summary.failed?.push(file.name);
    }
  }
}

// Remove abandoned Drive metadata only when its backing upload is gone and no application uses it.
async function deleteOrphanFileDocuments(db, now, summary, { deep = true } = {}) {
  // Daily: only Drive records already marked for deletion (retrying interrupted deletes).
  if (!deep) {
    for await (const doc of all(db.collectionGroup("files").where("deleting", "==", true))) {
      const match = doc.ref.path.match(/^driveFiles\/([^/]+)\/files\/([^/]+)$/);
      if (match) await attempt(summary, doc.ref.path, millis(doc.data().deletionRequestedAt), () => purgeDriveFile(db, STORAGE_BUCKET, match[1], match[2]));
    }
    return;
  }
  const stateRef = db.collection("system").doc("orphanFileDocumentsCleanup");
  const state = await stateRef.get();
  const previousPath = state.exists ? state.data().lastPath : null;
  let cursor = previousPath ? db.doc(previousPath) : null;
  const bucket = getStorage().bucket(STORAGE_BUCKET);
  for (;;) {
    if (outOfTime()) break;   // keep the cursor: the next run resumes here
    let query = db.collectionGroup("files").orderBy(FieldPath.documentId()).limit(ORPHAN_PAGE_SIZE);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    for (const doc of snapshot.docs) {
      const match = doc.ref.path.match(/^driveFiles\/([^/]+)\/files\/([^/]+)$/);
      if (!match) continue;
      const data = doc.data();
      const created = millis(data.createdAt) || millis(doc.createTime);
      if (data.deleting === true) {
        await attempt(summary, doc.ref.path, millis(data.deletionRequestedAt), () => purgeDriveFile(db, STORAGE_BUCKET, match[1], match[2]));
        continue;
      }
      if (!created || now - created < ORPHAN_FILE_GRACE_MS) continue;
      const [, uid, id] = match;
      try {
        const [exists] = await bucket.file(`drive/${uid}/${id}`).exists();
        if (exists) continue;
        await db.runTransaction(async tx => {
          const fresh = await tx.get(doc.ref);
          if (fresh.exists) tx.update(doc.ref, { deleting: true, deletionRequestedAt: millis(fresh.data().deletionRequestedAt) || now });
        });
        await purgeDriveFile(db, STORAGE_BUCKET, uid, id);
        summary.documentsDeleted++;
      } catch (error) {
        console.error("Could not check or remove orphan file document:", doc.ref.path, error);
        summary.failed.push(doc.ref.path);
      }
    }
    if (snapshot.docs.length < ORPHAN_PAGE_SIZE) { cursor = null; break; }
    cursor = snapshot.docs[snapshot.docs.length - 1].ref;
  }
  await stateRef.set({ lastPath: cursor?.path || null, processingCreatedAt: millis(state.data()?.processingCreatedAt) || millis(state.createTime) || now }, { merge: true });
}

// ── Delete account (owner decisions, 19 Dec 2026) ────────────────────────────
// A user types DELETE. The account is locked for 7 days (signed out everywhere); signing in
// again during that time offers to keep it. After 7 days the daily clean-up deletes it.
// Staff accounts cannot be deleted this way. Signing up again later with the same email
// starts fresh (30 welcome coins again; owner decision).
// If the person is the trainer of a training that has not ended, admins and super-admins
// are told (when deletion is asked for, cancelled, and done) and take the training over.
const ACCOUNT_DELETE_DAYS = 7;
const DELETED_NAME = "Deleted user";

const indiaDate = ms => new Date(ms).toLocaleDateString("en-IN",
  { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

async function notifyStaffAboutTrainer(db, uid, name, kind, { now, deleteAfter }) {
  const trainings = (await db.collection("trainings").where("trainerId", "==", uid).get()).docs
    .map(doc => doc.data()).filter(t => (Number(t.endAt) || 0) >= now);
  if (!trainings.length) return 0;
  const staff = [];
  for (const role of STAFF_ROLES) {
    const snapshot = await db.collection("users").where("role", "==", role).get();
    snapshot.docs.forEach(doc => { if ((doc.data().status || "active") === "active") staff.push(doc.id); });
  }
  const batch = db.batch();
  for (const training of trainings) {
    const title = training.title || "a training";
    const message = {
      requested: `Trainer ${name} asked to delete their account (it will be deleted on ${indiaDate(deleteAfter)}). ` +
        `Their training ${title} has not ended; staff will need to take it over.`,
      cancelled: `Trainer ${name} decided to keep their account. Their training ${title} is no longer affected.`,
      deleted: `Trainer ${name}'s account was deleted. Their training ${title} has not ended; please take it over.`
    }[kind];
    for (const staffId of staff) {
      notify(batch, db, staffId, { type: "trainer_account_deletion", title: "Trainer account deletion", message, trainingId: training.id });
    }
  }
  await batch.commit();
  return trainings.length;
}

exports.requestAccountDeletion = onCall(async (request) => {
  const uid = requireSignedIn(request);
  if (cleanString(request.data?.confirm, 10) !== 'DELETE') throw new HttpsError('invalid-argument', 'Type DELETE to confirm.');
  const db = getFirestore(), ref = db.collection('users').doc(uid), now = Date.now();
  const result = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const pending = snapshot.exists && snapshot.data().status === 'deletion_pending';
    const profile = pending ? snapshot.data() : await loadActiveProfile(uid, transaction, { allowIncomplete: true });
    assertNotStaff(request, profile);
    if (pending) return { profile, deleteAfter: profile.deleteAfter, requested: false };
    const deleteAfter = now + ACCOUNT_DELETE_DAYS * DAY_MS;
    transaction.update(ref, { status: 'deletion_pending', deletionRequestedAt: now, deleteAfter, updatedAt: now, jobClosurePending: true });
    return { profile, deleteAfter, requested: true };
  });
  await jobLifecycle.posterWaiting(db, uid, true);
  if (result.requested) await notifyStaffAboutTrainer(db, uid, result.profile.displayName || 'A trainer', 'requested', { now, deleteAfter: result.deleteAfter });
  // Signed out on every device; signing in again offers to keep the account.
  await getAuth().revokeRefreshTokens(uid).catch(() => {});
  return { success: true, deleteAfter: result.deleteAfter };
});

// Keeps the account. Deliberately does not use loadActiveProfile (which refuses locked accounts).
exports.cancelAccountDeletion = onCall(async (request) => {
  const uid = requireSignedIn(request);
  // An account that staff disabled cannot undo its deletion with a token it still holds.
  const authUser = await getAuth().getUser(uid).catch(() => null);
  if (!authUser || authUser.disabled) {
    throw new HttpsError("permission-denied", "This account is disabled.", { reason: "ACCOUNT_DISABLED" });
  }
  const db = getFirestore();
  const ref = db.collection("users").doc(uid);
  const now = Date.now();
  const result = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new HttpsError("not-found", "This account was already deleted.");
    const profile = snapshot.data();
    if (profile.status === "deleting") {
      throw new HttpsError("failed-precondition", "Account deletion has already started and cannot be cancelled.");
    }
    if (profile.status !== "deletion_pending") return { cancelled: false, profile };
    transaction.update(ref, { status: "active", deletionRequestedAt: null, deleteAfter: null, deletionCancelledAt: now, updatedAt: now, jobClosurePending: true });
    return { cancelled: true, profile };
  });
  await jobLifecycle.posterWaiting(db, uid, false);
  if (result.cancelled) {
    await notifyStaffAboutTrainer(db, uid, result.profile.displayName || "A trainer", "cancelled", { now });
  }
  return { success: true, cancelled: result.cancelled };
});

async function deleteAccountData(db, uid, profile, now) {
  const userRef = db.collection("users").doc(uid);
  const lease = crypto.randomUUID();
  await db.runTransaction(async transaction => {
    const fresh = await transaction.get(userRef);
    if (fresh.exists && Number(fresh.data().deletionLeaseUntil) > now) {
      throw new HttpsError("aborted", "Account deletion is already running. Please try again later.");
    }
    transaction.set(userRef, {
      status: "deleting", deleteAfter: Math.min(millis(fresh.data()?.deleteAfter) || now - 1, now - 1),
      deletionLease: lease, deletionLeaseUntil: now + 15 * 60 * 1000
    }, { merge: true });
    // Retain a minimal tombstone so an unexpired token cannot recreate the profile.
    transaction.set(db.collection('accountDeletions').doc(uid), { status: 'deleting', updatedAt: now });
  });
  try {
    const bucket = getStorage().bucket(STORAGE_BUCKET);
    const name = profile.displayName || "A trainer";
    const counts = { jobsRemoved: 0, applicationsWithdrawn: 0, files: 0 };

    // Permanently delete their jobs and related data without cleanup notifications.
    const jobs = await db.collection("jobs").where("posterId", "==", uid).get();
    for (const doc of jobs.docs) {
      const removed = await removeJobNow(db, {
        jobId: doc.id, uid: "system", byStaff: false, actor: null,
        reason: "The poster deleted their account", preview: doc, auto: {}
      });
      if (removed) counts.jobsRemoved++;
    }

    // Their applications: open ones are withdrawn (posters are told), their name and resume are
    // taken off every application; withdrawn applications and their chats get the 5-day countdown.
    const applications = await db.collectionGroup("applications").where("applicantId", "==", uid).get();
    for (const doc of applications.docs) {
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(doc.ref);
        if (!snapshot.exists) return;
        const application = snapshot.data();
        const jobRef = db.collection("jobs").doc(application.jobId);
        const jobSnapshot = await transaction.get(jobRef);
        const release = await prepareRelease(transaction, jobRef, uid, now);
        const changes = { applicantName: DELETED_NAME, fileId: null, resumeName: "", applicantDeleted: true };
        if (application.status === "applied" || application.status === "accepted") {
          release();
          Object.assign(changes, { status: "withdrawn", withdrawnAt: now, ...readOnlyChatFields(application, now, true) });
          if (jobSnapshot.exists) {
            const job = jobSnapshot.data();
            const jobChanges = { updatedAt: now };
            if (application.status === "accepted") jobChanges.spotsFilled = Math.max(0, (Number(job.spotsFilled) || 0) - 1);
            transaction.update(jobRef, jobChanges);
            if (!job.removed) {
              notify(transaction, db, job.posterId, {
                type: "application_withdrawn",
                title: "Application withdrawn",
                message: `An applicant for ${job.title || "your job"} deleted their account, so their application was withdrawn.`,
                jobId: application.jobId,
                applicationId: doc.id
              });
            }
          }
          counts.applicationsWithdrawn++;
        }
        transaction.update(doc.ref, changes);
      });
    }

    // Files: resume drive and job attachments.
    for (const prefix of [`drive/${uid}/`, `jobFiles/${uid}/`]) {
      const [files] = await bucket.getFiles({ prefix });
      for (const file of files) {
        await bucket.file(file.name).delete({ ignoreNotFound: true });
        counts.files++;
      }
    }

    // Trainings they teach that have not ended: staff are told and take over.
    await notifyStaffAboutTrainer(db, uid, name, "deleted", { now });
    const taught = await db.collection("trainings").where("trainerId", "==", uid).get();
    for (const doc of taught.docs) {
      await doc.ref.update({ trainerId: null, trainerAccountDeleted: true, updatedAt: now });
    }

    // Trainings they joined.
    const enrollments = await db.collectionGroup("enrollments").where("uid", "==", uid).get();
    for (const doc of enrollments.docs) {
      const trainingRef = db.collection("trainings").doc(doc.data().trainingId);
      await db.runTransaction(async transaction => {
        const current = await transaction.get(doc.ref);
        const training = await transaction.get(trainingRef);
        if (!current.exists) return;
        const held = ["joined", "paid"].includes(current.data().status);
        if (training.exists && held && Number(training.data().enrolledCount) > 0) {
          transaction.update(trainingRef, { enrolledCount: FieldValue.increment(-1) });
        }
        transaction.delete(doc.ref);
      });
    }

    // Groups they joined.
    for (const groupId of listOf(profile, "joinedGroups")) {
      const groupRef = db.collection("groups").doc(groupId);
      await db.runTransaction(async transaction => {
        const current = await transaction.get(userRef);
        const group = await transaction.get(groupRef);
        const joined = listOf(current.data(), "joinedGroups");
        if (!joined.includes(groupId)) return;
        if (group.exists && Number(group.data().memberCount) > 0) {
          transaction.update(groupRef, { memberCount: FieldValue.increment(-1) });
        }
        transaction.update(userRef, { joinedGroups: joined.filter(id => id !== groupId) });
      });
    }

    // Reports keep staff's record, without the person's name.
    for (const [field, nameField] of [["reporterId", "reporterName"], ["reportedUserId", "reportedName"]]) {
      const reports = await db.collection("reports").where(field, "==", uid).get();
      for (const doc of reports.docs) await doc.ref.update({ [nameField]: DELETED_NAME });
    }

    // Block and mute lists (1 Jan 2027): this person's own lists are on their user record, which is
    // deleted below. They are also taken off everyone else's block and mute lists, so nobody keeps
    // a reference to a deleted account. Paged, and not cut short by the clean-up time budget.
    for (const field of ["blocked", "muted"]) {
      let cursor = null;
      for (;;) {
        let query = db.collection("users").where(field, "array-contains", uid).orderBy(FieldPath.documentId()).limit(200);
        if (cursor) query = query.startAfter(cursor);
        const page = await query.get();
        for (const doc of page.docs) {
          await db.runTransaction(async transaction => {
            const current = await transaction.get(doc.ref);
            const list = listOf(current.data(), field);
            if (current.exists && list.includes(uid)) transaction.update(doc.ref, { [field]: list.filter(id => id !== uid) });
          });
        }
        if (page.docs.length < 200) break;
        cursor = page.docs.at(-1);
      }
    }

    const refs = [...enrollments.docs.map(doc => doc.ref)];
    const children = async (ref, name) => (await ref.collection(name).get()).docs.map(doc => doc.ref);
    const driveRef = db.collection("driveFiles").doc(uid);
    const noticesRef = db.collection("notifications").doc(uid);
    refs.push(...await children(driveRef, "files"), driveRef);
    refs.push(...(await ledgerRef(db, uid).get()).docs.map(doc => doc.ref), walletRef(db, uid));
    refs.push(...await children(noticesRef, "items"), noticesRef);
    refs.push(...await children(userRef, "learningHistory"));
    refs.push(...await children(userRef, "groupActivity"));
    refs.push(...await children(userRef, "jobChats"), ...await children(userRef, "dmState"));
    refs.push(...(await db.collection("trainingRequests").where("requesterId", "==", uid).get()).docs.map(doc => doc.ref));
    refs.push(...await children(db.collection("pendingIntents").doc(uid), "intents"), db.collection("pendingIntents").doc(uid));
    if (profile.referralCode) refs.push(db.collection("referralCodes").doc(profile.referralCode));
    refs.push(db.collection("referrals").doc(uid));
    refs.push(db.collection("profiles").doc(uid));
    await deleteRefs(db, refs);

    await getAuth().deleteUser(uid).catch(error => {
      if (!String(error?.code || error?.message || "").includes("user-not-found")) throw error;
    });
    await writeAudit(null, { actor: SYSTEM_ACTOR, action: "deleteAccount", targetType: "user", targetId: uid, detail: counts });
    // Keep the scheduler's retry record until Auth and all data cleanup have succeeded.
    const completion = db.batch();
    completion.delete(userRef);
    completion.set(db.collection('accountDeletions').doc(uid), { status: 'deleted', deletedAt: Date.now(), updatedAt: Date.now() });
    await completion.commit();
    return counts;
  } finally {
    await db.runTransaction(async transaction => {
      const current = await transaction.get(userRef);
      if (current.exists && current.data().deletionLease === lease) {
        transaction.update(userRef, { deletionLeaseUntil: 0 });
      }
    });
  }
}

async function deleteDueAccounts(db, now, summary) {
  const query = db.collection('users').where('deleteAfter', '<', now).orderBy('deleteAfter', 'asc');
  for await (const doc of documents(query)) {
    if (!['deletion_pending', 'deleting'].includes(doc.data().status)) continue;
    try {
      // Competes with cancellation on the same document: whichever commits first wins.
      const claimed = await db.runTransaction(async transaction => {
        const fresh = await transaction.get(doc.ref);
        if (!fresh.exists) return null;
        const profile = fresh.data();
        if (!["deletion_pending", "deleting"].includes(profile.status) ||
            typeof profile.deleteAfter !== "number" || profile.deleteAfter >= now) return null;
        transaction.update(doc.ref, { status: "deleting", updatedAt: now });
        return profile;
      });
      if (!claimed) continue;
      await deleteAccountData(db, doc.id, claimed, now);
      summary.accountsDeleted++;
    } catch (error) {
      console.error(`Deleting account ${doc.id} failed:`, error);
      summary.failed.push(`account ${doc.id}`);
    }
  }
}

// Runs clean-up steps with a shared time budget. Priority steps run first and may use the run up
// to its last two minutes; every later step then gets a fair slice of the time left (time a step
// does not use passes on), so a slow step cannot starve the rest. A step that runs out of time
// stops safely and continues in the next run.
async function runCleanup(kind, priority, rotating) {
  const db = getFirestore();
  const now = Date.now();
  const summary = { accountsDeleted: 0, warned: 0, jobsRemoved: 0, chatsDeleted: 0, jobsDeleted: 0, trainingsDeleted: 0, trainingsKept: 0, filesDeleted: 0, documentsDeleted: 0, failed: [], unfinished: [] };
  let timeoutAlert;
  const watchdog = setTimeout(() => {
    summary.failed.push('runtimeBudget');
    console.error(JSON.stringify({ severity: 'ERROR', event: 'overdue_purge', path: `${kind}/runtime`, message: 'Cleanup reached eight minutes; investigate its runtime budget before the platform timeout.' }));
    timeoutAlert = dataCleanup.alertFailures(db, Date.now(), summary).catch(error => console.error('Runtime alert delivery failed:', error));
  }, 8 * 60 * 1000);
  watchdog.unref?.();
  try {
    const order = [...priority, ...rotating];
    const endBy = Date.now() + CLEANUP_BUDGET_MS;
    for (let i = 0; i < order.length; i++) {
      const [name, step] = order[i];
      const left = endBy - Date.now();
      setBudget(i < priority.length ? endBy - 2 * 60 * 1000 : Date.now() + Math.max(5000, left / (order.length - i)));
      try {
        await step(db, now, summary);
      } catch (error) {
        console.error(`Clean-up step ${name} failed:`, error);
        summary.failed.push(name);
      }
      if (budgetHit()) summary.unfinished.push(name);   // continues in the next run
    }
    setBudget(Infinity);
    if (summary.unfinished.length) console.warn(JSON.stringify({ severity: 'WARNING', event: 'cleanup_unfinished', kind, steps: summary.unfinished }));
    summary.failed = [...new Set(summary.failed)];
    try { await dataCleanup.alertFailures(db, now, summary); } catch (error) { console.error('Cleanup alert delivery failed:', error); summary.failed.push('staffAlerts'); }
    await writeAudit(null, { actor: SYSTEM_ACTOR, action: kind, targetType: "system", targetId: "cleanup", detail: {
      accountsDeleted: summary.accountsDeleted, warned: summary.warned, jobsRemoved: summary.jobsRemoved, chatsDeleted: summary.chatsDeleted,
      jobsDeleted: summary.jobsDeleted, trainingsDeleted: summary.trainingsDeleted, trainingsKept: summary.trainingsKept,
      filesDeleted: summary.filesDeleted, documentsDeleted: summary.documentsDeleted,
      unfinished: summary.unfinished.join(", "), failed: summary.failed.join(", ")
    } });
    console.log(`Clean-up ${kind} finished`, summary);
    return summary;
  } finally {
    setBudget(Infinity);
    clearTimeout(watchdog);
    if (timeoutAlert) await timeoutAlert;
  }
}

// Cost rule (1 Jan 2027, docs/COST-PLAN-2027-01-01.md): the nightly run only LOOKS UP items that
// are due (expired jobs, ended trainings, rejected/withdrawn chats, files marked for deletion,
// recent uploads). It never scans whole collections. Old notifications and feed caches are
// removed by Firestore TTL (expireAt) for free. The monthly run below does the deep checks.
const daily = step => (db, now, summary) => step(db, now, summary, { deep: false });
const deep = step => (db, now, summary) => step(db, now, summary, { deep: true });

exports.dailyCleanup = onSchedule(
  { schedule: "0 3 * * *", timeZone: "Asia/Kolkata", timeoutSeconds: 540, memory: "512MiB", retryCount: 0, maxInstances: 1 },
  async () => runCleanup("dailyCleanup", [
    ["accounts", deleteDueAccounts],
    ["removedJobs", deleteRemovedJobs]
  ], [
    ["expiredJobs", daily(deleteExpiredJobs)],
    ["trainings", daily(deleteEndedTrainings)],
    ["chats", daily(chatCleanup.cleanup)],
    ["retention", daily(dataCleanup.cleanup)],
    ["jobEdits", reconcileJobEdits],
    ["attachments", daily(deleteOrphanAttachments)],
    ["fileDocuments", daily(deleteOrphanFileDocuments)]
  ])
);

// Deep safety check once a month (1st, 04:00 IST): full scans that find anything the daily
// lookups could miss (records from older versions, interrupted deletes, children whose parent
// is gone, abandoned uploads older than a few days, reports whose job is gone).
exports.monthlyCleanup = onSchedule(
  { schedule: "0 4 1 * *", timeZone: "Asia/Kolkata", timeoutSeconds: 540, memory: "512MiB", retryCount: 0, maxInstances: 1 },
  async () => runCleanup("monthlyCleanup", [], [
    ["expiredJobs", deep(deleteExpiredJobs)],
    ["trainings", deep(deleteEndedTrainings)],
    ["chats", deep(chatCleanup.cleanup)],
    ["retention", deep(dataCleanup.cleanup)],
    ["dependentData", require('./lib/dependent-cleanup').cleanup],
    ["attachments", deep(deleteOrphanAttachments)],
    ["fileDocuments", deep(deleteOrphanFileDocuments)]
  ])
);


async function reconcilePosterJobs(db, now, summary) {
  for await (const doc of all(db.collection('users').where('jobClosurePending', '==', true))) {
    if (['active', 'deletion_pending'].includes(doc.data().status)) await attempt(summary, doc.ref.path, null, () => jobLifecycle.posterWaiting(db, doc.id, doc.data().status === 'deletion_pending'));
  }
}

// This legacy deployment name now repairs account job closure/restoration only.
exports.cleanupExpiredContent = onSchedule(
  { schedule: '*/15 * * * *', timeZone: 'Asia/Kolkata', timeoutSeconds: 540, memory: '512MiB', retryCount: 0, maxInstances: 1 },
  async () => {
    const db = getFirestore(), now = Date.now();
    const summary = { jobsDeleted: 0, chatsDeleted: 0, trainingsDeleted: 0, trainingsKept: 0, failed: [] };
    for (const [name, step] of [['posterJobs', reconcilePosterJobs]]) {
      try { await step(db, now, summary); }
      catch (error) { console.error(`Content cleanup step ${name} failed:`, error); summary.failed.push(name); }
    }
    summary.failed = [...new Set(summary.failed)];
    try { await dataCleanup.alertFailures(db, now, summary); } catch (error) { console.error('Cleanup alert delivery failed:', error); summary.failed.push('staffAlerts'); }
    console.log('Account job-state reconciliation finished', summary);
    return summary;
  }
);

// ── Staff screens (owner decisions, 20 Dec 2026) ─────────────────────────────
// Overview and Audit log read the server, not the browser. A super-admin can delete a
// user's account at once (the same deletion as "Delete account", without the 7-day wait).

const countOf = async query => Number((await query.count().get()).data().count) || 0;

const publicAuditEntry = (id, e) => ({
  id,
  at: Number(e.at) || 0,
  actorEmail: e.actorEmail || (e.actorUid === "system" ? "System" : ""),
  actorRole: e.actorRole || "",
  action: e.action || "",
  targetType: e.targetType || "",
  targetId: e.targetId || "",
  detail: e.detail && typeof e.detail === "object" ? e.detail : {}
});

exports.getStaffOverview = onCall(async (request) => {
  await requireStaff(request);
  const db = getFirestore();
  const [users, openJobs, removedJobs, groups, openReports, waitingRequests, trainings, recent] = await Promise.all([
    countOf(db.collection("users").where("role", "==", "user")),
    countOf(db.collection("jobs").where("removed", "==", false).where("closed", "==", false)),
    countOf(db.collection("jobs").where("removed", "==", true)),
    countOf(db.collection("groups")),
    countOf(db.collection("reports").where("status", "==", "open")),
    countOf(db.collection("trainingRequests").where("status", "==", "pending")),
    countOf(db.collection("trainings").where("status", "==", "published")),
    db.collection("auditLog").orderBy("at", "desc").limit(5).get()
  ]);
  return {
    success: true,
    counts: { users, openJobs, removedJobs, groups, openReports, waitingRequests, trainings },
    recentAudit: recent.docs.map(doc => publicAuditEntry(doc.id, doc.data()))
  };
});

// Newest first, 50 at a time. Include the document ID to break ties between timestamps.
exports.getAuditLog = onCall(async (request) => {
  await requireStaff(request);
  const before = request.data?.before;
  let query = getFirestore().collection("auditLog").orderBy("at", "desc").orderBy(FieldPath.documentId(), "desc");
  if (before && Number.isFinite(before.at) && typeof before.id === "string" && before.id) {
    query = query.startAfter(before.at, before.id);
  } else if (Number.isFinite(Number(before)) && Number(before) > 0) {
    query = query.startAfter(Number(before));
  }
  const snapshot = await query.limit(51).get();
  const entries = snapshot.docs.slice(0, 50).map(doc => publicAuditEntry(doc.id, doc.data()));
  const last = entries[entries.length - 1];
  return { success: true, entries, nextBefore: snapshot.docs.length > 50 ? { at: last.at, id: last.id } : null };
});

exports.adminDeleteAccount = onCall(async (request) => {
  const actor = await requireStaff(request, ["super-admin"]);
  const uid = cleanString(request.data?.uid, 128);
  const reason = cleanString(request.data?.reason, 300);
  if (cleanString(request.data?.confirm, 10) !== "DELETE") {
    throw new HttpsError("invalid-argument", "Type DELETE to confirm.");
  }
  if (reason.length < 3) throw new HttpsError("invalid-argument", "Give a reason (at least 3 characters).");
  if (!uid || uid === actor.uid) throw new HttpsError("invalid-argument", "Choose another account.");

  const db = getFirestore();
  const snapshot = await db.collection("users").doc(uid).get();
  let role = snapshot.exists ? snapshot.data().role : null;
  if (!role) {
    try { role = (await getAuth().getUser(uid)).customClaims?.role || "user"; } catch (error) {
      throw new HttpsError("not-found", "This account no longer exists.");
    }
  }
  if (STAFF_ROLES.includes(role)) {
    throw new HttpsError("failed-precondition", "Staff accounts cannot be deleted here. Disable them on the Roles page.");
  }

  const counts = await deleteAccountData(db, uid, snapshot.exists ? snapshot.data() : {}, Date.now());
  await writeAudit(null, { actor, action: "adminDeleteAccount", targetType: "user", targetId: uid, detail: { reason, ...counts } });
  return { success: true, ...counts };
});


// ── Referral (owner decisions, 20 Dec 2026) ──────────────────────────────────
// - Users (never staff) get one code based on their name, e.g. PRIYA42, made once, never changed.
// - A code can be entered ONLY at sign-up (applyReferralCode within 60 minutes of creating the
//   account), one per account, never your own.
// - When the new user's email is verified (ensureMyWallet), BOTH get 10 coins. The referrer is
//   paid for at most 20 referrals; after that only the new user gets the 10.
// - The referrer sees counts only (joined, rewarded, coins earned), no names.
// Records: referralCodes/{code} {uid, joined, rewarded}; referrals/{newUid} {referrerUid, code,
// state "pending" | "rewarded", referrerPaid}.
const REFERRAL_BONUS = 10;
const REFERRAL_MAX_REWARDS = 20;
const REFERRAL_WINDOW_MS = 60 * 60 * 1000;
const REFERRAL_CODE_RE = /^[A-Z]{2,8}\d{2,3}$/;

const cleanReferralCode = value => String(value || "").trim().toUpperCase().replace(/\s+/g, "");

function referralCodeBase(name) {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  const letters = first.normalize("NFD").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 8);
  return letters.length >= 2 ? letters : "HT";
}

// My code (made the first time) and my counts.
exports.getMyReferral = onCall(async (request) => {
  const uid = requireVerified(request);
  const profile = await loadActiveProfile(uid);
  assertNotStaff(request, profile);
  const db = getFirestore();
  const userRef = db.collection("users").doc(uid);

  let code = profile.referralCode && REFERRAL_CODE_RE.test(profile.referralCode) ? profile.referralCode : "";
  if (!code) {
    const base = referralCodeBase(profile.displayName);
    for (let attempt = 0; attempt < 12 && !code; attempt++) {
      const digits = attempt < 6 ? 2 : 3;
      const candidate = base + String(crypto.randomInt(10 ** (digits - 1), 10 ** digits));
      code = await db.runTransaction(async (transaction) => {
        const fresh = await transaction.get(userRef);
        const existing = fresh.data()?.referralCode;
        if (existing && REFERRAL_CODE_RE.test(existing)) return existing;
        const codeRef = db.collection("referralCodes").doc(candidate);
        if ((await transaction.get(codeRef)).exists) return "";
        transaction.create(codeRef, { code: candidate, uid, joined: 0, rewarded: 0, createdAt: Date.now() });
        transaction.update(userRef, { referralCode: candidate });
        return candidate;
      });
    }
    if (!code) throw new HttpsError("unavailable", "Could not make a referral code. Please try again.");
  }

  const codeDoc = (await db.collection("referralCodes").doc(code).get()).data() || {};
  const rewarded = Number(codeDoc.rewarded) || 0;
  return {
    success: true,
    code,
    joined: Number(codeDoc.joined) || 0,
    rewarded,
    coinsEarned: rewarded * REFERRAL_BONUS,
    bonus: REFERRAL_BONUS,
    maxRewards: REFERRAL_MAX_REWARDS
  };
});

// Checks a code on the sign-up screen (before the account exists, so no sign-in needed).
exports.checkReferralCode = onCall(async (request) => {
  const code = cleanReferralCode(request.data?.code);
  if (!REFERRAL_CODE_RE.test(code)) return { success: true, valid: false };
  const db = getFirestore();
  const codeDoc = await db.collection("referralCodes").doc(code).get();
  if (!codeDoc.exists) return { success: true, valid: false };
  const owner = await db.collection("users").doc(codeDoc.data().uid).get();
  const ok = owner.exists && (owner.data().status || "active") === "active" && !STAFF_ROLES.includes(owner.data().role);
  return { success: true, valid: ok };
});

// The new account uses a code (right after sign-up). Pays at once if the email is verified.
exports.applyReferralCode = onCall(async (request) => {
  const uid = requireSignedIn(request);
  if (STAFF_ROLES.includes(request.auth.token.role)) {
    throw new HttpsError("permission-denied", "Staff accounts do not use referral codes.");
  }
  const code = cleanReferralCode(request.data?.code);
  if (!REFERRAL_CODE_RE.test(code)) throw new HttpsError("invalid-argument", "This referral code is not valid.", { reason: "BAD_CODE" });

  const record = await getAuth().getUser(uid);
  const createdAt = Date.parse(record.metadata?.creationTime || "") || 0;
  if (!createdAt || Date.now() - createdAt > REFERRAL_WINDOW_MS) {
    throw new HttpsError("failed-precondition", "A referral code can only be entered when signing up.", { reason: "TOO_LATE" });
  }

  const db = getFirestore();
  const codeRef = db.collection("referralCodes").doc(code);
  const referralRef = db.collection("referrals").doc(uid);
  await db.runTransaction(async (transaction) => {
    const [codeDoc, existing] = await Promise.all([transaction.get(codeRef), transaction.get(referralRef)]);
    if (existing.exists) throw new HttpsError("already-exists", "A referral code was already used for this account.", { reason: "ALREADY_USED" });
    if (!codeDoc.exists) throw new HttpsError("not-found", "This referral code is not valid.", { reason: "BAD_CODE" });
    const referrerUid = codeDoc.data().uid;
    if (referrerUid === uid) throw new HttpsError("invalid-argument", "You cannot use your own referral code.", { reason: "OWN_CODE" });
    const me = await transaction.get(db.collection("users").doc(uid));
    if (me.exists && ((me.data().status || "active") !== "active" || STAFF_ROLES.includes(me.data().role))) {
      throw new HttpsError("failed-precondition", "This account cannot use a referral code.", { reason: "NOT_ACTIVE" });
    }
    const owner = await transaction.get(db.collection("users").doc(referrerUid));
    if (!owner.exists || (owner.data().status || "active") !== "active" || STAFF_ROLES.includes(owner.data().role)) {
      throw new HttpsError("not-found", "This referral code is not valid.", { reason: "BAD_CODE" });
    }
    transaction.create(referralRef, { uid, referrerUid, code, state: "pending", referrerPaid: false, createdAt: Date.now() });
    transaction.update(codeRef, { joined: FieldValue.increment(1) });
  });

  const paid = request.auth.token.email_verified === true ? await payReferralIfDue(db, uid) : 0;
  return { success: true, pending: !paid, bonus: paid };
});

Object.assign(exports, require('./lib/interviews')({ onCall, notify, chatState, blockBetween }));
Object.assign(exports, require('./lib/group-tools')({ onCall, cleanId, assertCanUseGroup, jobCursor }));
Object.assign(exports, require('./lib/dms')({ onCall, cleanId, loadThread, publicApplication }));

// Pays a pending referral once: 10 coins to the new user, and 10 to the referrer while they
// have fewer than 20 paid referrals. Returns the new user's bonus (0 if nothing was due).
async function payReferralIfDue(db, uid) {
  const referralRef = db.collection("referrals").doc(uid);
  const first = await referralRef.get();
  if (!first.exists || first.data().state !== "pending") return 0;
  const { referrerUid, code } = first.data();
  const codeRef = db.collection("referralCodes").doc(code);
  const newWallet = walletRef(db, uid);
  const referrerWallet = walletRef(db, referrerUid);
  const referrerProfileRef = db.collection("users").doc(referrerUid);
  const myProfileRef = db.collection("users").doc(uid);
  const now = Date.now();

  return db.runTransaction(async (transaction) => {
    const [referral, codeDoc, wallet, refWallet, refProfile, myProfile] = await Promise.all([
      transaction.get(referralRef), transaction.get(codeRef), transaction.get(newWallet),
      transaction.get(referrerWallet), transaction.get(referrerProfileRef), transaction.get(myProfileRef)
    ]);
    if (!referral.exists || referral.data().state !== "pending") return 0;
    // Nothing is paid to an account that is being deleted or is staff; it stays pending.
    // (A brand-new account may have no profile yet: the sign-up saves it just after the code.)
    if (myProfile.exists && ((myProfile.data().status || "active") !== "active" ||
        STAFF_ROLES.includes(myProfile.data().role))) return 0;

    const referrerOk = codeDoc.exists && refProfile.exists &&
      (refProfile.data().status || "active") === "active" && !STAFF_ROLES.includes(refProfile.data().role);
    const payReferrer = referrerOk && (Number(codeDoc.data().rewarded) || 0) < REFERRAL_MAX_REWARDS;

    if (wallet.exists) {
      transaction.update(newWallet, { coins: Number(wallet.data().coins || 0) + REFERRAL_BONUS, updatedAt: FieldValue.serverTimestamp() });
    } else {
      createWalletWithWelcome(transaction, db, uid, REFERRAL_BONUS);
    }
    transaction.create(ledgerRef(db, uid).doc(), {
      type: "referral", amount: REFERRAL_BONUS, note: "Referral bonus for joining with a code", createdAt: FieldValue.serverTimestamp()
    });
    notify(transaction, db, uid, {
      type: "coins_granted", title: "Referral bonus", message: `You received ${REFERRAL_BONUS} coins for joining with a referral code.`
    });

    if (payReferrer) {
      if (refWallet.exists) {
        transaction.update(referrerWallet, { coins: Number(refWallet.data().coins || 0) + REFERRAL_BONUS, updatedAt: FieldValue.serverTimestamp() });
      } else {
        createWalletWithWelcome(transaction, db, referrerUid, REFERRAL_BONUS);
      }
      transaction.create(ledgerRef(db, referrerUid).doc(), {
        type: "referral", amount: REFERRAL_BONUS, note: "Referral reward: a friend joined with your code", createdAt: FieldValue.serverTimestamp()
      });
      notify(transaction, db, referrerUid, {
        type: "coins_granted", title: "Referral reward", message: `Someone joined with your code. You received ${REFERRAL_BONUS} coins.`
      });
      transaction.update(codeRef, { rewarded: FieldValue.increment(1) });
    }
    transaction.update(referralRef, { state: "rewarded", referrerPaid: payReferrer, rewardedAt: now });
    return REFERRAL_BONUS;
  });
}

Object.assign(exports, require('./lib/message-edits')({ onCall, cleanId, assertNoInviteLinks, loadThread, chatState, blockBetween, cleanOnBehalf }));
