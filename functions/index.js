const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const { requireStaff, writeAudit } = require("./lib/guards");

initializeApp();

// Deploy these functions in Mumbai.
setGlobalOptions({
  region: "asia-south1",
  maxInstances: 5
});

const ALLOWED_ROLES = ["user", "admin", "super-admin"];

// Updates the server-written profile record, if the person has one yet. A person who has
// never signed in after sign-up has no record; syncMyAccount creates it with the right role.
async function mirrorToProfile(db, writer, uid, fields) {
  const ref = db.collection("users").doc(uid);
  const snapshot = await ref.get();
  if (snapshot.exists) {
    writer.update(ref, { ...fields, updatedAt: FieldValue.serverTimestamp() });
  }
}

/**
 * Assign a role (user, admin or super-admin) as a trusted Firebase custom claim.
 * Only a super-admin can call this. The caller's CURRENT account is checked, not just the
 * token, so a demoted or disabled super-admin loses this power at once.
 */
exports.setUserRole = onCall(async (request) => {
  const actor = await requireStaff(request, ["super-admin"]);

  const { uid, role } = request.data || {};

  if (typeof uid !== "string" || !uid.trim()) {
    throw new HttpsError("invalid-argument", "A valid target user UID is required.");
  }
  if (!ALLOWED_ROLES.includes(role)) {
    throw new HttpsError("invalid-argument", "Role must be user, admin, or super-admin.");
  }
  if (uid === actor.uid) {
    throw new HttpsError(
      "failed-precondition",
      "You cannot change your own role using this function."
    );
  }

  try {
    const auth = getAuth();
    const db = getFirestore();

    const target = await auth.getUser(uid);
    const previousRole = (target.customClaims && target.customClaims.role) || "user";

    // Staff power needs a verified email and an enabled account.
    if (role !== "user" && !target.emailVerified) {
      throw new HttpsError(
        "failed-precondition",
        "This person has not verified their email yet, so they cannot be made staff."
      );
    }
    if (role !== "user" && target.disabled) {
      throw new HttpsError("failed-precondition", "This account is disabled.");
    }

    await auth.setCustomUserClaims(uid, { ...(target.customClaims || {}), role });
    // The target must sign in again to receive the new role.
    await auth.revokeRefreshTokens(uid);

    const batch = db.batch();
    await mirrorToProfile(db, batch, uid, { role });
    await writeAudit(batch, {
      actor,
      action: "setUserRole",
      targetType: "user",
      targetId: uid,
      detail: { from: previousRole, to: role }
    });
    await batch.commit();

    return {
      success: true,
      uid,
      role,
      message: `Role assigned successfully: ${role}`
    };
  } catch (error) {
    if (error instanceof HttpsError) throw error;

    console.error("Role assignment failed:", error);
    throw new HttpsError("internal", "Role assignment failed. Check the function logs.");
  }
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
    await mirrorToProfile(db, batch, uid, { status: disabled ? "disabled" : "active" });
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
