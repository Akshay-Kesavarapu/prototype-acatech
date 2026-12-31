// Read while the caller is still in the transaction's read phase; apply only
// after all other reads. The application transition and slot release are atomic.
async function prepareRelease(tx, jobRef, applicantId, now) {
  const bookingRef = jobRef.collection('interviewBookings').doc(applicantId);
  const planRef = jobRef.collection('interviewSlots').doc('current');
  const booking = await tx.get(bookingRef), plan = await tx.get(planRef);
  return () => {
    const data = booking.data();
    if (!booking.exists || data.releasedAt || Number(data.startAt) <= now) return;
    const slots = { ...(plan.data()?.slots || {}) };
    if (plan.exists && slots[data.slotId]) {
      slots[data.slotId] = { ...slots[data.slotId], booked: false };
      tx.update(planRef, { slots });
    }
    tx.update(bookingRef, { releasedAt: now });
  };
}
module.exports = { prepareRelease };
