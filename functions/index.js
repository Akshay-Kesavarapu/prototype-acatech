const { onCall: plainOnCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const { requireStaff, writeAudit, appCheckedCall } = require("./lib/guards");

// Every callable function checks App Check (watch or enforce, see lib/guards.js).
const onCall = handler => appCheckedCall(plainOnCall, handler);

initializeApp();

// Deploy these functions in Mumbai.
// Up to 10 instances for busy moments; idle instances cost nothing (no minimum instances).
setGlobalOptions({
  region: "asia-south1",
  maxInstances: 10
});

// Updates the server-written profile record, if the person has one yet. A person who has
// never signed in after sign-up has no record; syncMyAccount creates it with the right role.
async function mirrorToProfile(db, writer, uid, fields) {
  const ref = db.collection("users").doc(uid);
  const snapshot = await ref.get();
  if (snapshot.exists) {
    writer.update(ref, { ...fields, updatedAt: FieldValue.serverTimestamp() });
  }
}

// Owner decision (19 Dec 2026): people are never moved between roles. A normal user stays a
// user; staff accounts are created as staff (createStaffAccount below). This function is kept
// only so old copies of the website get a clear answer; delete it once the website no longer
// calls it (see docs/DELETE-CHECKLIST.md).
exports.setUserRole = onCall(async (request) => {
  await requireStaff(request, ["super-admin"]);
  throw new HttpsError(
    "failed-precondition",
    "Roles cannot be changed. Create a new admin or super-admin account instead."
  );
});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Creates a NEW admin or super-admin account (super-admin only, checked against the live
 * account). The email must not already have an account, so a user can never become staff.
 * The new person then gets Firebase's "set your password" email (sent by the website) and
 * verifies their email on first sign-in like everyone else.
 * Creating a super-admin needs confirmSuperAdmin: true (the website asks in a pop-up first).
 */
exports.createStaffAccount = onCall(async (request) => {
  const actor = await requireStaff(request, ["super-admin"]);

  const email = typeof request.data?.email === "string"
    ? request.data.email.trim().toLowerCase() : "";
  const displayName = typeof request.data?.displayName === "string"
    ? request.data.displayName.trim().replace(/\s+/g, " ").slice(0, 100) : "";
  const role = request.data?.role;

  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    throw new HttpsError("invalid-argument", "Enter a valid email address.");
  }
  if (displayName.length < 2) {
    throw new HttpsError("invalid-argument", "Enter the person's name (at least 2 characters).");
  }
  if (role !== "admin" && role !== "super-admin") {
    throw new HttpsError("invalid-argument", "Role must be admin or super-admin.");
  }
  if (role === "super-admin" && request.data?.confirmSuperAdmin !== true) {
    throw new HttpsError("failed-precondition", "Creating a super-admin must be confirmed.");
  }

  const auth = getAuth();
  const db = getFirestore();

  // Never convert an existing account.
  try {
    await auth.getUserByEmail(email);
    throw new HttpsError(
      "already-exists",
      "This email already has a HireTrainers account. Use an email that has never been used here."
    );
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    if (error?.code !== "auth/user-not-found") throw error;
  }

  const created = await auth.createUser({ email, displayName, emailVerified: false, disabled: false });
  try {
    await auth.setCustomUserClaims(created.uid, { role });
    const now = Date.now();
    const batch = db.batch();
    batch.set(db.collection("users").doc(created.uid), {
      uid: created.uid,
      email,
      emailVerified: false,
      displayName,
      role,
      status: "active",
      createdBy: actor.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      createdAtMs: now
    });
    await writeAudit(batch, {
      actor,
      action: "createStaffAccount",
      targetType: "user",
      targetId: created.uid,
      detail: { email, role }
    });
    await batch.commit();
  } catch (error) {
    // Do not leave a half-made account behind.
    await auth.deleteUser(created.uid).catch(() => {});
    throw error;
  }

  return { success: true, uid: created.uid, email, role };
});


/**
 * List real Firebase Authentication accounts. Super-admin only.
 */
exports.listAuthUsers = onCall(async (request) => {
  await requireStaff(request, ["super-admin"]);

  try {
    const auth = getAuth();
    const users = [];
    let pageToken;

    do {
      const page = await auth.listUsers(1000, pageToken);

      for (const user of page.users) {
        users.push({
          uid: user.uid,
          email: user.email || "",
          displayName: user.displayName || "",
          disabled: user.disabled,
          role: user.customClaims?.role || "user",
          creationTime: user.metadata.creationTime,
          lastSignInTime: user.metadata.lastSignInTime
        });
      }

      pageToken = page.pageToken;
    } while (pageToken);

    return { users };
  } catch (error) {
    console.error("Failed to list Firebase accounts:", error);
    throw new HttpsError("internal", "Could not load Firebase accounts.");
  }
});

/**
 * Disable or re-enable an account. Super-admin only.
 * Disabling also ends the person's sessions, so they stop at once instead of after about
 * an hour, and marks their profile record as disabled so the other functions refuse them.
 */
exports.setUserDisabled = onCall(async (request) => {
  const actor = await requireStaff(request, ["super-admin"]);

  const { uid, disabled } = request.data || {};

  if (typeof uid !== "string" || !uid.trim()) {
    throw new HttpsError("invalid-argument", "A valid target user UID is required.");
  }
  if (typeof disabled !== "boolean") {
    throw new HttpsError("invalid-argument", "The disabled value must be true or false.");
  }
  if (uid === actor.uid && disabled) {
    throw new HttpsError("failed-precondition", "You cannot disable your own account.");
  }

  try {
    const auth = getAuth();
    const db = getFirestore();

    await auth.updateUser(uid, { disabled });
    if (disabled) {
      await auth.revokeRefreshTokens(uid);
    }

    const batch = db.batch();
    const current = await db.collection("users").doc(uid).get();
    if (!(current.exists && current.data().status === "deletion_pending")) {
      await mirrorToProfile(db, batch, uid, { status: disabled ? "disabled" : "active" });
    }
    await writeAudit(batch, {
      actor,
      action: disabled ? "disableUser" : "enableUser",
      targetType: "user",
      targetId: uid,
      detail: { disabled }
    });
    await batch.commit();

    return {
      success: true,
      uid,
      disabled,
      message: disabled
        ? "Account disabled successfully."
        : "Account re-enabled successfully."
    };
  } catch (error) {
    if (error instanceof HttpsError) throw error;

    console.error("Failed to update account status:", error);
    throw new HttpsError(
      "internal",
      "Could not update the account. Check the function logs."
    );
  }
});
