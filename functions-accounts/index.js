const { onCall: plainOnCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const { getAuth } = require("firebase-admin/auth");
const { requireSignedIn, appCheckedCall } = require("./lib/guards");

// Every callable function checks App Check (watch or enforce, see lib/guards.js).
const onCall = handler => appCheckedCall(plainOnCall, handler);

initializeApp();

// Up to 10 instances for busy moments; idle instances cost nothing (no minimum instances).
setGlobalOptions({
  region: "asia-south1",
  maxInstances: 10
});

const ROLES = ["user", "admin", "super-admin"];
// Version of terms.html and privacy.html. Keep in step with TERMS_VERSION in auth.js.
const TERMS_VERSION = "2027-01-01";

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

// Indian mobile numbers only: 10 digits starting 6-9, with an optional +91 or 0 in front.
// Blank means "not sent". Anything else is refused, so a bad number is never saved.
function cleanPhone(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  let digits = value.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) {
    throw new HttpsError("invalid-argument", "Please enter a valid 10-digit Indian mobile number.");
  }
  return digits;
}

// Saves the signed-in person's profile to users/{uid}. This is the one record for every role;
// the role itself comes from the custom claim and is copied here for the server to read.
// It deliberately does NOT require a verified email, so a new sign-up can save the phone
// number before the verification link is clicked.
exports.syncMyAccount = onCall(async (request) => {
  const uid = requireSignedIn(request);
  // A still-valid ID token must not recreate a profile after Auth deletion, even
  // after the 30-day security marker expires. Verify against live Auth every time.
  try {
    const account = await getAuth().getUser(uid);
    if (account.disabled) throw new HttpsError('permission-denied', 'This account is disabled.');
  } catch (error) {
    if (error.code === 'auth/user-not-found') throw new HttpsError('unauthenticated', 'This account no longer exists. Sign in again.');
    throw error;
  }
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
    phone: cleanPhone(input.phone),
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

  let previousName = "";
  const saved = await db.runTransaction(async (transaction) => {
    // Read everything before writing.
    const current = await transaction.get(ref);
    const deletion = await transaction.get(db.collection('accountDeletions').doc(uid));
    if (deletion.exists) {
      throw new HttpsError('failed-precondition', 'This account is being deleted or has already been deleted.');
    }
    if (current.exists && current.data().status === "deleting") {
      throw new HttpsError("failed-precondition", "Account deletion has started. This profile cannot be updated.");
    }
    if (input.clearPhoto === true) {
      profile.photoURL = "";
      profile.photoRemoved = true;
    } else if (input.setPhoto === true && profile.photoURL) {
      profile.photoRemoved = false;
    } else if (current.exists && current.data().photoRemoved) {
      delete profile.photoURL;
    }
    previousName = current.exists ? String(current.data().displayName || "") : "";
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

    // Consent (owner decision, 20 Dec 2026): the sign-up tick box sends the version agreed to.
    // Only the current version is accepted; the date is the server's, never the browser's.
    if (input.acceptTermsVersion === TERMS_VERSION &&
        (!current.exists || current.data().termsVersion !== TERMS_VERSION)) {
      profile.termsVersion = TERMS_VERSION;
      profile.termsAcceptedAt = FieldValue.serverTimestamp();
    }

    transaction.set(ref, { ...carriedOver, ...profile }, { merge: true });

    // What the record holds after this write, for the app to show.
    return { ...(current.exists ? current.data() : {}), ...carriedOver, ...profile };
  });

  // Posts show the poster's real name (owner decision): a new name is copied onto their
  // live jobs, and updatedAt makes the cached lists pick it up.
  if (profile.displayName && previousName && profile.displayName !== previousName) {
    const jobs = await db.collection("jobs").where("posterId", "==", uid).limit(500).get();
    const live = jobs.docs.filter(doc => !doc.data().removed);
    for (let i = 0; i < live.length; i += 400) {
      const batch = db.batch();
      const now = Date.now();
      live.slice(i, i + 400).forEach(doc => batch.update(doc.ref, { posterName: profile.displayName, updatedAt: now }));
      await batch.commit();
    }
  }

  // The app keeps its profile in memory only, so it shows these saved values after a reload.
  return {
    success: true,
    uid,
    role,
    collection: "users",
    profile: {
      displayName: saved.displayName || "",
      phone: saved.phone || "",
      photoURL: saved.photoURL || "",
      photoRemoved: saved.photoRemoved === true,
      status: saved.status || "active",
      termsVersion: saved.termsVersion || "",
      // Set while the account waits to be deleted (owner decision: 7 days).
      deleteAfter: Number(saved.deleteAfter) || null
    }
  };
});
