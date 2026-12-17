const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const { requireSignedIn } = require("./lib/guards");

initializeApp();

setGlobalOptions({
  region: "asia-south1",
  maxInstances: 5
});

const ROLES = ["user", "admin", "super-admin"];

// Old layout (test data only): staff had their own collections. They are read once, to carry
// a person's details into their users/{uid} record, and are never written or deleted here.
const LEGACY_COLLECTIONS = ["admins", "superAdmins"];
const CARRY_OVER_FIELDS = ["phone", "createdAt", "referralCode", "status", "displayName", "photoURL"];

// Only https links are kept as profile pictures. Other schemes are dropped.
function cleanPhotoUrl(value) {
  if (typeof value !== "string") return "";
  const url = value.trim().slice(0, 2000);
  return /^https:\/\/[^\s]+$/i.test(url) ? url : "";
}

// Saves the signed-in person's profile to users/{uid}. This is the one record for every role;
// the role itself comes from the custom claim and is copied here for the server to read.
// It deliberately does NOT require a verified email, so a new sign-up can save the phone
// number before the verification link is clicked.
exports.syncMyAccount = onCall(async (request) => {
  const uid = requireSignedIn(request);
  const role = request.auth.token.role || "user";

  if (!ROLES.includes(role)) {
    throw new HttpsError("permission-denied", "Invalid account role.");
  }

  const input = request.data || {};

  const profile = {
    uid,
    email: request.auth.token.email || "",
    emailVerified: request.auth.token.email_verified === true,
    role,
    displayName:
      typeof input.displayName === "string" ? input.displayName.trim().slice(0, 100) : "",
    phone:
      typeof input.phone === "string" ? input.phone.replace(/\D/g, "").slice(-10) : "",
    photoURL: cleanPhotoUrl(input.photoURL),
    updatedAt: FieldValue.serverTimestamp()
  };

  // Never overwrite saved details with blanks. A blank value means "the app did not send
  // it", not "the user wants it erased".
  for (const key of ["displayName", "phone", "photoURL"]) {
    if (!profile[key]) {
      delete profile[key];
    }
  }

  const db = getFirestore();
  const ref = db.collection("users").doc(uid);
  const legacyRefs = LEGACY_COLLECTIONS.map(name => db.collection(name).doc(uid));

  await db.runTransaction(async (transaction) => {
    // Read everything before writing.
    const current = await transaction.get(ref);
    const legacySnapshots = current.exists
      ? []
      : await Promise.all(legacyRefs.map(legacyRef => transaction.get(legacyRef)));

    let carriedOver = {};

    if (!current.exists) {
      const legacy = legacySnapshots.find(snapshot => snapshot.exists);
      if (legacy) {
        const old = legacy.data();
        for (const field of CARRY_OVER_FIELDS) {
          if (old[field] !== undefined && old[field] !== "") carriedOver[field] = old[field];
        }
        carriedOver.migratedFrom = legacy.ref.path;
      } else {
        profile.createdAt = FieldValue.serverTimestamp();
        profile.status = "active";
      }
    }

    transaction.set(ref, { ...carriedOver, ...profile }, { merge: true });
  });

  return { success: true, uid, role, collection: "users" };
});
