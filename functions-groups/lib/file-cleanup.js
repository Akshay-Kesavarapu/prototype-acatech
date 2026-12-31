const { getStorage } = require('firebase-admin/storage');
const { all } = require('./retention');
async function removeObject(bucketName, path) {
  try { await getStorage().bucket(bucketName).file(path).delete({ ignoreNotFound: true }); }
  catch (error) { if (error.code !== 404 && !/No such object/.test(error.message || '')) throw error; }
}
async function purgeDriveFile(db, bucketName, uid, fileId) {
  const ref = db.collection('driveFiles').doc(uid).collection('files').doc(fileId);
  const current = await ref.get();
  if (current.exists && !current.data().deleting) return;
  await removeObject(bucketName, `drive/${uid}/${fileId}`);
  for await (const doc of all(db.collectionGroup('applications').where('fileId', '==', fileId))) {
    if (doc.data().applicantId !== uid) continue;
    await db.runTransaction(async tx => {
      const app = await tx.get(doc.ref);
      if (app.exists && app.data().applicantId === uid && app.data().fileId === fileId) tx.update(doc.ref, { fileId: null, resumeName: '' });
    });
  }
  await ref.delete();
}
async function purgeJobAttachment(db, bucketName, path) {
  await removeObject(bucketName, path);
  // Legacy/shared references cannot give an old job attachment a new lifetime.
  for await (const doc of all(db.collection('jobs').where('attachment.path', '==', path))) {
    await db.runTransaction(async tx => {
      const current = await tx.get(doc.ref);
      if (current.data()?.attachment?.path === path) tx.update(doc.ref, { attachment: null, updatedAt: Date.now() });
    });
  }
  for await (const doc of all(db.collection('feeds'))) {
    if ((doc.data().items || []).some(item => item.attachment?.path === path)) await doc.ref.delete();
  }
}
module.exports = { purgeDriveFile, removeObject, purgeJobAttachment };
