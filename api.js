/**
 * Firebase-backed client adapter. Mutations and access checks run on the server;
 * this module keeps response data in memory for the interface.
 */

(function(window) {
  'use strict';
  // Newest chat messages kept live; older ones load on request (cost plan, 1 Jan 2027).
  const CHAT_LIVE_LIMIT = 50;
  // Capture the URL while this classic script is executing. Async callbacks have no currentScript.
  const firebaseDataScriptUrl = typeof document !== 'undefined' ? document.currentScript?.src || document.baseURI : '';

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
        import(new URL('./firebase.js', firebaseDataScriptUrl).href),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js'),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js'),
        import('https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js')
      ]).then(([config, firestore, functionsApi, storageApi]) => ({
        ...config,
        ...firestore,
        ...functionsApi,
        storageApi
      })).catch(error => { firebaseDataModulesPromise = null; throw error; });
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

  // A server training in the shape the training screens use.
  // A training runs every day from its start date to its end date, in its time slot, India
  // time (owner decision, 20 Dec 2026). One session per day (at most 366).
  function dailySessions(t) {
    if (Array.isArray(t.schedule) && t.schedule.length) {
      return [...t.schedule].sort((a, b) => a.date.localeCompare(b.date)).map((s, index) => ({
        title: `Day ${index + 1}`, date: s.date,
        startAt: Date.parse(`${s.date}T${s.startTime}:00+05:30`),
        endAt: Date.parse(`${s.date}T${s.endTime}:00+05:30`),
        startStr: s.startTime, endStr: s.endTime,
        description: s.description || '', assignment: s.assignment || '', topics: []
      }));
    }
    const day = /^\d{4}-\d{2}-\d{2}$/, time = /^\d{2}:\d{2}$/;
    if (!day.test(t.startDate || '') || !day.test(t.endDate || '') || !time.test(t.startTime || '') || !time.test(t.endTime || '')) {
      return [{ title: 'Course schedule', date: t.startDate, startAt: Number(t.startAt) || 0, endAt: Number(t.endAt) || 0,
        startStr: t.startTime, endStr: t.endTime, topics: [] }];
    }
    const sessions = [];
    const DAY = 86400000;
    const first = Date.parse(`${t.startDate}T00:00:00Z`), last = Date.parse(`${t.endDate}T00:00:00Z`);
    for (let d = first; d <= last && sessions.length < 366; d += DAY) {
      const date = new Date(d).toISOString().slice(0, 10);
      const startAt = Date.parse(`${date}T${t.startTime}:00+05:30`);
      let endAt = Date.parse(`${date}T${t.endTime}:00+05:30`);
      if (endAt <= startAt) endAt += DAY;     // a slot that runs past midnight
      sessions.push({ title: `Day ${sessions.length + 1}`, date, startAt, endAt, startStr: t.startTime, endStr: t.endTime, topics: [] });
    }
    return sessions;
  }

  function toUiTraining(t) {
    return {
      ...t,
      trainer: { name: t.trainer?.name || '', linkedinUrl: t.trainer?.linkedinUrl || '', skills: [], bio: '' },
      seats: null,
      sessions: dailySessions(t),
      enrolBy: Number(t.endAt) || 0
    };
  }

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

    // Trainings step 1 (server). A server training is shaped like the screens expect: one
    // schedule entry from the start date and time to the end date (last session) and time.
    async getTrainings() {
      try {
        const data = await callServer('getTrainings');
        return (data.trainings || []).map(toUiTraining);
      } catch (error) {
        console.error('Loading trainings failed:', error);
        return null;
      }
    },

    async getTrainingLink(trainingId) {
      try {
        const data = await callServer('getTrainingLink', { trainingId });
        return data.link ? { ok: true, link: data.link } : { ok: false, missing: true, error: 'The session link has not been added yet.' };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load the session link.' };
      }
    },

    async enrollTraining(trainingId) {
      try {
        const data = await callServer('joinTraining', { trainingId });
        return { ok: true, alreadyJoined: Boolean(data.alreadyJoined) };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not join the training.', paymentSoon: error?.details?.reason === 'PAYMENT_SOON' };
      }
    },

    async getMyLearning() {
      try {
        const data = await callServer('getMyLearning');
        return {
          items: (data.items || []).map(item => ({ ...toUiTraining(item.training), enrollmentStatus: item.status })),
          // Trainings already deleted by the daily clean-up: title and dates only.
          completed: Array.isArray(data.completed) ? data.completed : []
        };
      } catch (error) {
        console.error('Loading My Learning failed:', error);
        return null;
      }
    },

    async submitTrainingRequest(fields) {
      try {
        const data = await callServer('submitTrainingRequest', fields);
        return { ok: true, request: data.request };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not send the request.' };
      }
    },

    async getMyTrainingRequests() {
      try {
        const data = await callServer('getMyTrainingRequests');
        return { ok: true, requests: data.requests || [] };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load your requests.' };
      }
    },

    async getTrainingRequests(cursor = null) {
      try {
        const data = await callServer('getTrainingRequests', cursor ? { cursor } : {});
        return { ok: true, requests: data.requests || [], nextCursor: data.nextCursor || null };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load training requests.' };
      }
    },

    // decision: 'approve' (course = the details from the filled-in form, optional sessionLink)
    // or 'reject' (reason required)
    async decideTrainingRequest(requestId, decision, { reason = '', sessionLink = '', course = null } = {}) {
      try {
        const data = await callServer('decideTrainingRequest', { requestId, decision, reason, sessionLink, course });
        return { ok: true, trainingId: data.trainingId };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not save the decision.' };
      }
    },

    async createTraining(fields) {
      try {
        const data = await callServer('createTraining', fields);
        return { ok: true, training: toUiTraining(data.training) };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not publish the training.' };
      }
    },

    // Delete account (owner decision): locked for 7 days, then deleted by the daily clean-up.
    async requestAccountDeletion(confirm) {
      try {
        const data = await callServer('requestAccountDeletion', { confirm });
        return { ok: true, deleteAfter: data.deleteAfter };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not delete the account.' };
      }
    },

    async cancelAccountDeletion() {
      try {
        const data = await callServer('cancelAccountDeletion');
        return { ok: true, cancelled: data.cancelled };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not keep the account.' };
      }
    },

    async setTrainingLink(trainingId, link) {
      try {
        await callServer('setTrainingLink', { trainingId, link });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not save the link.' };
      }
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
          clearPhoto: photo === null,
          setPhoto: typeof photo === 'string' && photo.startsWith('https://'),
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
          // The server sends "at" in milliseconds; a Firestore time arrives as plain seconds.
          at: Number(entry.at) || (entry.createdAt?._seconds ? entry.createdAt._seconds * 1000 : 0) || Date.now()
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

    // ─────────────────────────────────────────────
    // Jobs & Postings (Firebase)
    // ─────────────────────────────────────────────

    // First page of the Jobs list (10 newest open jobs). Kept for older callers.

    // Jobs page, 10 at a time. Pass the previous answer's nextCursor for the next 10.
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
    // Pass the previous answer's nextCursor as "before" for 10 older posts.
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

    async setGroupPreferences(groupId, changes) {
      try { return { ok: true, ...await callServer('setGroupPreferences', { groupId, ...changes }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not save group preferences.' }; }
    },

    async getGroupInfo(groupId) {
      try { return { ok: true, ...await callServer('getGroupInfo', { groupId }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not load group info.' }; }
    },

    // With { index: true } the server returns the group's live posts (200 a page) for
    // filtering on this device as the person types.
    async searchGroupJobs(groupId, query, cursor, { index = false, chunk = 0 } = {}) {
      try {
        const result = await callServer('searchGroupJobs', { groupId, ...(index ? { index: true, chunk } : { query }), ...(cursor ? { cursor } : {}) });
        return { ok: true, jobs: result.jobs || [], nextCursor: result.nextCursor || null, nextChunk: result.nextChunk ?? null };
      } catch (error) { return { ok: false, error: error?.message || 'Could not search this group.' }; }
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
            // Browsers keep a downloaded attachment for a day (it never changes), saving download cost.
            await storageApi.uploadBytes(
              storageApi.ref(storage, `jobFiles/${uidNow}/${jobData.requestId}`), file, { contentType, cacheControl: 'private, max-age=86400' });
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
          // Posted for someone else: no Apply option, their contact shown (owner decision).
          ...(jobData.onBehalf ? { onBehalf: jobData.onBehalf } : {}),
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
          // A new icon gets a new file name, so browsers may keep each icon for a week.
          await storageApi.uploadBytes(storageApi.ref(storage, `groupIcons/${groupId}/${fileName}`), file,
            { contentType: file.type, cacheControl: 'public, max-age=604800' });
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

    // ── Staff screens (owner decisions, 20 Dec 2026): all read and write the server ──
    async grantCoinsByEmail(email, amount, reason, requestId) {
      try {
        const data = await callServer('grantCoins', {
          targetEmail: String(email || '').trim(), amount: Number(amount), reason: String(reason || '').trim(), requestId
        });
        return { ok: !!data.success, coins: Number(data.coins || 0), duplicate: Boolean(data.duplicate) };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not grant coins.' };
      }
    },

    async getStaffOverview() {
      try {
        const data = await callServer('getStaffOverview');
        return { ok: true, counts: data.counts || {}, recentAudit: data.recentAudit || [] };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load the overview.' };
      }
    },

    async getAuditLog(before) {
      try {
        const data = await callServer('getAuditLog', before ? { before } : {});
        return { ok: true, entries: data.entries || [], nextBefore: data.nextBefore || null };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load the audit log.' };
      }
    },

    // Every account (super-admin only), from Firebase sign-in records.
    async listAccounts() {
      try {
        const data = await callServer('listAuthUsers');
        return { ok: true, users: data.users || [] };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load accounts.' };
      }
    },

    async adminDeleteAccount(uid, reason) {
      try {
        await callServer('adminDeleteAccount', { uid, reason, confirm: 'DELETE' });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not delete the account.' };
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
        // Some browsers give Word files no type; the type then comes from the name (the
        // storage rules and the server accept only the listed types).
        const contentType = jobAttachmentType(file) || file.type || 'application/octet-stream';

        await storageApi.uploadBytes(storageRef, file, {
          contentType,
          customMetadata: {
            ownerUid: uid,
            fileId
          }
        });

        const saveMetadata = httpsCallable(
          functions,
          'saveDriveFileMetadata'
        );

        const metadata = {
          fileId,
          name: file.name,
          size: file.size,
          contentType
        };
        let result;
        try {
          result = await saveMetadata(metadata);
        } catch (error) {
          // A response can be lost after registration. Retry the same ID once.
          if (!['functions/unavailable', 'functions/deadline-exceeded', 'functions/internal'].includes(error?.code)) throw error;
          result = await saveMetadata(metadata);
        }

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
            contentType,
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

    // Repost the same job (owner decision): newest place again, 60-day clock restarts,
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

    async editJobPost(jobId, changes) {
      try { return { ok: true, ...await callServer('editJobPost', { jobId, changes }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not edit the job post.' }; }
    },
    async editJobMessage(jobId, applicantId, messageId, text) {
      try { return { ok: true, ...await callServer('editJobMessage', { jobId, applicantId, messageId, text }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not edit the message.' }; }
    },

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

    async createJobInterview(fields) {
      try { return { ok: true, ...await callServer('createJobInterview', fields) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not send interview invitations.' }; }
    },

    async getJobInterview(jobId, applicantId) {
      try { return { ok: true, ...await callServer('getJobInterview', { jobId, ...(applicantId ? { applicantId } : {}) }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not load interview slots.' }; }
    },

    async bookJobInterview(jobId, slotId) {
      try { return { ok: true, ...await callServer('bookJobInterview', { jobId, slotId }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not book this slot.' }; }
    },

    async watchJobInterview(jobId, onPlan, onError) {
      const { db, doc, onSnapshot } = await getFirebaseDataModules();
      return onSnapshot(doc(db, 'jobs', jobId, 'interviewSlots', 'current'), snapshot => onPlan(snapshot.exists() ? snapshot.data() : null), onError);
    },

    // One-off read through the server (used when the live connection is blocked).
    async getJobMessages(jobId, applicantId, paging = {}) {
      try {
        const data = await callServer('getJobMessages', { jobId, applicantId, ...paging });
        return { ok: true, messages: data.messages || [], changedMessages: data.changedMessages || [], editsCheckedAt: data.editsCheckedAt || 0, chat: data.chat || null, nextBefore: data.nextBefore || null };
      } catch (error) {
        console.error('Loading messages failed:', error);
        return { ok: false, error: error?.message || 'Could not load messages.', code: error?.code || '', reason: error?.details?.reason || '' };
      }
    },

    // Live DM inbox (cost plan, 1 Jan 2027): listens to this person's own inbox rows, so only
    // rows that change are read. No server call every few seconds. Returns a stop function.
    async watchMyJobChats(max, onRows, onError) {
      const { db, collection, query, where, orderBy, limit, onSnapshot } = await getFirebaseDataModules();
      if (!currentUserId) throw new Error('Not signed in.');
      return onSnapshot(
        query(collection(db, 'users', currentUserId, 'jobChats'), where('visible', '==', true), orderBy('pinned', 'desc'), orderBy('lastMessageAt', 'desc'), limit(max)),
        snapshot => onRows(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))),
        error => onError && onError(error)
      );
    },

    async getMyJobChats(cursor) {
      try { return { ok: true, ...await callServer('getMyJobChats', cursor ? { cursor } : {}) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not load DMs.' }; }
    },
    async getJobChat(jobId, applicantId) {
      try { const data = await callServer('getJobChat', { jobId, applicantId }); return { ok: true, job: data.job, application: toUiApplication(data.application) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not open this chat.' }; }
    },
    async setJobChatPreference(jobId, applicantId, changes) {
      try { return { ok: true, ...await callServer('setJobChatPreference', { jobId, applicantId, ...changes }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not save chat settings.' }; }
    },
    async deleteJobChat(jobId, applicantId) {
      try { return { ok: true, ...await callServer('deleteJobChat', { jobId, applicantId, confirm: true }) }; }
      catch (error) { return { ok: false, error: error?.message || 'Could not delete your chat.' }; }
    },

    // Live messages: calls onMessages(list) on every change, onError(error) if the live
    // connection fails (for example when an ad blocker blocks Firestore).
    // Returns a function that stops listening.
    async watchJobMessages(jobId, applicantId, onMessages, onError) {
      const { db, doc, collection, query, where, orderBy, limit, onSnapshot } = await getFirebaseDataModules();
      const messagesRef = collection(db, 'jobs', jobId, 'threads', applicantId, 'messages');
      let stopMessages = null;
      const chatKey = `${jobId.length}_${jobId}_${applicantId}`;
      const stopPreferences = onSnapshot(doc(db, 'users', currentUserId, 'jobChats', chatKey), preferences => {
        if (stopMessages) stopMessages();
        const deletedBefore = Number(preferences.data()?.deletedBefore) || 0;
        // The newest 50 live; older messages load with "Load older messages" (cost plan).
        const clauses = [orderBy('sentAt', 'desc'), limit(CHAT_LIVE_LIMIT)];
        if (deletedBefore) clauses.push(where('sentAt', '>', deletedBefore));
        stopMessages = onSnapshot(query(messagesRef, ...clauses),
        snapshot => onMessages(snapshot.docs.map(doc => {
          const d = doc.data();
          return { id: doc.id, senderId: d.senderId, text: d.text, sentAt: Number(d.sentAt) || 0, editedAt: Number(d.editedAt) || null, jobId, jobTitle: d.jobTitle || '',
            ...(d.kind === 'interview_invitation' ? { kind: d.kind } : {}),
            ...(d.kind === 'interview_confirmation' ? { kind: d.kind, interview: d.interview } : {}) };
        }), { deletedBefore }),
        error => onError && onError(error)
        );
      }, error => onError && onError(error));
      return () => { stopPreferences(); if (stopMessages) stopMessages(); };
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
        snapshot => onCount(Math.max(0, Number(snapshot.data()?.unread) || 0), Number(snapshot.data()?.latestAt) || 0, Number(snapshot.data()?.listsChangedAt) || 0),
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

    // ─────────────────────────────────────────────
    // Referral (server; owner decisions 20 Dec 2026)
    // ─────────────────────────────────────────────

    // Sign-up screen: is this code valid? (works before the account exists)
    async checkReferralCode(code) {
      try {
        const data = await callServer('checkReferralCode', { code });
        return { ok: true, valid: Boolean(data.valid) };
      } catch (error) {
        return { ok: false, valid: false, error: error?.message || 'Could not check the code.' };
      }
    },

    // Right after sign-up. Pays at once if the email is already verified (Google).
    async applyReferralCode(code) {
      try {
        const data = await callServer('applyReferralCode', { code });
        return { ok: true, pending: Boolean(data.pending), bonus: Number(data.bonus) || 0 };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not use the referral code.' };
      }
    },

    // My code (made the first time) and counts.
    async getMyReferral() {
      try {
        const data = await callServer('getMyReferral');
        return { ok: true, ...data };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load your referral code.' };
      }
    },

    // ─────────────────────────────────────────────
    // Reports, block and mute (server)
    // ─────────────────────────────────────────────

    // targetType 'job' or 'chat'; a chat also needs applicantId.
    async submitReport({ targetType, jobId, applicantId, category, details }) {
      try {
        const data = await callServer('submitReport', {
          targetType, jobId, ...(applicantId ? { applicantId } : {}), category, details: details || ''
        });
        return { ok: true, alreadyReported: Boolean(data.alreadyReported) };
      } catch (error) {
        console.error('Reporting failed:', error);
        return { ok: false, error: error?.message || 'Could not send the report.' };
      }
    },

    async getReports(cursor = null) {
      try {
        const data = await callServer('getReports', cursor ? { cursor } : {});
        return { ok: true, reports: data.reports || [], nextCursor: data.nextCursor || null };
      } catch (error) {
        console.error('Loading reports failed:', error);
        return { ok: false, error: error?.message || 'Could not load reports.' };
      }
    },

    // Staff: the job a report is about (even if it is old or removed).
    async getReportedJob(reportId) {
      try {
        const data = await callServer('getReportedJob', { reportId });
        return { ok: true, job: data.job || null };
      } catch (error) {
        console.error('Opening the reported job failed:', error);
        return { ok: false, error: error?.message || 'Could not open the job.' };
      }
    },

    // The poster opened a job: its applications are no longer "new" (saved on the server).
    async markApplicationsSeen(jobId) {
      try {
        await callServer('markApplicationsSeen', { jobId });
        return { ok: true };
      } catch (error) {
        console.error('Marking applications as seen failed:', error);
        return { ok: false, error: error?.message || 'Could not update the applications.' };
      }
    },

    async resolveReport(reportId, choices = {}) {
      try {
        const data = await callServer('resolveReport', { reportId, ...choices });
        return { ok: true, report: data.report };
      } catch (error) {
        console.error('Closing the report failed:', error);
        return { ok: false, error: error?.message || 'Could not close the report.' };
      }
    },

    async setBlocked(userId, blocked) {
      try {
        await callServer('setBlocked', { userId, blocked: Boolean(blocked) });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not update the block.' };
      }
    },

    async setMuted(userId, muted) {
      try {
        await callServer('setMuted', { userId, muted: Boolean(muted) });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not update the mute.' };
      }
    },

    async getMyBlockList() {
      try {
        const data = await callServer('getMyBlockList');
        return { ok: true, people: data.people || [] };
      } catch (error) {
        return { ok: false, error: error?.message || 'Could not load the list.' };
      }
    }
  };

  window.API = API;

})(window);
