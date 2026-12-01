const { VerificationRecord, Session } = require('../models');
const { getNow } = require('../utils/clock');

async function expireStaleVerifications() {
  const result = await VerificationRecord.updateMany(
    { status: 'pending', expiresAt: { $lt: getNow() } },
    { $set: { status: 'expired' } }
  );
  return result.modifiedCount || 0;
}

async function cleanupExpiredSessions() {
  const now = getNow();
  const result = await Session.deleteMany({
    expiresAt: { $lte: now },
  });
  return result.deletedCount || 0;
}

function startVerificationCleanupJob(intervalMs = 60 * 1000) {
  const timer = setInterval(() => {
    expireStaleVerifications().catch(() => {});
    cleanupExpiredSessions().catch(() => {});
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = {
  expireStaleVerifications,
  cleanupExpiredSessions,
  startVerificationCleanupJob,
};
