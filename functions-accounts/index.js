const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const {
  getFirestore,
  FieldValue
} = require("firebase-admin/firestore");

initializeApp();

setGlobalOptions({
  region: "asia-south1",
  maxInstances: 5
});

const COLLECTIONS = {
  "user": "users",
  "admin": "admins",
  "super-admin": "superAdmins"
};

exports.syncMyAccount = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const uid = request.auth.uid;
  const role = request.auth.token.role || "user";
  const targetCollection = COLLECTIONS[role];

  if (!targetCollection) {
    throw new HttpsError("permission-denied", "Invalid account role.");
  }

  const input = request.data || {};

  const profile = {
    uid,
    email: request.auth.token.email || "",
    emailVerified: request.auth.token.email_verified === true,
    role,
    displayName:
      typeof input.displayName === "string"
        ? input.displayName.trim().slice(0, 100)
        : "",
    phone:
      typeof input.phone === "string"
        ? input.phone.replace(/\D/g, "").slice(-10)
        : "",
    photoURL:
      typeof input.photoURL === "string"
        ? input.photoURL.slice(0, 2000)
        : "",
    updatedAt: FieldValue.serverTimestamp()
  };

  // Never overwrite saved details with blanks. A blank value means
  // "the app did not send it", not "the user wants it erased".
  for (const key of ["displayName", "phone", "photoURL"]) {
    if (!profile[key]) {
      delete profile[key];
    }
  }

  const db = getFirestore();

  const refs = Object.entries(COLLECTIONS).map(([key, name]) => ({
    role: key,
    ref: db.collection(name).doc(uid)
  }));

  await db.runTransaction(async (transaction) => {
    // Read all role documents before making any writes.
    const snapshots = await Promise.all(
      refs.map(({ ref }) => transaction.get(ref))
    );

    const targetIndex = refs.findIndex(
      item => item.role === role
    );

    const targetSnapshot = snapshots[targetIndex];

    // The record from a previous role, if the person was moved.
    const previousSnapshot = snapshots.find(
      (snapshot, index) => index !== targetIndex && snapshot.exists
    );

    let carriedOver = {};

    if (!targetSnapshot.exists && previousSnapshot) {
      // Role changed: keep the old record (phone, join date,
      // referral code, status) instead of starting from scratch.
      carriedOver = previousSnapshot.data();
    } else if (!targetSnapshot.exists) {
      profile.createdAt = FieldValue.serverTimestamp();
      profile.status = "active";
    }

    // Write the account into its trusted role collection.
    transaction.set(
      refs[targetIndex].ref,
      { ...carriedOver, ...profile },
      { merge: true }
    );

    // Remove stale documents from the other role collections.
    refs.forEach((item, index) => {
      if (item.role !== role && snapshots[index].exists) {
        transaction.delete(item.ref);
      }
    });
  });

  return {
    success: true,
    uid,
    role,
    collection: targetCollection
  };
});
