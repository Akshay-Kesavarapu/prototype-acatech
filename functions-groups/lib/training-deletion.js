const { all } = require('./retention');
async function compactRequest(db, ref, trainingId) {
  await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    if (!current.exists || current.data().status !== 'approved' || (current.data().trainingId && current.data().trainingId !== trainingId)) return;
    const data = current.data();
    // Preserve request/decision history without retaining a second copy of the
    // deleted course's descriptions, assignments, schedule or links.
    const keep = ['id', 'title', 'status', 'requesterId', 'trainingId', 'createdAt', 'decidedAt', 'decidedBy'];
    const history = Object.fromEntries(keep.filter(key => data[key] !== undefined).map(key => [key, data[key]]));
    tx.set(ref, { ...history, courseDeletedAt: data.courseDeletedAt || Date.now() });
  });
}
async function preserveTrainingRecords(db, ref, requestId = null) {
  for await (const payment of all(ref.collection('payments'))) await db.collection('paymentRecords').doc(`${ref.id.length}_${ref.id}_${payment.id}`).set({ ...payment.data(), trainingId: ref.id, originalPaymentId: payment.id });
  const requests = new Map();
  for await (const doc of all(db.collection('trainingRequests').where('trainingId', '==', ref.id))) requests.set(doc.id, doc.ref);
  if (requestId) requests.set(requestId, db.collection('trainingRequests').doc(requestId));
  for (const request of requests.values()) await compactRequest(db, request, ref.id);
}
module.exports = { preserveTrainingRecords, compactRequest };
