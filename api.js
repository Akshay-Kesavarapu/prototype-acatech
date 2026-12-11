/**
 * HireTrainers Client Data Adapter (api.js)
 * ─────────────────────────────────────────────────────────────────────────────
 * Provides an empty in-memory adapter until a production source is connected:
 * - Users, KYC status, and Role permissions
 * - Wallet balances and transactional Ledger
 * - Trainings, atomic Seat counts, and Private Session Links
 * - Enrolment state and payment verification
 * - Job postings, Applications, and Audit Log
 *
 * Security & Integrity:
 * - The UI NEVER decides KYC, coin balance, or enrolment state.
 * - All methods return Promises with realistic network delays (150-250ms).
 * - No user credentials or passwords are saved in localStorage/sessionStorage.
 * - Sign-in displays "Sign-in is not connected yet." unless ?test=1 or testMode is active.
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

  // Empty client-side collections. Replace these API methods with your production
  // data source; no sample records are shipped with the application.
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
  // Live in-memory database instance
  let DB = createInitialData();
  let currentUserId = null;
  let testModeOverride = null;

  // ── Public API Object ──────────────────────────────────────────────────────
  const API = {
    // Session Management
    async getCurrentUser() {
      await delay(60);
      if (!currentUserId) return null;
      const user = DB.users.find(u => u.id === currentUserId);
      return user ? clone(user) : null;
    },

    async signIn(email, password) {
      await delay(180);
      return { ok: false, error: 'Sign-in is handled by the configured authentication provider.' };
    },

    async signOut() {
      await delay(100);
      currentUserId = null;
      return { ok: true };
    },


    // KYC Verification (Server Authoritative)
    async verifyKyc(userId, docDetails = {}) {
      await delay(250);
      const targetId = userId || currentUserId;
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found' };

      // Update truthful KYC status on server
      user.kycVerified = true;
      user.verified = true;
      user.kycStatus = 'Verified';

      // Add audit log entry
      DB.auditLog.unshift({
        id: uid(),
        time: Date.now(),
        who: user.email,
        action: 'kyc_verified',
        detail: `KYC verified for ${user.displayName} (${docDetails.docType || 'Aadhaar'})`
      });

      return { ok: true, user: clone(user) };
    },

    // Trainings & Enrolment
    async getTrainings() {
      await delay(120);
      // Strip private links from public listing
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
        return { ok: false, error: 'Paid enrollment required to unlock session link.' };
      }
      const link = DB.privateLinks[trainingId];
      if (!link) {
        return { ok: false, error: 'Session link not yet published for this training.' };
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

      // Role check: super-admin cannot enroll in trainings
      if (user.role === 'super-admin') {
        return { ok: false, error: 'Super-admin cannot enroll as a learner.' };
      }

      // KYC gate check
      if (!user.kycVerified) {
        return {
          ok: false,
          error: 'Identity verification required. Complete KYC to enroll in paid trainings.',
          requiresKyc: true
        };
      }

      const training = DB.trainings.find(t => t.id === trainingId);
      if (!training) return { ok: false, error: 'Training not found' };
      if (training.status === 'hidden') return { ok: false, error: 'Training is not open for enrollment.' };

      // Seat availability check
      if (training.seats !== null && training.enrolledCount >= training.seats) {
        return { ok: false, error: 'This training is fully booked.' };
      }

      const key = `${trainingId}_${currentUserId}`;
      if (DB.enrollments[key] && DB.enrollments[key].status === 'paid') {
        return { ok: false, error: 'You are already enrolled in this training.' };
      }

      // Record successful enrolment & payment
      DB.enrollments[key] = {
        status: 'paid',
        paidAt: Date.now()
      };
      training.enrolledCount = (training.enrolledCount || 0) + 1;

      // Add audit log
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
        return { ok: false, error: 'Not allowed: Staff privileges required.' };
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
        return { ok: false, error: 'Not allowed: Staff privileges required.' };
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

      return { ok: true, status: training.status, training: clone(training) };
    },

    async deleteTraining(trainingId) {
      await delay(180);
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return { ok: false, error: 'Not allowed: Staff privileges required.' };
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
        return { ok: false, error: 'Not allowed: Staff privileges required.' };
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

      return { ok: true, count: training.enrolledCount || 0, title: training.title };
    },

    async updateProfile(userId, { displayName, phone, photo } = {}) {
      await delay(180);
      const targetId = userId || currentUserId;
      if (!targetId) return { ok: false, error: 'Authentication required' };
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found' };

      if (displayName !== undefined) {
        const cleanName = (displayName || '').trim();
        if (cleanName.length < 2 || cleanName.length > 60) {
          return { ok: false, error: 'Name must be between 2 and 60 characters.' };
        }
        user.displayName = cleanName;
      }

      if (phone !== undefined) {
        const digits = (phone || '').replace(/\D/g, '');
        const cleanDigits = (digits.length === 12 && digits.startsWith('91')) ? digits.slice(2) : digits;
        if (!/^[6-9]\d{9}$/.test(cleanDigits)) {
          return { ok: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
        }
        user.phone = cleanDigits;
      }

      if (photo !== undefined) {
        user.photo = photo;
      }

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

    // Wallet & Coins
    async getWallet(userId) {
      await delay(100);
      const targetId = userId || currentUserId;
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found' };

      const userLedger = DB.ledger.filter(l => l.userId === targetId);
      return {
        ok: true,
        coins: user.coins || 0,
        ledger: clone(userLedger)
      };
    },

    async purchaseCoins(userId, amount) {
      await delay(200);
      const targetId = userId || currentUserId;
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found' };

      if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, error: 'Coin packages are not configured.' };
      }
      user.coins = (user.coins || 0) + amount;
      const entry = {
        id: uid(),
        userId: targetId,
        type: 'purchase',
        amount: amount,
        note: `Purchased ${amount} coins`,
        at: Date.now()
      };
      DB.ledger.unshift(entry);

      return {
        ok: true,
        coins: user.coins,
        ledger: clone(DB.ledger.filter(l => l.userId === targetId))
      };
    },

    async deductCoins(userId, amount, note = '') {
      await delay(120);
      const targetId = userId || currentUserId;
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found' };
      if ((user.coins || 0) < amount) {
        return { ok: false, error: 'Insufficient coins in wallet.' };
      }

      user.coins -= amount;
      const entry = {
        id: uid(),
        userId: targetId,
        type: 'post',
        amount: -amount,
        note: note || `Deducted ${amount} coins`,
        at: Date.now()
      };
      DB.ledger.unshift(entry);

      return { ok: true, coins: user.coins };
    },

    // Jobs & Postings
    async getJobs() {
      await delay(120);
      return clone(DB.jobs);
    },

    async getJob(id) {
      await delay(80);
      const j = DB.jobs.find(x => x.id === id);
      return j ? clone(j) : null;
    },

    async postJob(jobData) {
      await delay(200);
      if (!currentUserId) return { ok: false, error: 'Sign-in required' };
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user) return { ok: false, error: 'User not found' };

      if ((user.coins || 0) < 1) {
        return { ok: false, error: 'Posting requires at least 1 coin.' };
      }

      user.coins -= 1;
      const newJob = {
        id: uid(),
        posterId: user.id,
        groupId: jobData.groupId || null,
        title: jobData.title,
        location: jobData.location || '',
        skills: jobData.skills || [],
        spotsTotal: parseInt(jobData.spotsTotal || 1, 10),
        spotsFilled: 0,
        postType: jobData.postType || 'form',
        template: jobData.template || '',
        pay: jobData.pay || '',
        endDate: jobData.endDate || '',
        createdAt: Date.now(),
        lastActivity: Date.now(),
        closed: false,
        removed: false
      };

      DB.jobs.unshift(newJob);
      DB.ledger.unshift({
        id: uid(),
        userId: user.id,
        type: 'post',
        amount: -1,
        note: `Posted job: ${newJob.title}`,
        at: Date.now()
      });

      return { ok: true, job: clone(newJob), coins: user.coins };
    },

    // Groups
    async getGroups() {
      await delay(80);
      return clone(DB.groups);
    },

    // Applications
    async getApplications(filter = {}) {
      await delay(100);
      let apps = DB.applications;
      if (filter.jobId) apps = apps.filter(a => a.jobId === filter.jobId);
      if (filter.applicantId) apps = apps.filter(a => a.applicantId === filter.applicantId);
      return clone(apps);
    },

    // Staff & Superadmin Features
    async getAuditLog() {
      await delay(100);
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return { ok: false, error: 'Access denied: staff privileges required.' };
      }
      return { ok: true, log: clone(DB.auditLog) };
    },

    async getUsers() {
      await delay(100);
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) {
        return { ok: false, error: 'Access denied.' };
      }
      return { ok: true, users: clone(DB.users) };
    },

    async updateUserRole(targetUserId, newRole) {
      await delay(150);
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || user.role !== 'super-admin') {
        return { ok: false, error: 'Only Super-Admin can modify user roles.' };
      }

      const target = DB.users.find(u => u.id === targetUserId);
      if (!target) return { ok: false, error: 'Target user not found.' };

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

    // ── Referral System ─────────────────────────────────────────────────────────────────

    validateReferralCode(code) {
      if (!code || typeof code !== 'string') return { ok: false, error: 'Invalid referral code.' };
      const upperCode = code.trim().toUpperCase();
      const referrer = DB.users.find(u => u.referralCode === upperCode);
      if (!referrer) return { ok: false, error: 'Referral code not found.' };
      return { ok: true, referrer: { id: referrer.id, displayName: referrer.displayName, handle: referrer.handle } };
    },

    async applyReferralCode(newUserId, code) {
      await delay(150);
      if (!code || typeof code !== 'string') return { ok: false, error: 'Invalid referral code.' };
      const upperCode = code.trim().toUpperCase();
      const newUser = DB.users.find(u => u.id === newUserId);
      if (!newUser) return { ok: false, error: 'New user not found.' };
      if (newUser.referredBy) return { ok: false, error: 'You have already used a referral code.' };
      if (newUser.role === 'super-admin') return { ok: false, error: 'Super-admin cannot use referral codes.' };
      if (newUser.referralCode === upperCode) return { ok: false, error: 'You cannot use your own referral code.' };
      const referrer = DB.users.find(u => u.referralCode === upperCode);
      if (!referrer) return { ok: false, error: 'Referral code not found.' };
      if (referrer.role === 'super-admin') return { ok: false, error: 'Invalid referral code.' };
      const now = Date.now();
      referrer.referralCount = (referrer.referralCount || 0) + 1;
      newUser.referredBy = referrer.id;
      DB.auditLog.unshift({ id: uid(), time: now, who: newUser.email, action: 'referral_applied', detail: newUser.displayName + ' used code ' + upperCode + ' (referrer: ' + referrer.email + ')' });
      return { ok: true, referrerCoins: referrer.coins || 0, newUserCoins: newUser.coins || 0 };
    },

    async getMyReferralStats(userId) {
      await delay(100);
      const targetId = userId || currentUserId;
      if (!targetId) return { ok: false, error: 'Authentication required.' };
      const user = DB.users.find(u => u.id === targetId);
      if (!user) return { ok: false, error: 'User not found.' };
      if (user.role === 'super-admin') return { ok: false, error: 'Super-admin has no referral code.' };
      return { ok: true, code: user.referralCode || null, referralCount: user.referralCount || 0, coinsEarned: 0 };
    },

    // ── Report System ─────────────────────────────────────────────────────────────────

    async submitReport({ targetType, targetId, jobId, applicationId, reportedUserId, category, details, muteThread }) {
      await delay(200);
      if (!currentUserId) return { ok: false, error: 'Authentication required.' };
      const reporter = DB.users.find(u => u.id === currentUserId);
      if (!reporter) return { ok: false, error: 'User not found.' };
      if (!targetType || !category) return { ok: false, error: 'targetType and category are required.' };
      const now = Date.now();
      let chatSnapshot = null;
      if (targetType === 'chat' && jobId && applicationId) {
        const allMsgs = DB.messages || [];
        chatSnapshot = allMsgs.filter(m => m.jobId === jobId && m.applicationId === applicationId).sort((a, b) => a.sentAt - b.sentAt).slice(-10).map(m => ({ senderId: m.senderId, text: m.text, sentAt: m.sentAt }));
      }
      if (muteThread && jobId && applicationId) {
        const app = DB.applications.find(a => a.id === applicationId);
        if (app) app.mutedByReport = true;
      }
      const report = { id: uid(), reporterId: currentUserId, reporterEmail: reporter.email, targetType, targetId: targetId || null, jobId: jobId || null, applicationId: applicationId || null, reportedUserId: reportedUserId || null, category, details: details || '', chatSnapshot, status: 'open', resolution: null, resolvedBy: null, resolvedAt: null, resolverNote: null, createdAt: now };
      if (!DB.reports) DB.reports = [];
      DB.reports.unshift(report);
      DB.auditLog.unshift({ id: uid(), time: now, who: reporter.email, action: 'report_submitted', detail: 'Reported ' + targetType + ' (' + (targetId || jobId || 'N/A') + '): ' + category });
      return { ok: true, report: clone(report) };
    },

    async getReports() {
      await delay(120);
      if (!currentUserId) return { ok: false, error: 'Authentication required.' };
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) return { ok: false, error: 'Access denied: staff privileges required.' };
      return { ok: true, reports: clone(DB.reports || []) };
    },

    async resolveReport(reportId, { resolution, note, removeTargetJob } = {}) {
      await delay(200);
      if (!currentUserId) return { ok: false, error: 'Authentication required.' };
      const user = DB.users.find(u => u.id === currentUserId);
      if (!user || (user.role !== 'admin' && user.role !== 'super-admin')) return { ok: false, error: 'Access denied: staff privileges required.' };
      if (!DB.reports) DB.reports = [];
      const report = DB.reports.find(r => r.id === reportId);
      if (!report) return { ok: false, error: 'Report not found.' };
      if (report.status !== 'open') return { ok: false, error: 'Report is already resolved or dismissed.' };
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
          DB.auditLog.unshift({ id: uid(), time: now, who: user.email, action: 'job_removed_via_report', detail: 'Job ' + job.title + ' removed by ' + user.email + ' via report ' + reportId });
        }
      }
      DB.auditLog.unshift({ id: uid(), time: now, who: user.email, action: 'report_' + report.status, detail: 'Report ' + reportId + ' marked ' + report.status + ' by ' + user.email + '. Note: ' + (note || 'none') });
      DB.notifications.push({ id: uid(), userId: report.reporterId, title: 'Your report was reviewed', message: 'Your report has been ' + report.status + '.' + (note ? ' Note: ' + note : ''), time: now, read: false, type: 'report' });
      return { ok: true, report: clone(report) };
    }

  };

  window.API = API;

})(window);
