const mongoose = require('mongoose');
const { connectDatabase } = require('../config/db');
const { Beneficiary, BeneficiaryRequest, BeneficiaryCase, Family } = require('../models');
const {
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_KEYS,
  getEconomicStatusLabelAr,
  normalizeEconomicStatus,
  normalizeSocialStatus,
  normalizePrimaryCaseType,
} = require('../constants/amana');

const DISTINCT_PRIMARY_CASE_SIGNALS = ['orphan', 'chronic_illness', 'disability', 'medical_treatment'];

async function migrateBeneficiaryClassifications() {
  const stats = {
    beneficiariesMigrated: 0,
    beneficiariesFlaggedForReconciliation: 0,
    requestsMigrated: 0,
    familiesMigrated: 0,
  };

  const beneficiaries = await Beneficiary.find({}).lean();
  for (const b of beneficiaries) {
    const conds = Array.isArray(b.conditions) ? b.conditions : [];
    const hasValidEcon = b.economicStatus && ECONOMIC_STATUS_KEYS.includes(b.economicStatus);
    const hasValidSocial = b.socialStatus && SOCIAL_STATUS_KEYS.includes(b.socialStatus);
    const hasValidCase = b.primaryCaseType && PRIMARY_CASE_TYPE_KEYS.includes(b.primaryCaseType);

    if (hasValidEcon && hasValidSocial && hasValidCase && (conds.length === 0 || (b.legacyConditions && b.legacyConditions.length > 0))) {
      continue;
    }

    const nextEcon = hasValidEcon
      ? b.economicStatus
      : normalizeEconomicStatus(b.economicSituation, conds) || 'POOR';
    const nextSocial = hasValidSocial
      ? b.socialStatus
      : normalizeSocialStatus(b.socialStatus, conds) || 'OTHER';
    const nextCase = hasValidCase
      ? b.primaryCaseType
      : normalizePrimaryCaseType('', conds) || 'OTHER';

    const distinctCaseSignals = conds.filter((c) => DISTINCT_PRIMARY_CASE_SIGNALS.includes(c));
    const needsReconciliation = distinctCaseSignals.length > 1 && !b.needsClassificationReconciliation;

    const update = {
      $set: {
        economicStatus: nextEcon,
        socialStatus: nextSocial,
        primaryCaseType: nextCase,
        economicSituation: b.economicSituation || getEconomicStatusLabelAr(nextEcon),
      },
    };

    if (!b.legacyEconomicSituation && b.economicSituation) {
      update.$set.legacyEconomicSituation = b.economicSituation;
    }
    if (!b.legacySocialStatus && b.socialStatus && !SOCIAL_STATUS_KEYS.includes(b.socialStatus)) {
      update.$set.legacySocialStatus = b.socialStatus;
    }
    if ((!b.legacyConditions || b.legacyConditions.length === 0) && conds.length > 0) {
      update.$set.legacyConditions = conds;
    }
    if (needsReconciliation) {
      update.$set.needsClassificationReconciliation = true;
      stats.beneficiariesFlaggedForReconciliation += 1;
    }

    await Beneficiary.updateOne({ _id: b._id }, update);
    stats.beneficiariesMigrated += 1;

    if (conds.length > 1) {
      await BeneficiaryCase.updateMany(
        { beneficiaryId: b._id, caseType: { $ne: nextCase } },
        { $set: { isHistoricalLegacy: true } }
      );
    }
  }

  const requests = await BeneficiaryRequest.find({}).lean();
  for (const r of requests) {
    const conds = Array.isArray(r.conditions) ? r.conditions : [];
    const hasValidEcon = r.economicStatus && ECONOMIC_STATUS_KEYS.includes(r.economicStatus);
    const hasValidSocial = r.socialStatus && SOCIAL_STATUS_KEYS.includes(r.socialStatus);
    const hasValidCase = r.primaryCaseType && PRIMARY_CASE_TYPE_KEYS.includes(r.primaryCaseType);

    if (hasValidEcon && hasValidSocial && hasValidCase) continue;

    const nextEcon = hasValidEcon
      ? r.economicStatus
      : normalizeEconomicStatus(r.economicCondition, conds) || 'POOR';
    const nextSocial = hasValidSocial
      ? r.socialStatus
      : normalizeSocialStatus(r.socialCondition, conds) || 'OTHER';
    const nextCase = hasValidCase
      ? r.primaryCaseType
      : normalizePrimaryCaseType('', conds) || 'OTHER';

    await BeneficiaryRequest.updateOne(
      { _id: r._id },
      {
        $set: {
          economicStatus: nextEcon,
          socialStatus: nextSocial,
          primaryCaseType: nextCase,
          legacyConditions: (!r.legacyConditions || r.legacyConditions.length === 0) ? conds : r.legacyConditions,
        },
      }
    );
    stats.requestsMigrated += 1;
  }

  const families = await Family.find({}).lean();
  for (const f of families) {
    const hasValidEcon = f.economicStatus && ECONOMIC_STATUS_KEYS.includes(f.economicStatus);
    const hasValidSocial = f.socialStatus && SOCIAL_STATUS_KEYS.includes(f.socialStatus);
    if (hasValidEcon && hasValidSocial) continue;

    await Family.updateOne(
      { _id: f._id },
      {
        $set: {
          economicStatus: hasValidEcon
            ? f.economicStatus
            : normalizeEconomicStatus(f.economicSituation) || 'POOR',
          socialStatus: hasValidSocial
            ? f.socialStatus
            : normalizeSocialStatus(f.socialStatus) || 'OTHER',
        },
      }
    );
    stats.familiesMigrated += 1;
  }

  return stats;
}

if (require.main === module) {
  (async () => {
    await connectDatabase();
    const res = await migrateBeneficiaryClassifications();
    console.log('Beneficiary classification migration complete:', res);
    await mongoose.disconnect();
    process.exit(0);
  })().catch((err) => {
    console.error('Beneficiary classification migration failed:', err);
    process.exit(1);
  });
}

module.exports = { migrateBeneficiaryClassifications };
