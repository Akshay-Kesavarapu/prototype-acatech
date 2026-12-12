const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const {
  getFirestore,
  FieldValue
} = require("firebase-admin/firestore");

const { getStorage } = require("firebase-admin/storage");

initializeApp();
setGlobalOptions({ region: "asia-south1", maxInstances: 5 });

const STARTING_COINS = 30;
const MESSAGE_COST = 1;

function requireAuth(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }
  return request.auth.uid;
}

function walletRef(db, uid) {
  return db.collection("wallets").doc(uid);
}

function ledgerRef(db, uid) {
  return walletRef(db, uid).collection("ledger");
}

// Existing group creation — preserved.
exports.createGroup = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in before creating a group.");
  }

  const role = request.auth.token.role;
  if (role !== "admin" && role !== "super-admin") {
    throw new HttpsError("permission-denied", "Only staff can create groups.");
  }

  const name = typeof request.data?.name === "string"
    ? request.data.name.trim()
    : "";
  const type = request.data?.type;

  if (name.length < 2 || name.length > 80) {
    throw new HttpsError("invalid-argument", "Group name must contain 2 to 80 characters.");
  }
  if (type !== "technical" && type !== "non-technical") {
    throw new HttpsError("invalid-argument", "Group type must be technical or non-technical.");
  }

  try {
    const db = getFirestore();
    const ref = db.collection("groups").doc();
    const now = Date.now();

    const group = {
      name,
      type,
      createdBy: request.auth.uid,
      createdAt: now,
      updatedAt: now
    };

    await ref.create(group);
    return { success: true, group: { id: ref.id, ...group } };
  } catch (error) {
    console.error("Group creation failed:", error);
    throw new HttpsError("internal", "Could not create the group. Please try again.");
  }
});

// Creates the wallet once. Existing balances are never reset.
exports.ensureMyWallet = onCall(async (request) => {
  const uid = requireAuth(request);
  const db = getFirestore();
  const ref = walletRef(db, uid);

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      transaction.create(ref, {
        uid,
        coins: STARTING_COINS,
        initialized: true,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      const entry = ledgerRef(db, uid).doc();
      transaction.create(entry, {
        type: "welcome",
        amount: STARTING_COINS,
        note: "Welcome bonus",
        createdAt: FieldValue.serverTimestamp()
      });
    }
  });

  const snapshot = await ref.get();
  return {
    success: true,
    coins: snapshot.data()?.coins ?? 0
  };
});

// Returns the signed-in user's balance and recent ledger.
exports.getMyWallet = onCall(async (request) => {
  const uid = requireAuth(request);
  const db = getFirestore();
  const ref = walletRef(db, uid);
  const snapshot = await ref.get();

  if (!snapshot.exists) {
    throw new HttpsError("failed-precondition", "Wallet is not initialized. Please refresh and try again.");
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

// Shared atomic coin deduction, also usable for existing paid job posts.
exports.spendCoins = onCall(async (request) => {
  const uid = requireAuth(request);
  const amount = Number(request.data?.amount);
  const note = typeof request.data?.note === "string"
    ? request.data.note.trim().slice(0, 200)
    : "Coin spend";

  if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
    throw new HttpsError("invalid-argument", "Invalid coin amount.");
  }

  const db = getFirestore();
  const ref = walletRef(db, uid);
  const entry = ledgerRef(db, uid).doc();

  const coins = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new HttpsError("failed-precondition", "Wallet is not initialized. Please refresh and try again.");
    }

    const balance = Number(snapshot.data().coins || 0);
    if (balance < amount) {
      throw new HttpsError("failed-precondition", "Insufficient coins. Please top up your wallet.");
    }

    const nextBalance = balance - amount;

    transaction.update(ref, {
      coins: nextBalance,
      updatedAt: FieldValue.serverTimestamp()
    });

    transaction.create(entry, {
      type: "spend",
      amount: -amount,
      note,
      createdAt: FieldValue.serverTimestamp()
    });

    return nextBalance;
  });

  return { success: true, coins };
});


// Creates a job and deducts its posting fee atomically.
exports.createJob = onCall(async (request) => {
  const uid = requireAuth(request);
  const data = request.data || {};

  const title = typeof data.title === "string" ? data.title.trim() : "";
  const groupId = typeof data.groupId === "string" ? data.groupId.trim() : "";

  if (!title || title.length > 120) {
    throw new HttpsError("invalid-argument", "Job title must contain 1 to 120 characters.");
  }

  if (data.skills !== undefined && !Array.isArray(data.skills)) {
    throw new HttpsError("invalid-argument", "Skills must be a list.");
  }

  const skills = (data.skills || [])
    .filter(skill => typeof skill === "string")
    .map(skill => skill.trim())
    .filter(Boolean)
    .slice(0, 30);

  const spotsTotal = Number.parseInt(data.spotsTotal ?? 0, 10);

  if (!Number.isInteger(spotsTotal) || spotsTotal < 0 || spotsTotal > 10000) {
    throw new HttpsError("invalid-argument", "Invalid number of available spots.");
  }

  const db = getFirestore();
  const wallet = walletRef(db, uid);
  const jobRef = db.collection("jobs").doc();
  const ledgerEntry = ledgerRef(db, uid).doc();
  const groupRef = groupId ? db.collection("groups").doc(groupId) : null;

  const job = await db.runTransaction(async (transaction) => {
    const walletSnapshot = await transaction.get(wallet);

    if (!walletSnapshot.exists) {
      throw new HttpsError("failed-precondition", "Wallet is not initialized. Please refresh.");
    }

    if (groupRef) {
      const groupSnapshot = await transaction.get(groupRef);

      if (!groupSnapshot.exists) {
        throw new HttpsError("not-found", "The selected group could not be found.");
      }
    }

    const balance = Number(walletSnapshot.data().coins || 0);

    if (balance < 1) {
      throw new HttpsError("failed-precondition", "You need at least 1 coin to post a job.");
    }

    const now = Date.now();
    const nextBalance = balance - 1;

    const newJob = {
      id: jobRef.id,
      posterId: uid,
      groupId: groupId || null,
      title,
      location: typeof data.location === "string" ? data.location.trim().slice(0, 150) : "",
      skills,
      spotsTotal,
      spotsFilled: 0,
      postType: data.postType === "template" ? "template" : "form",
      template: typeof data.template === "string" ? data.template.trim().slice(0, 5000) : "",
      pay: typeof data.pay === "string" ? data.pay.trim().slice(0, 150) : "",
      endDate: typeof data.endDate === "string" ? data.endDate.trim().slice(0, 50) : "",
      createdAt: now,
      lastActivity: now,
      closed: false,
      removed: false
    };

    transaction.update(wallet, {
      coins: nextBalance,
      updatedAt: FieldValue.serverTimestamp()
    });

    transaction.create(jobRef, newJob);

    transaction.create(ledgerEntry, {
      type: "spend",
      amount: -1,
      note: `Post: ${title}`,
      jobId: jobRef.id,
      createdAt: FieldValue.serverTimestamp()
    });

    return { job: newJob, coins: nextBalance };
  });

  return {
    success: true,
    job: job.job,
    coins: job.coins
  };
});

// Returns published jobs to authenticated users.
exports.getPublicJobs = onCall(async (request) => {
  requireAuth(request);

  const db = getFirestore();
  const snapshot = await db.collection("jobs")
    .orderBy("createdAt", "desc")
    .limit(500)
    .get();

  const jobs = snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));

  return { success: true, jobs };
});


// Any authenticated user can send a message to an existing group.
exports.sendGroupMessage = onCall(async (request) => {
  const uid = requireAuth(request);
  const groupId = typeof request.data?.groupId === "string"
    ? request.data.groupId.trim()
    : "";
  const messageText = typeof request.data?.text === "string"
    ? request.data.text.trim()
    : "";

  if (!groupId) {
    throw new HttpsError("invalid-argument", "Group is required.");
  }
  if (!messageText || messageText.length > 1000) {
    throw new HttpsError("invalid-argument", "Message must contain 1 to 1000 characters.");
  }

  const db = getFirestore();
  const groupRef = db.collection("groups").doc(groupId);
  const wallet = walletRef(db, uid);
  const messageRef = groupRef.collection("messages").doc();
  const ledgerEntry = ledgerRef(db, uid).doc();

  const result = await db.runTransaction(async (transaction) => {
    const [groupSnapshot, walletSnapshot] = await Promise.all([
      transaction.get(groupRef),
      transaction.get(wallet)
    ]);

    if (!groupSnapshot.exists) {
      throw new HttpsError("not-found", "This group could not be found.");
    }
    if (!walletSnapshot.exists) {
      throw new HttpsError("failed-precondition", "Wallet is not initialized. Please refresh and try again.");
    }

    const balance = Number(walletSnapshot.data().coins || 0);
    if (balance < MESSAGE_COST) {
      throw new HttpsError("failed-precondition", "You need at least 1 coin to send a message.");
    }

    const nextBalance = balance - MESSAGE_COST;
    const senderName =
      request.auth.token.name ||
      request.auth.token.email?.split("@")[0] ||
      "Member";

    transaction.update(wallet, {
      coins: nextBalance,
      updatedAt: FieldValue.serverTimestamp()
    });

    transaction.create(messageRef, {
      uid,
      displayName: senderName,
      text: messageText,
      cost: MESSAGE_COST,
      createdAt: FieldValue.serverTimestamp()
    });

    transaction.create(ledgerEntry, {
      type: "group_message",
      amount: -MESSAGE_COST,
      note: `Message in ${groupSnapshot.data().name || "group"}`,
      groupId,
      messageId: messageRef.id,
      createdAt: FieldValue.serverTimestamp()
    });

    return {
      messageId: messageRef.id,
      coins: nextBalance,
      displayName: senderName
    };
  });

  return {
    success: true,
    message: {
      id: result.messageId,
      uid,
      displayName: result.displayName,
      text: messageText,
      cost: MESSAGE_COST,
      createdAt: Date.now()
    },
    coins: result.coins
  };
});

// Reads group messages through the authenticated backend.
exports.getGroupMessages = onCall(async (request) => {
  requireAuth(request);

  const groupId = typeof request.data?.groupId === "string"
    ? request.data.groupId.trim()
    : "";

  if (!groupId) {
    throw new HttpsError("invalid-argument", "Group is required.");
  }

  const db = getFirestore();
  const groupRef = db.collection("groups").doc(groupId);
  const groupSnapshot = await groupRef.get();

  if (!groupSnapshot.exists) {
    throw new HttpsError("not-found", "This group could not be found.");
  }

  const snapshot = await groupRef.collection("messages")
    .orderBy("createdAt", "desc")
    .limit(100)
    .get();

  const messages = snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data(),
    createdAt: doc.data().createdAt?.toMillis?.() ?? Date.now()
  })).reverse();

  return { success: true, messages };
});

// Only a super-admin can grant coins to another account.
exports.grantCoins = onCall(async (request) => {
  const uid = requireAuth(request);

  if (request.auth.token.role !== "super-admin") {
    throw new HttpsError("permission-denied", "Only Super-Admin can grant coins.");
  }

  const targetUid = typeof request.data?.targetUid === "string"
    ? request.data.targetUid.trim()
    : "";
  const amount = Number(request.data?.amount);
  const reason = typeof request.data?.reason === "string"
    ? request.data.reason.trim().slice(0, 200)
    : "";

  if (!targetUid || targetUid === uid) {
    throw new HttpsError("invalid-argument", "Choose a valid target account.");
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000) {
    throw new HttpsError("invalid-argument", "Amount must be between 1 and 10000.");
  }
  if (!reason) {
    throw new HttpsError("invalid-argument", "A reason is required.");
  }

  const db = getFirestore();
  const accountRefs = [
    db.collection("users").doc(targetUid),
    db.collection("admins").doc(targetUid),
    db.collection("superAdmins").doc(targetUid)
  ];
  const targetWallet = walletRef(db, targetUid);
  const entry = ledgerRef(db, targetUid).doc();

  const newBalance = await db.runTransaction(async (transaction) => {
    const [userSnap, adminSnap, superAdminSnap, walletSnap] =
      await Promise.all(accountRefs.map(ref => transaction.get(ref)).concat([
        transaction.get(targetWallet)
      ]));

    if (!userSnap.exists && !adminSnap.exists && !superAdminSnap.exists) {
      throw new HttpsError("not-found", "Target account was not found.");
    }

    const currentBalance = walletSnap.exists
      ? Number(walletSnap.data().coins || 0)
      : STARTING_COINS;
    const nextBalance = currentBalance + amount;

    if (!walletSnap.exists) {
      transaction.create(targetWallet, {
        uid: targetUid,
        coins: nextBalance,
        initialized: true,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      const welcomeEntry = ledgerRef(db, targetUid).doc();
      transaction.create(welcomeEntry, {
        type: "welcome",
        amount: STARTING_COINS,
        note: "Welcome bonus",
        createdAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.update(targetWallet, {
        coins: nextBalance,
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    transaction.create(entry, {
      type: "grant",
      amount,
      note: reason,
      grantedBy: uid,
      createdAt: FieldValue.serverTimestamp()
    });

    return nextBalance;
  });

  return { success: true, coins: newBalance };
});


// Register a private resume file after verifying its Storage object.
exports.saveDriveFileMetadata = onCall(async (request) => {
  const uid = requireAuth(request);

  const fileId = String(request.data?.fileId || "").trim();
  const name = String(request.data?.name || "").trim();
  const size = Number(request.data?.size);
  const contentType = String(request.data?.contentType || "");

  if (!/^[A-Za-z0-9_-]{1,128}$/.test(fileId)) {
    throw new HttpsError("invalid-argument", "Invalid file ID.");
  }

  const allowedExtensions = [
    ".pdf", ".jpg", ".jpeg", ".png", ".doc", ".docx"
  ];

  const extension = name.toLowerCase().match(/\.[^.]+$/)?.[0];

  if (!name || name.length > 255 || !allowedExtensions.includes(extension)) {
    throw new HttpsError("invalid-argument", "Unsupported file name or type.");
  }

  if (!Number.isSafeInteger(size) || size <= 0 || size >= 10 * 1024 * 1024) {
    throw new HttpsError("invalid-argument", "File must be smaller than 10 MB.");
  }

  const storagePath = `drive/${uid}/${fileId}`;
  const bucket = getStorage().bucket(
  "hiretrainers-acatechnologies.firebasestorage.app"
);
  const file = bucket.file(storagePath);

  let objectMetadata;

  try {
    [objectMetadata] = await file.getMetadata();
  } catch (error) {
    throw new HttpsError("not-found", "Uploaded file was not found in Storage.");
  }

  const actualSize = Number(objectMetadata.size || 0);
  const customMetadata = objectMetadata.metadata || {};

  if (
    actualSize !== size ||
    customMetadata.ownerUid !== uid ||
    customMetadata.fileId !== fileId
  ) {
    throw new HttpsError("permission-denied", "Uploaded file verification failed.");
  }

  const db = getFirestore();
  const fileRef = db
    .collection("driveFiles")
    .doc(uid)
    .collection("files")
    .doc(fileId);

  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(fileRef);

    if (existing.exists) {
      throw new HttpsError("already-exists", "This file is already registered.");
    }

    transaction.create(fileRef, {
      id: fileId,
      ownerId: uid,
      name,
      size: actualSize,
      contentType: objectMetadata.contentType || contentType,
      storagePath,
      hidden: false,
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return {
    success: true,
    fileId,
    storagePath
  };
});


// Submit a job application securely.
exports.createJobApplication = onCall(async (request) => {
  const uid = requireAuth(request);

  const jobId = String(request.data?.jobId || "").trim();
  const fileId = String(request.data?.fileId || "").trim();

  if (!jobId || !fileId) {
    throw new HttpsError(
      "invalid-argument",
      "Job and resume are required."
    );
  }

  const db = getFirestore();

  const jobRef = db.collection("jobs").doc(jobId);
  const resumeRef = db
    .collection("driveFiles")
    .doc(uid)
    .collection("files")
    .doc(fileId);

  // One application per applicant per job.
  const applicationRef = jobRef
    .collection("applications")
    .doc(uid);


  const now = Date.now();

  const application = await db.runTransaction(async (transaction) => {
    // Read all documents before writing.
    const jobSnapshot = await transaction.get(jobRef);
    const resumeSnapshot = await transaction.get(resumeRef);
    const existingApplication = await transaction.get(applicationRef);

    if (!jobSnapshot.exists) {
      throw new HttpsError("not-found", "This job no longer exists.");
    }

    if (!resumeSnapshot.exists) {
      throw new HttpsError(
        "not-found",
        "The selected resume was not found in your Resume Drive."
      );
    }

    if (existingApplication.exists) {
      throw new HttpsError(
        "already-exists",
        "You have already applied for this job."
      );
    }

    const job = jobSnapshot.data();
    const resume = resumeSnapshot.data();

    if (resume.ownerId !== uid) {
      throw new HttpsError(
        "permission-denied",
        "You can only apply using your own resume."
      );
    }

    if (job.posterId === uid) {
      throw new HttpsError(
        "permission-denied",
        "You cannot apply to your own job."
      );
    }

    if (job.closed || job.removed) {
      throw new HttpsError(
        "failed-precondition",
        "This job is no longer accepting applications."
      );
    }

    const capacity = Math.max(1, Number(job.spotsTotal) || 0);
    const filled = Number(job.spotsFilled) || 0;

    if (filled >= capacity) {
      throw new HttpsError(
        "failed-precondition",
        "All positions for this job are filled."
      );
    }

          const newApplication = {
        id: uid,
        jobId,
        applicantId: uid,
        posterId: job.posterId,
        fileId,
        resumeName: resume.name,
        status: "Under review",
        appliedAt: now,
        lastActivity: now,
        seenByPoster: false
      };

      transaction.create(applicationRef, {
        ...newApplication,
        createdAt: FieldValue.serverTimestamp()
      });


    transaction.update(jobRef, {
      lastActivity: FieldValue.serverTimestamp()
    });

    const posterNotificationRef = db
      .collection("notifications")
      .doc(job.posterId)
      .collection("items")
      .doc();

    transaction.create(posterNotificationRef, {
      id: posterNotificationRef.id,
      userId: job.posterId,
      type: "application",
      title: "New job application",
      message: `Someone applied for ${job.title || "your job"}.`,
      jobId,
      applicationId: uid,
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });

    return newApplication;
  });

  return {
    success: true,
    application
  };
});

