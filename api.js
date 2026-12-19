
/**
 * HireTrainers Client Data Adapter (api.js)
 *
 * Firebase-backed features:
 * - Wallet initialization, balance and coin spending
 * - Job creation and public job listing
 * - Group creation and group messaging
 * - Private Resume Drive
 * - Job application submission
 *
 * Remaining local-only features:
 * - Trainings and enrolments
 * - Referral system
 * - Reports and report moderation
 * - Application listing
 */

(function(window) {
  'use strict';

  function delay(ms = 180) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function uid() {
    return 'id_' + Math.random().toString(36).substr(2, 9) + '_' + Date.now().toString(36);
  }

  function createInitialData() {
    return {
      users: [],
      groups: [],
      jobs: [],
      applications: [],
      trainings: [],
      privateLinks: {},
      enrollments: {},
      ledger: [],
      auditLog: [],
      driveFiles: [],
      notifications: [],
      reports: [],
      messages: []
    };
  }

  let DB = createInitialData();
  let currentUserId = null;
  let testModeOverride = null;
  let firebaseDataModulesPromise = null;

  async function getFirebaseDataModules() {
    if (!firebaseDataModulesPromise) {
      firebaseDataModulesPromise = Promise.all([
        import('./firebase.js'),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js'),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js'),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js')
      ]).then(([config, firestore, functionsApi, storageApi]) => ({
        ...config,
        ...firestore,
        ...functionsApi,
        storageApi
      }));
    }

    return firebaseDataModulesPromise;
  }

  // Job post attachments: allowed types by extension (some browsers leave file.type empty).
  const JOB_ATTACHMENT_TYPES = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  };
  function jobAttachmentType(file) {
    const extension = (file?.name || '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || '';
    return JOB_ATTACHMENT_TYPES[extension] || '';
  }
  const uploadedJobFiles = new Set();

  // Calls a Cloud Function and returns its data. Throws the server's error.
  async function callServer(name, payload = {}) {
    const { functions, httpsCallable } = await getFirebaseDataModules();
    const result = await httpsCallable(functions, name)(payload);
    return result.data || {};
  }

  // Server status words -> the labels the screens already use.
  const APPLICATION_LABELS = {
    applied: 'Under review',
    accepted: 'Accepted',
    rejected: 'Rejected',
    withdrawn: 'Withdrawn'
  };

  // The server keys an application by applicant ID inside its job, so one person's
  // applications to two jobs share that ID. The screens need one unique ID per application.
  function toUiApplication(app) {
    return {
      ...app,
      id: `${app.jobId}_${app.applicantId}`,
      status: APPLICATION_LABELS[app.status] || app.status
    };
  }

  const API = {

    // ─────────────────────────────────────────────
    // Session Management
    // ─────────────────────────────────────────────

    setCurrentUser(profile) {
      if (!profile || !profile.id) {
        currentUserId = null;
        return;
      }

      currentUserId = profile.id;

      const index = DB.users.findIndex(user => user.id === profile.id);

      if (index >= 0) {
        DB.users[index] = clone(profile);
      } else {
        DB.users.push(clone(profile));
      }
    },

    async getCurrentUser() {
      await delay(30);

      if (!currentUserId) return null;

      const user = DB.users.find(u => u.id === currentUserId);

      return user ? clone(user) : null;
    },

    async signIn(email, password) {
      await delay(180);

      return {
        ok: false,
        error: 'Sign-in is handled by the configured authentication provider.'
      };
    },

    async signOut() {
      await delay(50);
      currentUserId = null;

      return { ok: true };
    },

    // ─────────────────────────────────────────────
    // KYC Verification (currently local-only)
    // ─────────────────────────────────────────────

    async verifyKyc(userId, docDetails = {}) {
      await delay(250);

      const targetId = userId || currentUserId;
      const user = DB.users.find(u => u.id === targetId);

      if (!user) return { ok: false, error: 'User not found' };

      user.kycVerified = true;
      user.verified = true;
      user.kycStatus = 'Verified';

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'kyc_verified',
        detail: `KYC verified for ${user.displayName} (${docDetails.docType || 'Aadhaar'})`
      });

      return { ok: true, user: clone(user) };
    },

    // ─────────────────────────────────────────────
    // Trainings & Enrolment (currently local-only)
    // ─────────────────────────────────────────────

    async getTrainings() {
      await delay(120);

      return DB.trainings.map(t => {
        const item = clone(t);
        delete item.privateLink;
        return item;
      });
    },

    async getTraining(trainingId) {
      await delay(100);

      const training = DB.trainings.find(t => t.id === trainingId);

      if (!training) return null;

      return clone(training);
    },

    async getTrainingLink(trainingId) {
      await delay(120);

      if (!currentUserId) {
        return { ok: false, error: 'Authentication required' };
      }

      const key = `${trainingId}_${currentUserId}`;
      const enr = DB.enrollments[key];

      if (!enr || enr.status !== 'paid') {
        return {
          ok: false,
          error: 'Paid enrollment required to unlock session link.'
        };
      }

      const link = DB.privateLinks[trainingId];

      if (!link) {
        return {
          ok: false,
          error: 'Session link not yet published for this training.'
        };
      }

      return { ok: true, link };
    },

    async enrollTraining(trainingId) {
      await delay(250);

      if (!currentUserId) {
        return { ok: false, error: 'Please sign in to enroll.' };
      }

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user) return { ok: false, error: 'User not found' };

      if (user.role === 'super-admin') {
        return {
          ok: false,
          error: 'Super-admin cannot enroll as a learner.'
        };
      }

      // KYC is optional (owner decision): it never blocks enrolling.

      const training = DB.trainings.find(t => t.id === trainingId);

      if (!training) return { ok: false, error: 'Training not found' };

      if (training.status === 'hidden') {
        return {
          ok: false,
          error: 'Training is not open for enrollment.'
        };
      }

      if (training.seats !== null && training.enrolledCount >= training.seats) {
        return {
          ok: false,
          error: 'This training is fully booked.'
        };
      }

      const key = `${trainingId}_${currentUserId}`;

      if (DB.enrollments[key] && DB.enrollments[key].status === 'paid') {
        return {
          ok: false,
          error: 'You are already enrolled in this training.'
        };
      }

      DB.enrollments[key] = {
        status: 'paid',
        paidAt: Date.now()
      };

      training.enrolledCount = (training.enrolledCount || 0) + 1;

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'training_enrolled',
        detail: `Enrolled in ${training.title} (₹${training.priceInr})`
      });

      return {
        ok: true,
        enrollment: clone(DB.enrollments[key]),
        training: clone(training),
        link: DB.privateLinks[trainingId]
      };
    },

    async getEnrollment(trainingId, userId) {
      await delay(80);

      const uidToCheck = userId || currentUserId;

      if (!uidToCheck) return null;

      const key = `${trainingId}_${uidToCheck}`;

      return DB.enrollments[key] ? clone(DB.enrollments[key]) : null;
    },

    async getMyLearning(userId) {
      await delay(120);

      const uidToCheck = userId || currentUserId;

      if (!uidToCheck) return [];

      const enrolledTrainings = [];

      for (const t of DB.trainings) {
        const key = `${t.id}_${uidToCheck}`;
        const enr = DB.enrollments[key];

        if (enr && enr.status === 'paid') {
          const item = clone(t);
          item.enrollment = clone(enr);
          item.privateLink = DB.privateLinks[t.id];
          enrolledTrainings.push(item);
        }
      }

      return enrolledTrainings;
    },

    async duplicateTraining(trainingId) {
      await delay(150);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Not allowed: Staff privileges required.'
        };
      }

      const source = DB.trainings.find(t => t.id === trainingId);

      if (!source) return { ok: false, error: 'Training not found' };

      const newTraining = clone(source);
      newTraining.id = uid();
      newTraining.title = 'Copy of ' + source.title;
      newTraining.status = 'draft';
      newTraining.enrolledCount = 0;
      newTraining.createdAt = Date.now();

      const idx = DB.trainings.findIndex(t => t.id === trainingId);

      DB.trainings.splice(idx + 1, 0, newTraining);

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'duplicate_training',
        detail: `Duplicated training: "${source.title}" -> "${newTraining.title}"`
      });

      return { ok: true, training: clone(newTraining) };
    },

    async toggleHideTraining(trainingId) {
      await delay(150);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Not allowed: Staff privileges required.'
        };
      }

      const training = DB.trainings.find(t => t.id === trainingId);

      if (!training) return { ok: false, error: 'Training not found' };

      const willHide = training.status !== 'hidden';

      training.status = willHide ? 'hidden' : 'published';

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: willHide ? 'hide_training' : 'unhide_training',
        detail: `${willHide ? 'Hid' : 'Unhid'} training: "${training.title}"`
      });

      return {
        ok: true,
        status: training.status,
        training: clone(training)
      };
    },

    async deleteTraining(trainingId) {
      await delay(180);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Not allowed: Staff privileges required.'
        };
      }

      const idx = DB.trainings.findIndex(t => t.id === trainingId);

      if (idx === -1) return { ok: false, error: 'Training not found' };

      const training = DB.trainings[idx];
      const enrolledCount = training.enrolledCount || 0;

      DB.trainings.splice(idx, 1);
      delete DB.privateLinks[trainingId];

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'delete_training',
        detail: `Deleted training: "${training.title}" (had ${enrolledCount} enrolled learners)`
      });

      return { ok: true };
    },

    async getEnrolledCount(trainingId) {
      await delay(100);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Not allowed: Staff privileges required.'
        };
      }

      const training = DB.trainings.find(t => t.id === trainingId);

      if (!training) return { ok: false, error: 'Training not found' };

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'view_enrolled_count',
        detail: `Viewed enrolled count (${training.enrolledCount || 0}) for training: "${training.title}"`
      });

      return {
        ok: true,
        count: training.enrolledCount || 0,
        title: training.title
      };
    },

    // ─────────────────────────────────────────────
    // Profile Management (name and phone are saved to users/{uid} on the server)
    // ─────────────────────────────────────────────

    async updateProfile(userId, { displayName, phone, photo } = {}) {
      const targetId = userId || currentUserId;

      if (!targetId) return { ok: false, error: 'Authentication required' };

      const user = DB.users.find(u => u.id === targetId);

      if (!user) return { ok: false, error: 'User not found' };

      // Work out the new values first; change nothing until the server has saved them.
      const next = {
        displayName: user.displayName,
        phone: user.phone,
        photo: user.photo
      };

      if (displayName !== undefined) {
        const cleanName = (displayName || '').trim();

        if (cleanName.length < 2 || cleanName.length > 60) {
          return {
            ok: false,
            error: 'Name must be between 2 and 60 characters.'
          };
        }

        next.displayName = cleanName;
      }

      if (phone !== undefined) {
        const digits = (phone || '').replace(/\D/g, '');

        const cleanDigits =
          (digits.length === 12 && digits.startsWith('91'))
            ? digits.slice(2)
            : digits;

        if (!/^[6-9]\d{9}$/.test(cleanDigits)) {
          return {
            ok: false,
            error: 'Please enter a valid 10-digit Indian mobile number.'
          };
        }

        next.phone = cleanDigits;
      }

      if (photo !== undefined) {
        next.photo = photo;
      }

      // Save to users/{uid} on the server; before this, the change was lost on reload.
      // The server keeps only https photo links; any other photo stays on this device.
      try {
        const { functions, httpsCallable } = await getFirebaseDataModules();
        const syncMyAccount = httpsCallable(functions, 'syncMyAccount');
        await syncMyAccount({
          displayName: next.displayName || '',
          phone: next.phone || '',
          photoURL:
            typeof next.photo === 'string' && next.photo.startsWith('https://') ? next.photo : ''
        });
      } catch (error) {
        console.error('Saving profile failed:', error);
        return {
          ok: false,
          error: error?.message || 'Could not save your profile. Please try again.'
        };
      }

      Object.assign(user, next);

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'profile_update',
        detail: `Updated profile details: ${user.displayName}`
      });

      return { ok: true, user: clone(user) };
    },

    async deleteAccount(userId) {
      await delay(200);

      const targetId = userId || currentUserId;

      if (!targetId) return { ok: false, error: 'Authentication required' };

      const idx = DB.users.findIndex(u => u.id === targetId);

      if (idx === -1) return { ok: false, error: 'User not found' };

      const user = DB.users[idx];

      DB.users.splice(idx, 1);
      DB.jobs = DB.jobs.filter(j => j.posterId !== targetId);
      DB.applications = DB.applications.filter(a => a.applicantId !== targetId);
      DB.ledger = DB.ledger.filter(l => l.userId !== targetId);

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'delete_account',
        detail: `Permanently deleted account: ${user.email} (${user.displayName})`
      });

      if (currentUserId === targetId) {
        currentUserId = null;
      }

      return { ok: true };
    },

    async logAudit(action, detail) {
      await delay(50);

      const user = DB.users.find(u => u.id === currentUserId);

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user ? user.email : 'system',
        action,
        detail
      });

      return { ok: true };
    },

    // ─────────────────────────────────────────────
    // Wallet & Coins (Firebase)
    // ─────────────────────────────────────────────

    async ensureMyWallet() {
      try {
        const { functions, httpsCallable } = await getFirebaseDataModules();

        const call = httpsCallable(functions, 'ensureMyWallet');
        const result = await call({});

        return {
          ok: true,
          coins: result.data?.coins ?? 0
        };
      } catch (error) {
        console.error('Wallet initialization failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not initialize wallet.'
        };
      }
    },

    async getWallet(userId) {
      try {
        if (userId && userId !== currentUserId) {
          return {
            ok: false,
            error: 'You can only access your own wallet.'
          };
        }

        const { functions, httpsCallable } = await getFirebaseDataModules();

        const call = httpsCallable(functions, 'getMyWallet');
        const result = await call({});

        const data = result.data || {};

        const ledger = (data.ledger || []).map(entry => ({
          id: entry.id,
          userId: currentUserId,
          type: entry.type,
          amount: entry.amount,
          note: entry.note || '',
          at: entry.createdAt?.toMillis?.() || Date.now()
        }));

        const user = DB.users.find(u => u.id === currentUserId);

        if (user) {
          user.coins = Number(data.coins || 0);
        }

        DB.ledger = [
          ...DB.ledger.filter(entry => entry.userId !== currentUserId),
          ...ledger
        ];

        return {
          ok: true,
          coins: Number(data.coins || 0),
          ledger: clone(ledger)
        };
      } catch (error) {
        console.error('Wallet fetch failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not load wallet.'
        };
      }
    },

    async purchaseCoins() {
      return {
        ok: false,
        error: 'Coming soon! Coin purchases will be available in a future update.'
      };
    },

    async deductCoins(userId, amount, note = '') {
      try {
        if (userId && userId !== currentUserId) {
          return {
            ok: false,
            error: 'You can only spend coins from your own wallet.'
          };
        }

        const { functions, httpsCallable } = await getFirebaseDataModules();

        const call = httpsCallable(functions, 'spendCoins');

        const result = await call({
          amount: Number(amount),
          note: String(note || 'Coin deduction')
        });

        const user = DB.users.find(u => u.id === currentUserId);

        if (user) {
          user.coins = Number(result.data?.coins || 0);
        }

        return {
          ok: true,
          coins: Number(result.data?.coins || 0)
        };
      } catch (error) {
        console.error('Coin deduction failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not deduct coins.'
        };
      }
    },

    // ─────────────────────────────────────────────
    // Jobs & Postings (Firebase)
    // ─────────────────────────────────────────────

    // First page of the Jobs list (20 newest open jobs). Kept for older callers.
    async getJobs() {
      const page = await this.getJobsPage();
      if (page.ok) DB.jobs = clone(page.jobs);
      return clone(DB.jobs);
    },

    // Jobs page, 20 at a time. Pass the previous answer's nextCursor for the next 20.
    async getJobsPage(cursor) {
      try {
        const data = await callServer('getPublicJobs', cursor ? { cursor } : {});
        return { ok: true, jobs: data.jobs || [], nextCursor: data.nextCursor || null };
      } catch (error) {
        console.error('Loading jobs failed:', error);
        return { ok: false, error: error?.message || 'Could not load jobs.' };
      }
    },

    // A group's posts, newest first. No "before": today's posts (at least 25).
    // Pass the previous answer's nextCursor as "before" for 20 older posts.
    async getGroupJobs(groupId, before) {
      try {
        const data = await callServer('getGroupJobs', before ? { groupId, before } : { groupId });
        return { ok: true, jobs: data.jobs || [], nextCursor: data.nextCursor || null };
      } catch (error) {
        if (error?.details?.reason === 'JOIN_REQUIRED') {
          return { ok: false, joinRequired: true, error: error.message };
        }
        console.error('Loading group posts failed:', error);
        return { ok: false, error: error?.message || 'Could not load posts.' };
      }
    },

    // Join or leave a group (owner decision: join to read and post; staff see every group).
    async joinGroup(groupId) {
      try {
        const data = await callServer('joinGroup', { groupId });
        return { ok: true, memberCount: data.memberCount || 0 };
      } catch (error) {
        console.error('Joining the group failed:', error);
        return { ok: false, error: error?.message || 'Could not join the group.' };
      }
    },

    async leaveGroup(groupId) {
      try {
        await callServer('leaveGroup', { groupId });
        return { ok: true };
      } catch (error) {
        console.error('Leaving the group failed:', error);
        return { ok: false, error: error?.message || 'Could not leave the group.' };
      }
    },

    // The signed-in person's own jobs (for "My postings").
    async getMyJobs() {
      try {
        const data = await callServer('getMyJobs');
        return data.jobs || [];
      } catch (error) {
        console.error('Loading my postings failed:', error);
        return null;
      }
    },

    async getJob(id) {
      const jobs = await this.getJobs();

      const job = jobs.find(item => item.id === id);

      return job ? clone(job) : null;
    },

    async postJob(jobData) {
      try {
        if (!currentUserId) {
          return { ok: false, error: 'Sign-in required' };
        }

        const { functions, httpsCallable, storage, storageApi, auth } = await getFirebaseDataModules();

        // Attachment (owner decision): uploaded first to jobFiles/{uid}/{requestId}, at most
        // 5 MB. A file cannot be replaced there, so a retry of the same post reuses the upload.
        let attachmentName = '';
        if (jobData.attachmentFile) {
          const file = jobData.attachmentFile;
          const contentType = jobAttachmentType(file);
          if (!contentType) throw new Error('Attach a PDF, JPG, PNG, XLSX, DOC or DOCX file.');
          if (!file.size || file.size > 5 * 1024 * 1024) throw new Error('The attachment must be at most 5 MB.');
          if (!jobData.requestId) throw new Error('Please try posting again.');
          const uidNow = auth?.currentUser?.uid || currentUserId;
          if (!uploadedJobFiles.has(jobData.requestId)) {
            await storageApi.uploadBytes(
              storageApi.ref(storage, `jobFiles/${uidNow}/${jobData.requestId}`), file, { contentType });
            uploadedJobFiles.add(jobData.requestId);
          }
          attachmentName = file.name;
        }

        const createJob = httpsCallable(functions, 'createJob');

        const result = await createJob({
          groupId: jobData.groupId || '',
          title: jobData.title,
          location: jobData.location || '',
          skills: jobData.skills || [],
          spotsTotal: jobData.spotsTotal || 0,
          postType: jobData.postType || 'form',
          template: jobData.template || '',
          pay: jobData.pay || '',
          endDate: jobData.endDate || '',
          // Same requestId = same post: the server never makes a duplicate.
          ...(jobData.requestId ? { requestId: jobData.requestId } : {}),
          ...(attachmentName ? { attachmentName } : {})
        });

        const data = result.data;

        if (!data?.success || !data.job) {
          return {
            ok: false,
            error: 'Job could not be published.'
          };
        }

        DB.jobs = DB.jobs.filter(job => job.id !== data.job.id);
        DB.jobs.unshift(data.job);

        const user = DB.users.find(item => item.id === currentUserId);

        if (user) {
          user.coins = data.coins;
        }

        DB.ledger.unshift({
          id: uid(),
          userId: currentUserId,
          type: 'spend',
          amount: -1,
          note: `Post: ${data.job.title}`,
          at: Date.now()
        });

        return {
          ok: true,
          job: clone(data.job),
          coins: data.coins
        };
      } catch (error) {
        console.error('Firebase postJob failed:', error);

        return {
          ok: false,
          error: error.message || 'Unable to publish job.'
        };
      }
    },

    // ─────────────────────────────────────────────
    // Groups (Firestore / Firebase)
    // ─────────────────────────────────────────────

    // Groups list from the server (cached there; works even when an ad blocker blocks
    // direct Firestore reads). Each group carries lastPostTitle, lastPostAt and postCount.
    async getGroups() {
      try {
        if (!currentUserId) return [];
        const data = await callServer('getGroups');
        DB.groups = data.groups || [];
        return clone(DB.groups);
      } catch (error) {
        console.error('Loading groups failed:', error);
        return null;
      }
    },

    // Staff change a group's description and/or icon (JPG or PNG, at most 1 MB).
    // changes: { description?, iconFile?, removeIcon? }
    async updateGroupInfo(groupId, changes = {}) {
      try {
        const { storage, storageApi } = await getFirebaseDataModules();
        const payload = { groupId };
        if (typeof changes.description === 'string') payload.description = changes.description.trim();
        if (changes.iconFile) {
          const file = changes.iconFile;
          if (!['image/jpeg', 'image/png'].includes(file.type)) throw new Error('The icon must be a JPG or PNG image.');
          if (!file.size || file.size > 1024 * 1024) throw new Error('The icon must be at most 1 MB.');
          const fileName = 'icon_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
          await storageApi.uploadBytes(storageApi.ref(storage, `groupIcons/${groupId}/${fileName}`), file,
            { contentType: file.type });
          payload.iconFileName = fileName;
        } else if (changes.removeIcon) {
          payload.removeIcon = true;
        }
        const data = await callServer('updateGroupInfo', payload);
        return { ok: true, group: data.group };
      } catch (error) {
        console.error('Updating the group failed:', error);
        return { ok: false, error: error?.message || 'Could not update the group.' };
      }
    },

    async createGroup({ name, type, description = '' } = {}) {
      const cleanName = typeof name === 'string' ? name.trim() : '';

      if (!cleanName) {
        return { ok: false, error: 'Group name is required.' };
      }

      if (!['technical', 'non-technical'].includes(type)) {
        return { ok: false, error: 'Choose a valid group type.' };
      }

      try {
        const { functions, httpsCallable } = await getFirebaseDataModules();

        const createGroupCall = httpsCallable(functions, 'createGroup');

        const result = await createGroupCall({
          name: cleanName,
          type,
          description: typeof description === 'string' ? description.trim() : ''
        });

        const group = result.data?.group;

        if (!result.data?.success || !group?.id) {
          return {
            ok: false,
            error: 'The server did not confirm group creation.'
          };
        }

        const index = DB.groups.findIndex(item => item.id === group.id);

        if (index >= 0) {
          DB.groups[index] = group;
        } else {
          DB.groups.unshift(group);
        }

        return { ok: true, group };
      } catch (error) {
        console.error('Create group failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not create the group.'
        };
      }
    },

    // ─────────────────────────────────────────────
    // Group Messaging & Wallet Administration
    // ─────────────────────────────────────────────

    // Group chat is off (owner decision): getGroupMessages / sendGroupMessage removed.

    // requestId makes the grant pay once even if the same request reaches the server twice.
    async grantCoins(targetUid, amount, reason, requestId) {
      try {
        const { functions, httpsCallable } = await getFirebaseDataModules();

        const call = httpsCallable(functions, 'grantCoins');

        const result = await call({
          targetUid,
          amount: Number(amount),
          reason: String(reason || '').trim(),
          requestId: requestId || crypto.randomUUID()
        });

        return {
          ok: !!result.data?.success,
          coins: Number(result.data?.coins || 0)
        };
      } catch (error) {
        console.error('Granting coins failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not grant coins.'
        };
      }
    },

    // ─────────────────────────────────────────────
    // Private Resume Drive (Firebase Storage)
    // ─────────────────────────────────────────────

    async uploadDriveFile(file) {
      try {
        if (!currentUserId) {
          throw new Error('Please sign in first.');
        }

        const {
          auth,
          storage,
          functions,
          httpsCallable,
          storageApi
        } = await getFirebaseDataModules();

        const uid = auth.currentUser?.uid;

        if (!uid || uid !== currentUserId) {
          throw new Error('Your Firebase session is not valid.');
        }

        const allowedExtensions = [
          '.pdf',
          '.jpg',
          '.jpeg',
          '.png',
          '.doc',
          '.docx'
        ];

        const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];

        if (!allowedExtensions.includes(extension)) {
          throw new Error('Unsupported file type.');
        }

        if (!file.size || file.size >= 10 * 1024 * 1024) {
          throw new Error('File must be smaller than 10 MB.');
        }

        const fileId = uid + '_' + Date.now() + '_' +
          Math.random().toString(36).slice(2, 8);

        const storagePath = `drive/${uid}/${fileId}`;

        const storageRef = storageApi.ref(storage, storagePath);

        await storageApi.uploadBytes(storageRef, file, {
          contentType: file.type || 'application/octet-stream',
          customMetadata: {
            ownerUid: uid,
            fileId
          }
        });

        const saveMetadata = httpsCallable(
          functions,
          'saveDriveFileMetadata'
        );

        const result = await saveMetadata({
          fileId,
          name: file.name,
          size: file.size,
          contentType: file.type || 'application/octet-stream'
        });

        if (!result.data?.success) {
          throw new Error('Could not register the uploaded file.');
        }

        return {
          ok: true,
          file: {
            id: fileId,
            ownerId: uid,
            name: file.name,
            size: file.size,
            contentType: file.type,
            storagePath,
            createdAt: Date.now(),
            hidden: false
          }
        };
      } catch (error) {
        console.error('Drive upload failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not upload your file.'
        };
      }
    },

    async getDriveFiles() {
      try {
        if (!currentUserId) return [];

        const { auth, db, collection, getDocs } =
          await getFirebaseDataModules();

        const uid = auth.currentUser?.uid;

        if (!uid || uid !== currentUserId) return [];

        const filesRef = collection(db, 'driveFiles', uid, 'files');

        const snapshot = await getDocs(filesRef);

        return snapshot.docs.map(doc => {
          const data = doc.data();

          return {
            ...data,
            id: doc.id,
            ownerId: uid,
            createdAt: data.createdAt?.toMillis?.() || Date.now()
          };
        });
      } catch (error) {
        console.error('Loading Drive files failed:', error);
        throw error;
      }
    },

    // Deletes one of my resumes. If it is attached to open applications the server answers
    // FILE_IN_USE first: { ok:false, inUse:[{ jobId, jobTitle, status }] }. Call again with
    // withdraw = true (after the person confirms) to withdraw them and delete the file.
    async deleteDriveFile(fileId, withdraw = false) {
      try {
        const data = await callServer('deleteDriveFile', { fileId, withdrawApplications: withdraw === true });
        return { ok: true, withdrawn: data.withdrawn || 0, usedBytes: data.usedBytes, quotaBytes: data.quotaBytes };
      } catch (error) {
        if (error?.details?.reason === 'FILE_IN_USE') {
          return { ok: false, inUse: error.details.applications || [] };
        }
        console.error('Deleting the file failed:', error);
        return { ok: false, error: error?.message || 'Could not delete the file.' };
      }
    },

    // ─────────────────────────────────────────────
    // Job Applications
    // ─────────────────────────────────────────────

    async createJobApplication(jobId, fileId) {
      try {
        if (!currentUserId) {
          return {
            ok: false,
            error: 'Please sign in first.'
          };
        }

        const { functions, httpsCallable } =
          await getFirebaseDataModules();

        const createApplication = httpsCallable(
          functions,
          'createJobApplication'
        );

        const result = await createApplication({
          jobId,
          fileId
        });

        const data = result.data;

        if (!data?.success || !data.application) {
          return {
            ok: false,
            error: 'The application was not confirmed by the server.'
          };
        }

        return {
          ok: true,
          application: toUiApplication(data.application)
        };
      } catch (error) {
        console.error('Job application submission failed:', error);

        return {
          ok: false,
          error: error?.message || 'Could not submit your application.'
        };
      }
    },

    // Applications the signed-in person sent, plus applications sent to their jobs.
    async getApplications() {
      try {
        if (!currentUserId) return [];
        const data = await callServer('getMyJobApplications');
        const all = [...(data.sent || []), ...(data.received || [])].map(toUiApplication);
        const byId = new Map(all.map(a => [a.id, a]));
        return [...byId.values()];
      } catch (error) {
        console.error('Loading applications failed:', error);
        return null; // null = keep what the screen already shows
      }
    },

    // decision: 'accepted' or 'rejected'. Final once made.
    async decideApplication(jobId, applicantId, decision) {
      try {
        const data = await callServer('decideApplication', { jobId, applicantId, decision });
        return { ok: true, application: toUiApplication(data.application), job: data.job };
      } catch (error) {
        console.error('Decision failed:', error);
        return { ok: false, error: error?.message || 'Could not save your decision.' };
      }
    },

    async withdrawApplication(jobId) {
      try {
        const data = await callServer('withdrawApplication', { jobId });
        return { ok: true, application: toUiApplication(data.application), job: data.job };
      } catch (error) {
        console.error('Withdraw failed:', error);
        return { ok: false, error: error?.message || 'Could not withdraw the application.' };
      }
    },

    async closeJob(jobId) {
      try {
        const data = await callServer('closeJob', { jobId });
        return { ok: true, job: data.job };
      } catch (error) {
        console.error('Closing the job failed:', error);
        return { ok: false, error: error?.message || 'Could not close the job.' };
      }
    },

    // Repost the same job (owner decision): newest place again, 90-day clock restarts,
    // a closed job reopens. 1 coin, free for staff. Once every 24 hours.
    async repostJob(jobId) {
      try {
        const data = await callServer('repostJob', { jobId });
        return { ok: true, job: data.job, coins: data.coins, reopened: Boolean(data.reopened) };
      } catch (error) {
        console.error('Reposting the job failed:', error);
        return { ok: false, error: error?.message || 'Could not repost the job.' };
      }
    },

    // reason is required when staff remove someone else's job.
    async removeJob(jobId, reason) {
      try {
        const data = await callServer('removeJob', { jobId, reason: reason || '' });
        return { ok: true, job: data.job };
      } catch (error) {
        console.error('Removing the job failed:', error);
        return { ok: false, error: error?.message || 'Could not remove the job.' };
      }
    },

    // ── Job chat (poster <-> one applicant). Free. ──

    async sendJobMessage(jobId, applicantId, text) {
      try {
        const data = await callServer('sendJobMessage', { jobId, applicantId, text });
        return { ok: true, message: data.message };
      } catch (error) {
        console.error('Sending message failed:', error);
        return {
          ok: false,
          reason: error?.details?.reason || null,
          error: error?.message || 'Could not send your message.'
        };
      }
    },

    // One-off read through the server (used when the live connection is blocked).
    async getJobMessages(jobId, applicantId) {
      try {
        const data = await callServer('getJobMessages', { jobId, applicantId });
        return { ok: true, messages: data.messages || [], chat: data.chat || null };
      } catch (error) {
        console.error('Loading messages failed:', error);
        return { ok: false, error: error?.message || 'Could not load messages.' };
      }
    },

    // Live messages: calls onMessages(list) on every change, onError(error) if the live
    // connection fails (for example when an ad blocker blocks Firestore).
    // Returns a function that stops listening.
    async watchJobMessages(jobId, applicantId, onMessages, onError) {
      const { db, collection, query, orderBy, limit, onSnapshot } = await getFirebaseDataModules();
      const messagesRef = collection(db, 'jobs', jobId, 'threads', applicantId, 'messages');
      return onSnapshot(
        query(messagesRef, orderBy('sentAt', 'asc'), limit(500)),
        snapshot => onMessages(snapshot.docs.map(doc => {
          const d = doc.data();
          return { id: doc.id, senderId: d.senderId, text: d.text, sentAt: Number(d.sentAt) || 0 };
        })),
        error => onError && onError(error)
      );
    },

    // ── Notifications (the bell) ──
    // The newest 50 notifications and the unread count.
    async getNotifications() {
      try {
        const data = await callServer('getMyNotifications');
        return { ok: true, unread: Number(data.unread) || 0, notifications: data.notifications || [] };
      } catch (error) {
        console.error('Loading notifications failed:', error);
        return { ok: false, error: error?.message || 'Could not load notifications.' };
      }
    },

    // ids: list of notification IDs, or 'all'.
    async markNotificationsRead(ids) {
      try {
        await callServer('markNotificationsRead', ids === 'all' ? { all: true } : { ids });
        return { ok: true };
      } catch (error) {
        console.error('Marking notifications read failed:', error);
        return { ok: false, error: error?.message || 'Could not update notifications.' };
      }
    },

    // Live unread count (one small document). Returns a stop function.
    async watchNotificationCount(onCount, onError) {
      const { db, doc, onSnapshot } = await getFirebaseDataModules();
      if (!currentUserId) throw new Error('Not signed in.');
      return onSnapshot(
        doc(db, 'notifications', currentUserId),
        snapshot => onCount(Math.max(0, Number(snapshot.data()?.unread) || 0)),
        error => onError && onError(error)
      );
    },

    // A link to the resume sent with an application (poster or the applicant only).
    async getResumeLink(jobId, applicantId) {
      try {
        const data = await callServer('getResumeLink', { jobId, applicantId });
        return { ok: true, url: data.url, name: data.name };
      } catch (error) {
        console.error('Opening the resume failed:', error);
        return { ok: false, error: error?.message || 'Could not open the resume.' };
      }
    },

    // ─────────────────────────────────────────────
    // Staff & Superadmin Features (currently local-only)
    // ─────────────────────────────────────────────

    async getAuditLog() {
      await delay(100);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Access denied: staff privileges required.'
        };
      }

      return {
        ok: true,
        log: clone(DB.auditLog)
      };
    },

    async getUsers() {
      await delay(100);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Access denied.'
        };
      }

      return {
        ok: true,
        users: clone(DB.users)
      };
    },

    async updateUserRole(targetUserId, newRole) {
      await delay(150);

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || user.role !== 'super-admin') {
        return {
          ok: false,
          error: 'Only Super-Admin can modify user roles.'
        };
      }

      const target = DB.users.find(u => u.id === targetUserId);

      if (!target) {
        return { ok: false, error: 'Target user not found.' };
      }

      target.role = newRole;

      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'role_change',
        detail: `Changed role of ${target.email} to ${newRole}`
      });

      return { ok: true, user: clone(target) };
    },

    // ─────────────────────────────────────────────
    // Referral System (currently local-only)
    // ─────────────────────────────────────────────

    validateReferralCode(code) {
      if (!code || typeof code !== 'string') {
        return { ok: false, error: 'Invalid referral code.' };
      }

      const upperCode = code.trim().toUpperCase();

      const referrer = DB.users.find(u => u.referralCode === upperCode);

      if (!referrer) {
        return { ok: false, error: 'Referral code not found.' };
      }

      return {
        ok: true,
        referrer: {
          id: referrer.id,
          displayName: referrer.displayName,
          handle: referrer.handle
        }
      };
    },

    async applyReferralCode(newUserId, code) {
      await delay(150);

      if (!code || typeof code !== 'string') {
        return { ok: false, error: 'Invalid referral code.' };
      }

      const upperCode = code.trim().toUpperCase();

      const newUser = DB.users.find(u => u.id === newUserId);

      if (!newUser) {
        return { ok: false, error: 'New user not found.' };
      }

      if (newUser.referredBy) {
        return {
          ok: false,
          error: 'You have already used a referral code.'
        };
      }

      if (newUser.role === 'super-admin') {
        return {
          ok: false,
          error: 'Super-admin cannot use referral codes.'
        };
      }

      if (newUser.referralCode === upperCode) {
        return {
          ok: false,
          error: 'You cannot use your own referral code.'
        };
      }

      const referrer = DB.users.find(u => u.referralCode === upperCode);

      if (!referrer) {
        return { ok: false, error: 'Referral code not found.' };
      }

      if (referrer.role === 'super-admin') {
        return { ok: false, error: 'Invalid referral code.' };
      }

      const now = Date.now();

      referrer.referralCount = (referrer.referralCount || 0) + 1;
      newUser.referredBy = referrer.id;

      DB.auditLog.unshift({
        id: uid(),
        time: now,
        who: newUser.email,
        action: 'referral_applied',
        detail: newUser.displayName + ' used code ' + upperCode +
          ' (referrer: ' + referrer.email + ')'
      });

      return {
        ok: true,
        referrerCoins: referrer.coins || 0,
        newUserCoins: newUser.coins || 0
      };
    },

    async getMyReferralStats(userId) {
      await delay(100);

      const targetId = userId || currentUserId;

      if (!targetId) {
        return { ok: false, error: 'Authentication required.' };
      }

      const user = DB.users.find(u => u.id === targetId);

      if (!user) return { ok: false, error: 'User not found.' };

      if (user.role === 'super-admin') {
        return {
          ok: false,
          error: 'Super-admin has no referral code.'
        };
      }

      return {
        ok: true,
        code: user.referralCode || null,
        referralCount: user.referralCount || 0,
        coinsEarned: 0
      };
    },

    // ─────────────────────────────────────────────
    // Report System (currently local-only)
    // ─────────────────────────────────────────────

    async submitReport({
      targetType,
      targetId,
      jobId,
      applicationId,
      reportedUserId,
      category,
      details,
      muteThread
    }) {
      await delay(200);

      if (!currentUserId) {
        return { ok: false, error: 'Authentication required.' };
      }

      const reporter = DB.users.find(u => u.id === currentUserId);

      if (!reporter) return { ok: false, error: 'User not found.' };

      if (!targetType || !category) {
        return {
          ok: false,
          error: 'targetType and category are required.'
        };
      }

      const now = Date.now();
      let chatSnapshot = null;

      if (targetType === 'chat' && jobId && applicationId) {
        const allMsgs = DB.messages || [];

        chatSnapshot = allMsgs
          .filter(m => m.jobId === jobId && m.applicationId === applicationId)
          .sort((a, b) => a.sentAt - b.sentAt)
          .slice(-10)
          .map(m => ({
            senderId: m.senderId,
            text: m.text,
            sentAt: m.sentAt
          }));
      }

      if (muteThread && jobId && applicationId) {
        const app = DB.applications.find(a => a.id === applicationId);

        if (app) app.mutedByReport = true;
      }

      const report = {
        id: uid(),
        reporterId: currentUserId,
        reporterEmail: reporter.email,
        targetType,
        targetId: targetId || null,
        jobId: jobId || null,
        applicationId: applicationId || null,
        reportedUserId: reportedUserId || null,
        category,
        details: details || '',
        chatSnapshot,
        status: 'open',
        resolution: null,
        resolvedBy: null,
        resolvedAt: null,
        resolverNote: null,
        createdAt: now
      };

      if (!DB.reports) DB.reports = [];

      DB.reports.unshift(report);

      DB.auditLog.unshift({
        id: uid(),
        time: now,
        who: reporter.email,
        action: 'report_submitted',
        detail: 'Reported ' + targetType + ' (' +
          (targetId || jobId || 'N/A') + '): ' + category
      });

      return {
        ok: true,
        report: clone(report)
      };
    },

    async getReports() {
      await delay(120);

      if (!currentUserId) {
        return { ok: false, error: 'Authentication required.' };
      }

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Access denied: staff privileges required.'
        };
      }

      return {
        ok: true,
        reports: clone(DB.reports || [])
      };
    },

    async resolveReport(reportId, {
      resolution,
      note,
      removeTargetJob
    } = {}) {
      await delay(200);

      if (!currentUserId) {
        return { ok: false, error: 'Authentication required.' };
      }

      const user = DB.users.find(u => u.id === currentUserId);

      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return {
          ok: false,
          error: 'Access denied: staff privileges required.'
        };
      }

      if (!DB.reports) DB.reports = [];

      const report = DB.reports.find(r => r.id === reportId);

      if (!report) return { ok: false, error: 'Report not found.' };

      if (report.status !== 'open') {
        return {
          ok: false,
          error: 'Report is already resolved or dismissed.'
        };
      }

      const now = Date.now();

      report.status = resolution || 'resolved';
      report.resolvedBy = currentUserId;
      report.resolvedAt = now;
      report.resolverNote = note || '';

      if (removeTargetJob && report.jobId) {
        const job = DB.jobs.find(j => j.id === report.jobId);

        if (job) {
          job.removed = true;
          job.chatReadOnlyAt = now;
          job.chatDeleteAfter = now + 90 * 86400000;

          DB.auditLog.unshift({
            id: uid(),
            time: now,
            who: user.email,
            action: 'job_removed_via_report',
            detail: 'Job ' + job.title + ' removed by ' +
              user.email + ' via report ' + reportId
          });
        }
      }

      DB.auditLog.unshift({
        id: uid(),
        time: now,
        who: user.email,
        action: 'report_' + report.status,
        detail: 'Report ' + reportId + ' marked ' +
          report.status + ' by ' + user.email +
          '. Note: ' + (note || 'none')
      });

      DB.notifications.push({
        id: uid(),
        userId: report.reporterId,
        title: 'Your report was reviewed',
        message: 'Your report has been ' + report.status +
          '.' + (note ? ' Note: ' + note : ''),
        time: now,
        read: false,
        type: 'report'
      });

      return {
        ok: true,
        report: clone(report)
      };
    }
  };

  window.API = API;

})(window);
