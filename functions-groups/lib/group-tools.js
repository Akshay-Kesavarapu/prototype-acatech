const { HttpsError } = require('firebase-functions/v2/https');
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { getFirestore, FieldPath, FieldValue } = require('firebase-admin/firestore');
const { requireVerified, loadActiveProfile } = require('./guards');
const { jobExpired } = require('./retention');
const list = (profile, key) => Array.isArray(profile?.[key]) ? profile[key] : [];
const muted = (profile, id) => list(profile, 'mutedGroups').includes(id) && (!profile.groupMuteUntil?.[id] || profile.groupMuteUntil[id] > Date.now());

module.exports = ({ onCall, cleanId, assertCanUseGroup, jobCursor }) => ({
  getGroupInfo: onCall(async request => {
    const uid = requireVerified(request), profile = await loadActiveProfile(uid);
    const groupId = cleanId(request.data?.groupId, 'group');
    assertCanUseGroup(request, profile, groupId);
    const snapshot = await getFirestore().collection('groups').doc(groupId).get();
    if (!snapshot.exists) throw new HttpsError('not-found', 'This group could not be found.');
    return { success: true, group: { ...snapshot.data(), id: snapshot.id, joined: true,
      pinned: list(profile, 'pinnedGroups').includes(groupId), muted: muted(profile, groupId), muteUntil: profile.groupMuteUntil?.[groupId] || 0 } };
  }),
  setGroupPreferences: onCall(async request => {
    const uid = requireVerified(request), data = request.data || {};
    const groupId = cleanId(data.groupId, 'group');
    const keys = ['pinned', 'muted'].filter(key => data[key] !== undefined);
    if (!keys.length || keys.some(key => typeof data[key] !== 'boolean')) throw new HttpsError('invalid-argument', 'Choose a valid group preference.');
    if (data.muteFor !== undefined && !['8h', '1w', 'always'].includes(data.muteFor)) throw new HttpsError('invalid-argument', 'Choose a valid mute duration.');
    const db = getFirestore();
    return db.runTransaction(async tx => {
      const profile = await loadActiveProfile(uid, tx);
      assertCanUseGroup(request, profile, groupId);
      const group = await tx.get(db.collection('groups').doc(groupId));
      if (!group.exists) throw new HttpsError('not-found', 'This group could not be found.');
      const changes = {};
      if (data.muted !== undefined) {
        const until = { ...(profile.groupMuteUntil || {}) };
        if (data.muted) until[groupId] = data.muteFor === '8h' ? Date.now() + 8 * 3600000 : data.muteFor === '1w' ? Date.now() + 7 * 86400000 : 0;
        else delete until[groupId];
        changes.groupMuteUntil = until;
      }
      for (const key of keys) {
        const field = `${key}Groups`, values = list(profile, field).filter(id => id !== groupId);
        if (data[key]) values.push(groupId);
        if (values.length > 500) throw new HttpsError('resource-exhausted', 'You can save preferences for up to 500 groups.');
        changes[field] = values;
      }
      tx.update(db.collection('users').doc(uid), changes);
      const updated = { ...profile, ...changes };
      return { success: true, pinned: list(updated, 'pinnedGroups').includes(groupId), muted: muted(updated, groupId), muteUntil: updated.groupMuteUntil?.[groupId] || 0 };
    });
  }),

  searchGroupJobs: onCall(async request => {
    const uid = requireVerified(request), profile = await loadActiveProfile(uid);
    const groupId = cleanId(request.data?.groupId, 'group');
    assertCanUseGroup(request, profile, groupId);
    // "index" mode (WhatsApp-style search, owner rule 1 Jan 2027): the group's live posts, 200
    // per page, so the website can filter instantly as the person types. Members and staff only.
    const index = request.data?.index === true;
    const text = request.data?.query;
    if (!index && (typeof text !== 'string' || !text.trim() || text.length > 120)) throw new HttpsError('invalid-argument', 'Enter 1 to 120 characters to search.');
    const cursor = jobCursor(request.data?.cursor);
    if (cursor && typeof cursor !== 'object') throw new HttpsError('invalid-argument', 'Invalid search cursor.');
    const db = getFirestore();
    if (!(await db.collection('groups').doc(groupId).get()).exists) throw new HttpsError('not-found', 'This group could not be found.');
    let query = db.collection('jobs').where('groupId', '==', groupId).where('removed', '==', false)
      .orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
    if (cursor) query = query.startAfter(cursor.at, cursor.id);
    const size = index ? 200 : 100;
    const snapshot = await query.limit(size + 1).get();
    const scanned = snapshot.docs.slice(0, size), terms = index ? [] : text.trim().toLocaleLowerCase().split(/\s+/);
    const jobs = scanned.map(doc => ({ ...doc.data(), id: doc.id })).filter(job => {
      const value = [job.id, job.title, job.template, job.location, job.pay, job.posterName, ...(job.skills || [])].join(' ').toLocaleLowerCase();
      return !jobExpired(job) && terms.every(term => value.includes(term));
    });
    const last = scanned.at(-1);
    return { success: true, jobs, nextCursor: snapshot.docs.length > size ? { at: Number(last.data().createdAt), id: last.id } : null };
  }),

  // Group activity alerts are separate from private application/interview conversations.
  // A checkpoint makes retries and out-of-order trigger deliveries idempotent.
  notifyGroupPost: onDocumentWritten({ document: 'jobs/{jobId}', retry: true, timeoutSeconds: 540 }, async event => {
    const after = event.data?.after, before = event.data?.before;
    if (!after?.exists) return;
    const post = after.data(), at = Number(post.createdAt);
    if (!post.groupId || post.removed || jobExpired(post) || at < Date.now() - 30 * 86400000 || !Number.isFinite(at) || (before?.exists && Number(before.data().createdAt) === at)) return;
    const db = getFirestore(), group = await db.collection('groups').doc(post.groupId).get();
    if (!group.exists) return;
    const key = `${String(at).padStart(16, '0')}_${event.params.jobId}`;
    let cursor = null;
    do {
      let query = db.collection('users').where('joinedGroups', 'array-contains', post.groupId).orderBy(FieldPath.documentId());
      if (cursor) query = query.startAfter(cursor);
      const members = await query.limit(100).get();
      for (let i = 0; i < members.docs.length; i += 10) await Promise.all(members.docs.slice(i, i + 10).map(member => db.runTransaction(async tx => {
        const user = await tx.get(member.ref);
        const checkpoint = member.ref.collection('groupActivity').doc(post.groupId);
        const previous = await tx.get(checkpoint);
        const notice = db.collection('notifications').doc(member.id).collection('items').doc(`group_${post.groupId}`);
        const existing = await tx.get(notice);
        const livePost = await tx.get(after.ref);
        const profile = user.data();
        if (!user.exists || (profile.status && profile.status !== 'active') || !list(profile, 'joinedGroups').includes(post.groupId) ||
            !livePost.exists || livePost.data().removed || previous.data()?.key >= key) return;
        tx.set(checkpoint, { key, processingCreatedAt: at });
        if (member.id === post.posterId || muted(profile, post.groupId)) return;
        const now = Date.now();
        tx.set(notice, { id: notice.id, userId: member.id, type: 'group_post', groupId: post.groupId, jobId: event.params.jobId,
          title: group.data().name || 'Group activity', message: `${post.title || 'New job post'} · Job ID: ${event.params.jobId}`, read: false, createdAt: now });
        tx.set(db.collection('notifications').doc(member.id), {
          unread: FieldValue.increment(existing.exists && existing.data().read !== true ? 0 : 1), latestAt: now
        }, { merge: true });
      })));
      cursor = members.docs.length === 100 ? members.docs.at(-1).id : null;
    } while (cursor);
  })
});
