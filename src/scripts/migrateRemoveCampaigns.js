const mongoose = require('mongoose');
const { connectDatabase, disconnectDatabase } = require('../config/db');
const { User, DonationType } = require('../models');
const { ROLES, ALL_PERMISSION_KEYS, INITIAL_DONATION_TYPES } = require('../constants/amana');

async function migrateLegacyCampaignData() {
  const db = mongoose.connection.db;
  if (!db) return { migrated: false };

  const stats = {
    usersUpgraded: 0,
    donationTypesUpdated: 0,
    donationsMigrated: 0,
    allocationsMigrated: 0,
    assignmentsMigrated: 0,
    assignmentItemsMigrated: 0,
    custodyMigrated: 0,
    disbursementsMigrated: 0,
    receiptsMigrated: 0,
    ledgerMigrated: 0,
  };

  // 1. Upgrade legacy single-role admins (who have empty permissions) to SUPER_ADMIN with verified active status
  const legacyAdmins = await User.find({
    role: ROLES.ADMIN,
    $or: [{ permissions: { $exists: false } }, { permissions: { $size: 0 } }],
  });
  if (legacyAdmins.length > 0) {
    const superAdminExists = await User.exists({ role: ROLES.SUPER_ADMIN });
    for (let i = 0; i < legacyAdmins.length; i++) {
      const u = legacyAdmins[i];
      if (!superAdminExists && i === 0) {
        u.role = ROLES.SUPER_ADMIN;
      }
      u.permissions = ALL_PERMISSION_KEYS;
      if (u.status === 'active' && !u.emailVerified) {
        u.emailVerified = true;
        u.emailVerifiedAt = u.emailVerifiedAt || new Date();
      }
      await u.save();
      stats.usersUpgraded += 1;
    }
  }

  // Ensure existing SUPER_ADMINs always have emailVerified & activated
  await User.updateMany(
    { role: ROLES.SUPER_ADMIN, status: 'active', emailVerified: { $ne: true } },
    { $set: { emailVerified: true, emailVerifiedAt: new Date() } }
  );

  // 2. Backfill DonationType unitType & labels cleanly
  for (const dt of INITIAL_DONATION_TYPES) {
    const res = await DonationType.updateOne(
      { key: dt.key, $or: [{ unitType: { $exists: false } }, { unitLabelAr: { $exists: false } }] },
      { $set: { unitType: dt.unitType, unitLabelAr: dt.unitLabelAr, unitLabelEn: dt.unitLabelEn } }
    );
    stats.donationTypesUpdated += res.modifiedCount || 0;
  }

  // 3. Build legacy campaign lookup map from existing 'campaigns' collection if present (without deleting history)
  const campaignNamesMap = new Map();
  const collections = await db.listCollections().toArray();
  const hasCampaignsCol = collections.some((c) => c.name === 'campaigns');
  if (hasCampaignsCol) {
    const legacyCampaigns = await db.collection('campaigns').find({}, { projection: { _id: 1, name: 1 } }).toArray();
    for (const c of legacyCampaigns) {
      campaignNamesMap.set(String(c._id), c.name || 'حملة سابقة');
    }
  }

  async function preserveLegacyCampaignField(collectionName, sourceField = 'campaignId') {
    if (!collections.some((c) => c.name === collectionName)) return 0;
    const col = db.collection(collectionName);
    const docs = await col
      .find({ [sourceField]: { $exists: true, $ne: null } }, { projection: { _id: 1, [sourceField]: 1, legacyCampaignId: 1, legacyCampaignName: 1 } })
      .toArray();
    let count = 0;
    for (const d of docs) {
      const cid = d[sourceField];
      const cname = d.legacyCampaignName || campaignNamesMap.get(String(cid)) || 'سجل تاريخي سابق';
      await col.updateOne(
        { _id: d._id },
        {
          $set: {
            legacyCampaignId: d.legacyCampaignId || cid,
            legacyCampaignName: cname,
          },
          $unset: { [sourceField]: '' },
        }
      );
      count += 1;
    }
    return count;
  }

  stats.donationsMigrated = await preserveLegacyCampaignField('donations', 'restrictedCampaignId');
  stats.allocationsMigrated = await preserveLegacyCampaignField('allocations', 'campaignId');
  stats.assignmentsMigrated = await preserveLegacyCampaignField('assignments', 'campaignId');
  stats.assignmentItemsMigrated = await preserveLegacyCampaignField('assignmentitems', 'campaignId');
  stats.custodyMigrated = await preserveLegacyCampaignField('custodytransactions', 'campaignId');
  stats.disbursementsMigrated = await preserveLegacyCampaignField('disbursements', 'campaignId');
  stats.receiptsMigrated = await preserveLegacyCampaignField('receipts', 'campaignId');
  stats.ledgerMigrated = await preserveLegacyCampaignField('financialledgers', 'campaignId');

  // Drop stale campaignId-based indexes if they exist safely
  const dropStaleIndex = async (colName, indexPrefix) => {
    if (!collections.some((c) => c.name === colName)) return;
    const col = db.collection(colName);
    const indexes = await col.indexes().catch(() => []);
    for (const idx of indexes) {
      if (idx.name && idx.name !== '_id_' && idx.name.includes(indexPrefix)) {
        await col.dropIndex(idx.name).catch(() => {});
      }
    }
  };
  await Promise.all([
    dropStaleIndex('donations', 'restrictedCampaignId'),
    dropStaleIndex('allocations', 'campaignId'),
    dropStaleIndex('assignments', 'campaignId'),
    dropStaleIndex('assignmentitems', 'campaignId'),
    dropStaleIndex('custodytransactions', 'campaignId'),
    dropStaleIndex('disbursements', 'campaignId'),
    dropStaleIndex('financialledgers', 'campaignId'),
  ]);

  return { migrated: true, stats };
}

if (require.main === module) {
  (async () => {
    await connectDatabase();
    const res = await migrateLegacyCampaignData();
    console.log('Legacy campaign removal migration completed:', JSON.stringify(res));
    await disconnectDatabase();
  })().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { migrateLegacyCampaignData };
