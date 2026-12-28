// Shared caller checks and the audit-log writer.
//
// THIS FILE EXISTS IN THREE FOLDERS (functions, functions-groups, functions-accounts)
// because each folder is deployed on its own and cannot import from outside itself.
// The three copies must stay byte-for-byte identical. `npm run test:functions` checks that.
// Edit one copy, then copy it over the other two.

const { HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const STAFF_ROLES = ["admin", "super-admin"];

// Signed in. Returns the caller's uid.
function requireSignedIn(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }
  return request.auth.uid;
}

// Signed in AND email verified. Google accounts arrive verified.
function requireVerified(request) {
  const uid = requireSignedIn(request);
  if (request.auth.token.email_verified !== true) {
    throw new HttpsError(
      "failed-precondition",
      "Please verify your email address first.",
      { reason: "EMAIL_NOT_VERIFIED" }
    );
  }
  return uid;
}

// Checks a users/{uid} snapshot: it must exist and the account must not be disabled.
// Returns the profile data. Works with a snapshot read inside or outside a transaction.
function assertActiveProfile(snapshot) {
  if (!snapshot.exists) {
    throw new HttpsError(
      "failed-precondition",
      "Your profile is not set up yet. Please sign out and sign in again.",
      { reason: "PROFILE_MISSING" }
    );
  }
  const profile = snapshot.data();
  // Owner decision: an account waiting to be deleted (7 days) is locked; signing in again
  // offers to keep it (cancelAccountDeletion does not use this check).
  if (profile.status === "deletion_pending") {
    throw new HttpsError(
      "failed-precondition",
      "This account is set to be deleted. Sign in again to keep it.",
      { reason: "DELETION_PENDING" }
    );
  }
  if (profile.status && profile.status !== "active") {
    throw new HttpsError(
      "permission-denied",
      "This account is disabled.",
      { reason: "ACCOUNT_DISABLED" }
    );
  }
  return profile;
}

// Reads users/{uid} (optionally inside a transaction) and applies assertActiveProfile.
async function loadActiveProfile(uid, transaction, { allowIncomplete = false } = {}) {
  const ref = getFirestore().collection("users").doc(uid);
  const snapshot = transaction ? await transaction.get(ref) : await ref.get();
  const profile = assertActiveProfile(snapshot);
  if (!allowIncomplete && !STAFF_ROLES.includes(profile.role) &&
      (!/^[6-9]\d{9}$/.test(profile.phone || '') || profile.termsVersion !== '2026-12-20')) {
    throw new HttpsError('failed-precondition', 'Finish your profile and accept the current Terms before continuing.', { reason: 'ACCOUNT_INCOMPLETE' });
  }
  return profile;
}

// Staff (admin and super-admin) can post jobs and do everything a user can, EXCEPT things that
// belong to learners and job-seekers: applying for jobs, requesting trainings, My Learnings and
// the resume drive. The role is read from the server-written profile as well as the token, so a
// fresh promotion is honoured at once.
function assertNotStaff(request, profile) {
  if (STAFF_ROLES.includes(request.auth.token.role) || STAFF_ROLES.includes(profile?.role)) {
    throw new HttpsError(
      "permission-denied",
      "Admin and super-admin accounts cannot do this."
    );
  }
}

// Staff check for staff-only functions. Unlike the other checks it does NOT trust the token's
// role: it looks at the live account, so a demoted, disabled or signed-out-everywhere person
// loses their power immediately instead of after about an hour.
//   allowed: roles that may call the function (default: admin and super-admin).
async function requireStaff(request, allowed = STAFF_ROLES) {
  const uid = requireVerified(request);

  let record;
  try {
    record = await getAuth().getUser(uid);
  } catch (error) {
    throw new HttpsError("unauthenticated", "Your account could not be found.");
  }

  if (record.disabled) {
    throw new HttpsError("permission-denied", "This account is disabled.", {
      reason: "ACCOUNT_DISABLED"
    });
  }

  const role = (record.customClaims && record.customClaims.role) || "user";
  if (!allowed.includes(role)) {
    throw new HttpsError("permission-denied", "You do not have permission to do this.");
  }

  // Sessions revoked after this token was issued are refused.
  const validAfter = record.tokensValidAfterTime ? Date.parse(record.tokensValidAfterTime) : 0;
  const authTime = Number(request.auth.token.auth_time || 0) * 1000;
  if (validAfter && authTime && authTime < validAfter) {
    throw new HttpsError("unauthenticated", "Please sign in again.", {
      reason: "SESSION_REVOKED"
    });
  }

  return { uid, role, email: record.email || "" };
}

// Keys that must never be written to the audit log (raw ID numbers, secrets).
const FORBIDDEN_DETAIL_KEY =
  /^(aadhaar|aadhar|aadhaarnumber|pan|pannumber|password|secret|token|otp|cardnumber|cvv)$/i;

function cleanDetail(detail) {
  const out = {};
  for (const [key, value] of Object.entries(detail || {})) {
    if (FORBIDDEN_DETAIL_KEY.test(key)) continue;
    if (typeof value === "string") out[key] = value.slice(0, 300);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value;
  }
  return out;
}

// Adds one audit entry. Pass the transaction (or batch) so the entry commits together with
// the change it describes. Pass null to write it on its own.
//   actor: the object returned by requireStaff ({ uid, role, email })
async function writeAudit(writer, { actor, action, targetType, targetId, detail }) {
  const ref = getFirestore().collection("auditLog").doc();
  const entry = {
    at: Date.now(),
    createdAt: FieldValue.serverTimestamp(),
    actorUid: actor.uid,
    actorRole: actor.role,
    actorEmail: actor.email || "",
    action,
    targetType: targetType || "",
    targetId: targetId || "",
    detail: cleanDetail(detail)
  };
  if (writer) writer.create(ref, entry);
  else await ref.create(entry);
  return ref.id;
}

// App Check (owner decision, 19 Dec 2026). Every callable function is made with appCheckedCall.
//   "watch":   calls without a valid App Check token still work, but each one is logged
//              ("App Check: call without a valid token"), so we can see who would be refused.
//   "enforce": such calls are refused before the function runs.
// Start with "watch". Switch to "enforce" once the logs show only calls you do not recognise,
// then redeploy every codebase. See docs/DEPLOY-RUNBOOK.md, Fix 14.
const APP_CHECK_MODE = "watch";

function appCheckedCall(onCall, handler) {
  return onCall({ enforceAppCheck: APP_CHECK_MODE === "enforce" }, async (request) => {
    if (!request.app && APP_CHECK_MODE === "watch") {
      console.warn("App Check: call without a valid token", { uid: request.auth?.uid || null });
    }
    return handler(request);
  });
}

module.exports = {
  STAFF_ROLES,
  APP_CHECK_MODE,
  appCheckedCall,
  requireSignedIn,
  requireVerified,
  assertActiveProfile,
  loadActiveProfile,
  assertNotStaff,
  requireStaff,
  writeAudit
};
