const { HttpsError } = require('firebase-functions/v2/https');
const { getFirestore, FieldPath, FieldValue } = require('firebase-admin/firestore');
const { requireVerified, loadActiveProfile } = require('./guards');
const { jobExpired } = require('./retention');
const list = (profile, key) => Array.isArray(profile?.[key]) ? profile[key] : [];
const muted = (profile, id) => list(profile, 'mutedGroups').includes(id) && (!profile.groupMuteUntil?.[id] || profile.groupMuteUntil[id] > Date.now());

// ── Group search index (cost plan item 7, 1 Jan 2027) ───────────────────────────────────────
// A compact copy of a group's live posts, split into documents of about 700 KB
// (feeds/search_{groupId}_{n}, with feeds/search_{groupId} as the index of chunks). It is shared
// by everyone searching the group, refreshed at most every 2 minutes by reading only posts that
// changed, and rebuilt in full once a day. Opening search reads ~1 document per 700 KB of posts
// instead of one read per post. Posts are kept oldest-first so a new post changes only the last
// chunk. Firestore TTL (expireAt) removes old index documents.
const DAY = 86400000;
const SEARCH_TTL_MS = 2 * 60 * 1000;
const SEARCH_CHUNK_BYTES = 700 * 1024;
const SEARCH_OVERLAP_MS = 60 * 1000;
const searchEntry = job => ({
  id: job.id, title: job.title || '', template: job.template || '', location: job.location || '', pay: job.pay || '',
  posterId: job.posterId || '', posterName: job.posterName || '', skills: Array.isArray(job.skills) ? job.skills : [],
  onBehalf: job.onBehalf ? { name: job.onBehalf.name || '' } : null, createdAt: Number(job.createdAt) || 0,
  expiresAt: Number(job.expiresAt) || 0, lastActivity: Number(job.lastActivity) || 0,
  firstPostedAt: Number(job.firstPostedAt) || 0, postedTimes: Array.isArray(job.postedTimes) ? job.postedTimes : []
});
function chunkEntries(entries) {
  const chunks = [[]];
  let size = 0;
  for (const entry of [...entries].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))) {
    const bytes = JSON.stringify(entry).length;
    if (size + bytes > SEARCH_CHUNK_BYTES && chunks.at(-1).length) { chunks.push([]); size = 0; }
    chunks.at(-1).push(entry); size += bytes;
  }
  return chunks;
}
async function searchIndex(db, groupId) {
  const now = Date.now(), metaRef = db.collection('feeds').doc(`search_${groupId}`), chunkRef = n => db.collection('feeds').doc(`search_${groupId}_${n}`);
  const meta = await metaRef.get(), data = meta.exists ? meta.data() : null;
  const born = Number(data?.cacheCreatedAt) || 0;
  if (data && now - Number(data.builtAt) < SEARCH_TTL_MS && now < born + DAY) return { chunks: Number(data.chunks) || 0, chunkRef };
  const jobs = db.collection('jobs');
  let entries = null, changes = null, oldChunks = [];
  if (data && now < born + DAY) {
    const changed = await jobs.where('groupId', '==', groupId).where('updatedAt', '>', Number(data.builtAt) - SEARCH_OVERLAP_MS).limit(200).get();
    if (!changed.docs.length) return { chunks: Number(data.chunks) || 0, chunkRef };   // nothing new: no writes
    if (changed.docs.length < 200) {
      changes = changed.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      oldChunks = await Promise.all(Array.from({ length: Number(data.chunks) || 0 }, (_, n) => chunkRef(n).get()));
      if (oldChunks.every(doc => doc.exists)) {
        const byId = new Map(oldChunks.flatMap(doc => doc.data().entries || []).map(entry => [entry.id, entry]));
        for (const job of changes) {
          if (job.removed || jobExpired(job)) byId.delete(job.id); else byId.set(job.id, searchEntry(job));
        }
        entries = [...byId.values()];
      }
    }
  }
  const fresh = entries === null;
  if (fresh) {   // first build, daily rebuild, many changes, or a missing chunk
    const all = await jobs.where('groupId', '==', groupId).where('removed', '==', false).get();
    entries = all.docs.map(doc => ({ id: doc.id, ...doc.data() })).filter(job => !jobExpired(job)).map(searchEntry);
    oldChunks = [];
  }
  const chunks = chunkEntries(entries), createdAt = fresh ? now : born, expireAt = new Date(createdAt + DAY);
  for (let n = 0; n < chunks.length; n++) {
    const before = oldChunks[n]?.exists ? JSON.stringify(oldChunks[n].data().entries || []) : null;
    if (before !== JSON.stringify(chunks[n])) await chunkRef(n).set({ entries: chunks[n], expireAt });
  }
  await metaRef.set({ chunks: chunks.length, builtAt: now, cacheCreatedAt: createdAt, expireAt });
  return { chunks: chunks.length, chunkRef };
}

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
    // "index" mode (WhatsApp-style search): the group's live posts from the shared search index,
    // one chunk per call (chunk 0 first), so the website can filter instantly as the person types.
    // Members and staff only.
    const index = request.data?.index === true;
    if (index) {
      const chunk = Number.isInteger(request.data?.chunk) && request.data.chunk >= 0 ? request.data.chunk : 0;
      const db = getFirestore();
      if (!(await db.collection('groups').doc(groupId).get()).exists) throw new HttpsError('not-found', 'This group could not be found.');
      const { chunks, chunkRef } = await searchIndex(db, groupId);
      const doc = chunk < chunks ? await chunkRef(chunk).get() : null;
      const jobs = (doc?.exists ? doc.data().entries || [] : []).filter(job => !jobExpired(job));
      return { success: true, jobs, chunks, nextChunk: chunk + 1 < chunks ? chunk + 1 : null, nextCursor: null };
    }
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

  // New posts no longer send a notice to every member (owner rule, 1 Jan 2027). The groups list
  // shows a WhatsApp-style "New" dot instead (getGroups / getGroupJobs keep groupSeenAt).

});
