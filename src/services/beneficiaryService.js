const mongoose = require('mongoose');
const {
  Family,
  FamilyMember,
  Beneficiary,
  BeneficiaryCase,
  AssignmentItem,
  VerificationRecord,
} = require('../models');
const {
  CONDITION_KEYS,
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_KEYS,
  getEconomicStatusLabelAr,
  getSocialStatusLabelAr,
  getPrimaryCaseTypeLabelAr,
  getConditionLabelAr,
  normalizeEconomicStatus,
  normalizeSocialStatus,
  normalizePrimaryCaseType,
  isAdminRole,
} = require('../constants/amana');
const {
  normalizeEgyptianPhone,
  isValidEgyptianPhone,
  normalizeNationalId,
  isValidEgyptianNationalId,
  hashNationalId,
  encryptSensitiveField,
  maskPhone,
  maskNationalIdLast4,
  generateReference,
} = require('../utils/crypto');
const { normalizeArabicText, buildArabicTokenRegexes } = require('../utils/arabicSearch');
const { parsePagination, buildPaginationMeta } = require('../utils/pagination');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');

async function generateNextFamilyCode(session = null) {
  const count = await Family.countDocuments().session(session);
  let seq = count + 1;
  while (seq < count + 1000) {
    const candidate = `FAM-${String(seq).padStart(5, '0')}`;
    const exists = await Family.exists({ familyCode: candidate }).session(session);
    if (!exists) return candidate;
    seq += 1;
  }
  return generateReference('FAM');
}

async function generateNextBeneficiaryCode(session = null) {
  const count = await Beneficiary.countDocuments().session(session);
  let seq = count + 1;
  while (seq < count + 1000) {
    const candidate = `BEN-${String(seq).padStart(5, '0')}`;
    const exists = await Beneficiary.exists({ beneficiaryCode: candidate }).session(session);
    if (!exists) return candidate;
    seq += 1;
  }
  return generateReference('BEN');
}

function normalizeConditionKeyList(rawList = []) {
  let arr = rawList;
  if (typeof rawList === 'string') {
    try {
      arr = JSON.parse(rawList);
    } catch (_e) {
      arr = rawList.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(arr)) return [];
  const extracted = arr
    .map((item) => {
      if (typeof item === 'object' && item !== null) return item.key || item.value || '';
      return String(item || '').trim();
    })
    .filter((k) => CONDITION_KEYS.includes(k));
  return [...new Set(extracted)];
}

function formatConditionsCompact(conditionKeys = []) {
  return normalizeConditionKeyList(conditionKeys).map((key) => ({
    key,
    labelAr: getConditionLabelAr(key),
  }));
}

function validateAndNormalizeClassification(payload = {}, fallbackDoc = null) {
  const conds = normalizeConditionKeyList(payload.conditions);

  let economicStatus = fallbackDoc?.economicStatus || null;
  if (payload.economicStatus !== undefined && String(payload.economicStatus).trim() !== '') {
    const rawUpper = String(payload.economicStatus).trim().toUpperCase();
    if (!ECONOMIC_STATUS_KEYS.includes(rawUpper)) {
      throw new AppError('قيمة الوضع الاقتصادي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    economicStatus = rawUpper;
  } else {
    const rawEcon = payload.economicCondition || payload.economicSituation;
    const inferred = normalizeEconomicStatus(rawEcon, conds);
    if (inferred) economicStatus = inferred;
  }
  if (!economicStatus) economicStatus = 'POOR';

  let socialStatus = fallbackDoc?.socialStatus || null;
  if (payload.socialStatus !== undefined && String(payload.socialStatus).trim() !== '') {
    const rawUpper = String(payload.socialStatus).trim().toUpperCase();
    const mapped = SOCIAL_STATUS_KEYS.includes(rawUpper)
      ? rawUpper
      : normalizeSocialStatus(payload.socialStatus, conds);
    if (!mapped || !SOCIAL_STATUS_KEYS.includes(mapped)) {
      throw new AppError('قيمة الحالة الاجتماعية غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    socialStatus = mapped;
  } else {
    const rawSoc = payload.socialCondition || payload.maritalStatus;
    const inferred = normalizeSocialStatus(rawSoc, conds);
    if (inferred) socialStatus = inferred;
  }
  if (!socialStatus || !SOCIAL_STATUS_KEYS.includes(socialStatus)) socialStatus = 'OTHER';

  let primaryCaseType = fallbackDoc?.primaryCaseType || null;
  if (payload.primaryCaseType !== undefined && String(payload.primaryCaseType).trim() !== '') {
    const rawUpper = String(payload.primaryCaseType).trim().toUpperCase();
    if (!PRIMARY_CASE_TYPE_KEYS.includes(rawUpper)) {
      throw new AppError('قيمة تصنيف الحالة الرئيسي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    primaryCaseType = rawUpper;
  } else {
    const inferred = normalizePrimaryCaseType('', conds);
    if (inferred) primaryCaseType = inferred;
  }
  if (!primaryCaseType) primaryCaseType = 'OTHER';

  return {
    economicStatus,
    socialStatus,
    primaryCaseType,
    conditions: conds,
  };
}

function buildClassificationDisplayFields(doc) {
  const economicStatus = doc.economicStatus || normalizeEconomicStatus(doc.economicSituation, doc.conditions) || 'POOR';
  const socialStatus = normalizeSocialStatus(doc.socialStatus, doc.conditions) || 'OTHER';
  const primaryCaseType = doc.primaryCaseType || normalizePrimaryCaseType('', doc.conditions) || 'OTHER';

  const economicStatusLabelAr = getEconomicStatusLabelAr(economicStatus);
  const socialStatusLabelAr = getSocialStatusLabelAr(socialStatus);
  const primaryCaseTypeLabelAr = getPrimaryCaseTypeLabelAr(primaryCaseType);

  const legacyConditions = normalizeConditionKeyList(
    Array.isArray(doc.legacyConditions) && doc.legacyConditions.length > 0 ? doc.legacyConditions : doc.conditions
  );
  const conditionLabels = legacyConditions.map((k) => getConditionLabelAr(k));

  return {
    economicStatus,
    economicStatusLabelAr,
    socialStatus,
    socialStatusLabelAr,
    primaryCaseType,
    primaryCaseTypeLabelAr,
    classificationSummaryAr: [primaryCaseTypeLabelAr, economicStatusLabelAr, socialStatusLabelAr].filter(Boolean).join(' • '),
    legacyConditions,
    legacyConditionsLabels: conditionLabels,
    needsClassificationReconciliation: Boolean(doc.needsClassificationReconciliation),
    conditionLabels,
  };
}

function formatBeneficiaryAdminView(doc, familyDoc = null) {
  const cls = buildClassificationDisplayFields(doc);
  const resolvedHeadName = familyDoc?.headName || doc.familyId?.headName || doc.fullName;

  return {
    id: String(doc._id),
    beneficiaryCode: doc.beneficiaryCode,
    familyId: String(doc.familyId?._id || doc.familyId),
    familyCode: familyDoc?.familyCode || doc.familyId?.familyCode || null,
    headName: resolvedHeadName,
    familyHeadName: resolvedHeadName,
    membersCount: familyDoc?.membersCount || doc.familyId?.membersCount || 1,
    fullName: doc.fullName,
    isHeadOfFamily: doc.isHeadOfFamily,
    phone: doc.phone,
    maskedPhone: maskPhone(doc.phone),
    alternativePhone: doc.alternativePhone || '',
    maskedNationalId: maskNationalIdLast4(doc.nationalIdLast4),
    nationalIdLast4: doc.nationalIdLast4 || '',
    governorate: doc.governorate,
    cityDistrict: doc.cityDistrict,
    village: doc.village || '',
    address: doc.address,
    detailedAddress: doc.address,
    economicSituation: doc.economicSituation || cls.economicStatusLabelAr,
    legacyEconomicSituation: doc.legacyEconomicSituation || '',
    legacySocialStatus: doc.legacySocialStatus || '',
    ...cls,
    conditions: formatConditionsCompact(doc.conditions),
    eligibilityStatus: doc.eligibilityStatus,
    beneficiaryStatus: doc.beneficiaryStatus,
    decisionReason: doc.decisionReason || '',
    assessmentDate: doc.assessmentDate,
    reviewDate: doc.reviewDate,
    reassessmentDate: doc.reassessmentDate,
    supportingDocuments: doc.supportingDocuments || [],
    registrationDate: doc.registrationDate || doc.createdAt,
    createdAt: doc.createdAt,
  };
}

async function createFamilyAndBeneficiary(payload, adminUser, meta = {}) {
  const cleanPhone = normalizeEgyptianPhone(payload.primaryPhone || payload.phone);
  if (!isValidEgyptianPhone(cleanPhone)) {
    throw new AppError('يرجى إدخال رقم هاتف مصري صحيح (11 رقماً يبدأ بـ 01)', 400, 'INVALID_PHONE');
  }

  let cleanAltPhone = '';
  if (payload.alternativePhone) {
    cleanAltPhone = normalizeEgyptianPhone(payload.alternativePhone);
    if (!isValidEgyptianPhone(cleanAltPhone)) {
      throw new AppError('رقم الهاتف البديل غير صالح', 400, 'INVALID_PHONE');
    }
  }

  let nidHash = undefined;
  let nidEncrypted = undefined;
  let nidLast4 = undefined;
  if (payload.nationalId) {
    const cleanNid = normalizeNationalId(payload.nationalId);
    if (!isValidEgyptianNationalId(cleanNid)) {
      throw new AppError('الرقم القومي يجب أن يتكون من 14 رقماً صحيحاً', 400, 'INVALID_NATIONAL_ID');
    }
    nidHash = hashNationalId(cleanNid);
    const [existingBen, existingFam] = await Promise.all([
      Beneficiary.exists({ nationalIdHash: nidHash }),
      Family.exists({ nationalIdHash: nidHash }),
    ]);
    if (existingBen || existingFam) {
      throw new AppError('يوجد مستفيد أو ملف أسرة مسجل مسبقاً بنفس الرقم القومي', 409, 'DUPLICATE_NATIONAL_ID');
    }
    nidEncrypted = encryptSensitiveField(cleanNid);
    nidLast4 = cleanNid.slice(-4);
  }

  const cls = validateAndNormalizeClassification(payload);
  const headName = (payload.headName || payload.familyHeadName || payload.fullName || '').trim();
  const fullName = (payload.fullName || payload.headName || '').trim();

  if (!headName || !fullName) {
    throw new AppError('اسم المستفيد واسم رب الأسرة مطلوبان', 400, 'VALIDATION_ERROR');
  }

  const address = (payload.detailedAddress || payload.address || '').trim();
  if (!payload.governorate || !payload.cityDistrict || !address) {
    throw new AppError('المحافظة والمركز والعنوان التفصيلي مطلوبة', 400, 'VALIDATION_ERROR');
  }

  return withMongoTransaction(async (session) => {
    const familyCode = await generateNextFamilyCode(session);
    const beneficiaryCode = await generateNextBeneficiaryCode(session);

    const [family] = await Family.create(
      [
        {
          familyCode,
          headName,
          headNameNormalized: normalizeArabicText(headName),
          nationalIdHash: nidHash,
          nationalIdEncrypted: nidEncrypted,
          nationalIdLast4: nidLast4,
          primaryPhone: cleanPhone,
          alternativePhone: cleanAltPhone || undefined,
          governorate: payload.governorate.trim(),
          cityDistrict: payload.cityDistrict.trim(),
          village: (payload.village || '').trim(),
          detailedAddress: address,
          membersCount: Math.max(1, Number(payload.membersCount || 1)),
          economicStatus: cls.economicStatus,
          economicSituation: getEconomicStatusLabelAr(cls.economicStatus),
          socialStatus: cls.socialStatus,
          housingInfo: (payload.housingInfo || '').trim(),
          internalNotes: (payload.adminPrivateNotes || '').trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    const eligibilityStatus = payload.eligibilityStatus || 'PENDING_REVIEW';

    const [beneficiary] = await Beneficiary.create(
      [
        {
          beneficiaryCode,
          familyId: family._id,
          fullName,
          fullNameNormalized: normalizeArabicText(fullName),
          isHeadOfFamily: payload.isHeadOfFamily !== false,
          nationalIdHash: nidHash,
          nationalIdEncrypted: nidEncrypted,
          nationalIdLast4: nidLast4,
          phone: cleanPhone,
          alternativePhone: cleanAltPhone || undefined,
          governorate: payload.governorate.trim(),
          cityDistrict: payload.cityDistrict.trim(),
          village: (payload.village || '').trim(),
          address,
          economicStatus: cls.economicStatus,
          socialStatus: cls.socialStatus,
          primaryCaseType: cls.primaryCaseType,
          economicSituation: getEconomicStatusLabelAr(cls.economicStatus),
          conditions: cls.conditions,
          legacyConditions: cls.conditions,
          eligibilityStatus,
          reviewDate: eligibilityStatus !== 'PENDING_REVIEW' ? new Date() : undefined,
          reviewedBy: eligibilityStatus !== 'PENDING_REVIEW' ? adminUser.id : undefined,
          decisionReason: (payload.decisionReason || '').trim(),
          internalNotes: (payload.adminPrivateNotes || '').trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    if (Array.isArray(payload.members) && payload.members.length > 0) {
      const memberDocs = payload.members.map((m) => ({
        familyId: family._id,
        fullName: m.fullName.trim(),
        fullNameNormalized: normalizeArabicText(m.fullName),
        relationship: m.relationship.trim(),
        ageOrBirthDate: String(m.ageOrBirthDate || '').trim(),
        gender: m.gender || 'unspecified',
        assistanceInfo: m.assistanceInfo || '',
        notes: m.notes || '',
        createdBy: adminUser.id,
      }));
      await FamilyMember.create(memberDocs, { session, ordered: true });
    }

    const caseTypesToCreate = cls.conditions.length > 0 ? cls.conditions : [cls.primaryCaseType];
    const caseDocs = caseTypesToCreate.map((c) => ({
      beneficiaryId: beneficiary._id,
      familyId: family._id,
      caseType: c,
      description: (payload.caseDescription || '').trim(),
      eligibilityStatus,
      reviewerId: eligibilityStatus !== 'PENDING_REVIEW' ? adminUser.id : undefined,
      submittedBy: adminUser.id,
    }));
    await BeneficiaryCase.create(caseDocs, { session, ordered: true });

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'BENEFICIARY_CREATED',
        entityType: 'Beneficiary',
        entityId: beneficiary._id,
        newValues: {
          beneficiaryCode,
          familyCode,
          fullName,
          phone: cleanPhone,
          eligibilityStatus,
          economicStatus: cls.economicStatus,
          socialStatus: cls.socialStatus,
          primaryCaseType: cls.primaryCaseType,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return formatBeneficiaryAdminView(beneficiary, family);
  });
}

/**
 * Manual Beneficiary Search.
 * STRICT PRIVACY RULE:
 * Returns ONLY { id, fullName, primaryCaseType, primaryCaseTypeLabelAr, economicStatus, economicStatusLabelAr, socialStatus, socialStatusLabelAr, conditionLabels, conditions }
 * so no extra personal data (code, phone, national ID, address, family members, notes, financial history)
 * is exposed in search results.
 */
async function searchBeneficiaries(queryParams, currentUser) {
  const q = String(queryParams.q || '').trim();
  const { page, limit, skip } = parsePagination(queryParams, { defaultLimit: 20, maxLimit: 50 });

  if (!q) {
    return {
      items: [],
      pagination: buildPaginationMeta(page, limit, 0),
    };
  }

  const filter = {
    beneficiaryStatus: 'active',
  };

  if (currentUser.role === 'distributor') {
    const activeItems = await AssignmentItem.find({
      distributorId: new mongoose.Types.ObjectId(currentUser.id),
      status: { $in: ['assigned', 'in_progress'] },
    })
      .select('beneficiaryId')
      .lean();

    const allowedIds = [...new Set(activeItems.map((item) => String(item.beneficiaryId)))].map(
      (id) => new mongoose.Types.ObjectId(id)
    );

    if (allowedIds.length === 0) {
      return {
        items: [],
        pagination: buildPaginationMeta(page, limit, 0),
      };
    }

    filter._id = { $in: allowedIds };
    filter.eligibilityStatus = 'APPROVED';
  } else {
    if (queryParams.eligibilityStatus) {
      filter.eligibilityStatus = String(queryParams.eligibilityStatus).toUpperCase();
    }
    if (queryParams.onlyApproved === 'true') {
      filter.eligibilityStatus = 'APPROVED';
    }
  }

  const tokenRegexes = buildArabicTokenRegexes(q);
  if (tokenRegexes.length > 0) {
    if (isAdminRole(currentUser.role)) {
      filter.$and = tokenRegexes.map((rx) => ({
        $or: [
          { fullName: rx },
          { fullNameNormalized: rx },
          { beneficiaryCode: rx },
          { phone: rx },
        ],
      }));
    } else {
      filter.$and = tokenRegexes.map((rx) => ({
        $or: [{ fullName: rx }, { fullNameNormalized: rx }],
      }));
    }
  }

  const [total, rows] = await Promise.all([
    Beneficiary.countDocuments(filter),
    Beneficiary.find(filter)
      .select('_id fullName economicStatus socialStatus primaryCaseType economicSituation conditions')
      .sort({ fullName: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  const items = rows.map((row) => {
    const cls = buildClassificationDisplayFields(row);
    return {
      id: String(row._id),
      fullName: row.fullName,
      economicStatus: cls.economicStatus,
      economicStatusLabelAr: cls.economicStatusLabelAr,
      socialStatus: cls.socialStatus,
      socialStatusLabelAr: cls.socialStatusLabelAr,
      primaryCaseType: cls.primaryCaseType,
      primaryCaseTypeLabelAr: cls.primaryCaseTypeLabelAr,
      classificationSummaryAr: cls.classificationSummaryAr,
      conditionLabels: cls.conditionLabels,
      conditions: formatConditionsCompact(row.conditions),
    };
  });

  return {
    items,
    pagination: buildPaginationMeta(page, limit, total),
  };
}

async function listBeneficiariesAdmin(queryParams) {
  const { page, limit, skip, sortSpec } = parsePagination(queryParams, {
    defaultLimit: 20,
    maxLimit: 100,
    allowedSortFields: ['createdAt', 'fullName', 'eligibilityStatus', 'governorate'],
    defaultSortBy: 'createdAt',
  });

  const filter = {};
  if (queryParams.eligibilityStatus) {
    filter.eligibilityStatus = String(queryParams.eligibilityStatus).toUpperCase();
  }
  if (queryParams.governorate) {
    filter.governorate = String(queryParams.governorate).trim();
  }
  if (queryParams.economicStatus) {
    filter.economicStatus = String(queryParams.economicStatus).trim().toUpperCase();
  }
  if (queryParams.socialStatus) {
    filter.socialStatus = String(queryParams.socialStatus).trim().toUpperCase();
  }
  if (queryParams.primaryCaseType) {
    filter.primaryCaseType = String(queryParams.primaryCaseType).trim().toUpperCase();
  }
  if (queryParams.condition) {
    filter.conditions = String(queryParams.condition).trim();
  }
  if (queryParams.needsClassificationReconciliation === 'true') {
    filter.needsClassificationReconciliation = true;
  }
  if (queryParams.q) {
    const tokenRegexes = buildArabicTokenRegexes(queryParams.q);
    if (tokenRegexes.length > 0) {
      const familyMatchClauses = tokenRegexes.map((rx) => ({
        $or: [{ familyCode: rx }, { headName: rx }, { headNameNormalized: rx }],
      }));
      const matchedFamilies = await Family.find({ $and: familyMatchClauses })
        .select('_id')
        .limit(100)
        .lean();
      const matchedFamilyIds = matchedFamilies.map((f) => f._id);

      filter.$and = tokenRegexes.map((rx) => ({
        $or: [
          { fullName: rx },
          { fullNameNormalized: rx },
          { beneficiaryCode: rx },
          { phone: rx },
          ...(matchedFamilyIds.length > 0 ? [{ familyId: { $in: matchedFamilyIds } }] : []),
        ],
      }));
    }
  }

  const [total, docs] = await Promise.all([
    Beneficiary.countDocuments(filter),
    Beneficiary.find(filter)
      .populate('familyId', 'familyCode headName membersCount')
      .sort(sortSpec)
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  return {
    items: docs.map((d) => formatBeneficiaryAdminView(d)),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

async function getBeneficiaryDetailsAdmin(beneficiaryId) {
  const doc = await Beneficiary.findById(beneficiaryId)
    .populate('familyId')
    .select('+internalNotes')
    .lean();
  if (!doc) throw new AppError('المستفيد غير موجود', 404, 'BENEFICIARY_NOT_FOUND');

  const [members, cases] = await Promise.all([
    FamilyMember.find({ familyId: doc.familyId._id || doc.familyId }).sort({ createdAt: 1 }).lean(),
    BeneficiaryCase.find({ beneficiaryId: doc._id }).sort({ createdAt: -1 }).lean(),
  ]);

  return {
    ...formatBeneficiaryAdminView(doc),
    adminPrivateNotes: doc.internalNotes || '',
    family: doc.familyId
      ? {
          id: String(doc.familyId._id),
          familyCode: doc.familyId.familyCode,
          headName: doc.familyId.headName,
          membersCount: doc.familyId.membersCount,
          housingInfo: doc.familyId.housingInfo || '',
          detailedAddress: doc.familyId.detailedAddress,
          fileStatus: doc.familyId.fileStatus,
        }
      : null,
    familyMembers: members.map((m) => ({
      id: String(m._id),
      fullName: m.fullName,
      relationship: m.relationship,
      ageOrBirthDate: m.ageOrBirthDate,
      gender: m.gender,
      assistanceInfo: m.assistanceInfo || '',
      memberStatus: m.memberStatus,
      removedAt: m.removedAt || null,
      removalReason: m.removalReason || '',
      notes: m.notes || '',
    })),
    cases: cases.map((c) => ({
      id: String(c._id),
      caseType: c.caseType,
      caseLabelAr: getPrimaryCaseTypeLabelAr(c.caseType),
      description: c.description || '',
      eligibilityStatus: c.eligibilityStatus,
      decisionReason: c.decisionReason || '',
      reviewNotes: c.reviewNotes || '',
      isHistoricalLegacy: Boolean(c.isHistoricalLegacy),
      assessmentDate: c.assessmentDate,
      reassessmentDate: c.reassessmentDate,
    })),
  };
}

async function updateBeneficiaryAdmin(beneficiaryId, updates, adminUser, meta = {}) {
  const doc = await Beneficiary.findById(beneficiaryId).select('+internalNotes');
  if (!doc) throw new AppError('المستفيد غير موجود', 404, 'BENEFICIARY_NOT_FOUND');

  const family = await Family.findById(doc.familyId);
  const previousValues = {
    fullName: doc.fullName,
    phone: doc.phone,
    alternativePhone: doc.alternativePhone || '',
    governorate: doc.governorate,
    cityDistrict: doc.cityDistrict,
    address: doc.address,
    economicStatus: doc.economicStatus,
    socialStatus: doc.socialStatus,
    primaryCaseType: doc.primaryCaseType,
    conditions: doc.conditions,
    eligibilityStatus: doc.eligibilityStatus,
    beneficiaryStatus: doc.beneficiaryStatus,
  };

  const changedFields = [];
  if (updates.fullName && updates.fullName.trim() !== doc.fullName) {
    doc.fullName = updates.fullName.trim();
    doc.fullNameNormalized = normalizeArabicText(doc.fullName);
    changedFields.push('fullName');
  }

  let phoneChanged = false;
  if (updates.phone) {
    const cleanPhone = normalizeEgyptianPhone(updates.phone);
    if (!isValidEgyptianPhone(cleanPhone)) {
      throw new AppError('رقم الهاتف المصري غير صالح', 400, 'INVALID_PHONE');
    }
    if (cleanPhone !== doc.phone) {
      doc.phone = cleanPhone;
      if (family) family.primaryPhone = cleanPhone;
      phoneChanged = true;
      changedFields.push('phone');
    }
  }

  if (updates.alternativePhone !== undefined) {
    const cleanAlt = updates.alternativePhone ? normalizeEgyptianPhone(updates.alternativePhone) : '';
    if (cleanAlt && !isValidEgyptianPhone(cleanAlt)) {
      throw new AppError('رقم الهاتف البديل غير صالح', 400, 'INVALID_PHONE');
    }
    doc.alternativePhone = cleanAlt || undefined;
    if (family) family.alternativePhone = cleanAlt || undefined;
    changedFields.push('alternativePhone');
  }

  if (updates.nationalId) {
    const cleanNid = normalizeNationalId(updates.nationalId);
    if (!isValidEgyptianNationalId(cleanNid)) {
      throw new AppError('الرقم القومي يجب أن يتكون من 14 رقماً صحيحاً', 400, 'INVALID_NATIONAL_ID');
    }
    const newHash = hashNationalId(cleanNid);
    const conflict = await Beneficiary.exists({ nationalIdHash: newHash, _id: { $ne: doc._id } });
    if (conflict) {
      throw new AppError('الرقم القومي مسجل لمستفيد آخر', 409, 'DUPLICATE_NATIONAL_ID');
    }
    doc.nationalIdHash = newHash;
    doc.nationalIdEncrypted = encryptSensitiveField(cleanNid);
    doc.nationalIdLast4 = cleanNid.slice(-4);
    changedFields.push('nationalId');
  }

  const addressInput = updates.address !== undefined ? updates.address : updates.detailedAddress;
  if (addressInput !== undefined && String(addressInput).trim() !== '' && String(addressInput).trim() !== doc.address) {
    doc.address = String(addressInput).trim();
    changedFields.push('address');
  }

  for (const field of ['governorate', 'cityDistrict', 'village']) {
    if (updates[field] !== undefined && String(updates[field]).trim() !== String(doc[field] || '')) {
      if (field !== 'village' && String(updates[field]).trim() === '') continue;
      doc[field] = String(updates[field]).trim();
      changedFields.push(field);
    }
  }

  if (updates.economicStatus !== undefined && String(updates.economicStatus).trim() !== '') {
    const upper = String(updates.economicStatus).trim().toUpperCase();
    if (!ECONOMIC_STATUS_KEYS.includes(upper)) {
      throw new AppError('قيمة الوضع الاقتصادي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.economicStatus = upper;
    doc.economicSituation = getEconomicStatusLabelAr(upper);
    changedFields.push('economicStatus');
  } else if (updates.economicSituation !== undefined && String(updates.economicSituation).trim() !== '') {
    doc.economicSituation = String(updates.economicSituation).trim();
    doc.economicStatus = normalizeEconomicStatus(doc.economicSituation) || doc.economicStatus;
    changedFields.push('economicSituation');
  }

  if (updates.socialStatus !== undefined && String(updates.socialStatus).trim() !== '') {
    const upper = String(updates.socialStatus).trim().toUpperCase();
    const mapped = SOCIAL_STATUS_KEYS.includes(upper) ? upper : normalizeSocialStatus(updates.socialStatus);
    if (!mapped || !SOCIAL_STATUS_KEYS.includes(mapped)) {
      throw new AppError('قيمة الحالة الاجتماعية غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.socialStatus = mapped;
    changedFields.push('socialStatus');
  }

  if (updates.primaryCaseType !== undefined && String(updates.primaryCaseType).trim() !== '') {
    const upper = String(updates.primaryCaseType).trim().toUpperCase();
    if (!PRIMARY_CASE_TYPE_KEYS.includes(upper)) {
      throw new AppError('قيمة تصنيف الحالة الرئيسي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.primaryCaseType = upper;
    doc.needsClassificationReconciliation = false;
    changedFields.push('primaryCaseType');
  }

  const parsedConditions = normalizeConditionKeyList(updates.conditions);
  if (parsedConditions.length > 0) {
    doc.conditions = parsedConditions;
    changedFields.push('conditions');
  }

  if (updates.beneficiaryStatus) {
    doc.beneficiaryStatus = updates.beneficiaryStatus;
    changedFields.push('beneficiaryStatus');
  }

  if (updates.adminPrivateNotes !== undefined) {
    doc.internalNotes = String(updates.adminPrivateNotes || '').trim();
    changedFields.push('adminPrivateNotes');
  }

  await doc.save();

  if (changedFields.includes('primaryCaseType')) {
    await BeneficiaryCase.updateOne(
      { beneficiaryId: doc._id, caseType: doc.primaryCaseType },
      {
        $setOnInsert: {
          familyId: doc.familyId,
          description: 'تحديث تصنيف الحالة الرئيسي من الإدارة',
          eligibilityStatus: doc.eligibilityStatus,
          reviewerId: adminUser.id,
          submittedBy: adminUser.id,
          assessmentDate: new Date(),
        },
      },
      { upsert: true }
    );
  }

  if (family) {
    const nextHead = updates.headName || updates.familyHeadName;
    if (nextHead && String(nextHead).trim()) {
      family.headName = String(nextHead).trim();
      family.headNameNormalized = normalizeArabicText(family.headName);
    }
    if (updates.membersCount !== undefined && Number(updates.membersCount) >= 1) {
      family.membersCount = Number(updates.membersCount);
    }
    if (changedFields.includes('address')) family.detailedAddress = doc.address;
    if (changedFields.includes('governorate')) family.governorate = doc.governorate;
    if (changedFields.includes('cityDistrict')) family.cityDistrict = doc.cityDistrict;
    if (changedFields.includes('economicStatus')) {
      family.economicStatus = doc.economicStatus;
      family.economicSituation = doc.economicSituation;
    }
    if (changedFields.includes('socialStatus')) family.socialStatus = doc.socialStatus;
    await family.save();
  }

  const activeOtpCount = phoneChanged
    ? await VerificationRecord.countDocuments({
        beneficiaryId: doc._id,
        method: 'OTP',
        status: 'pending',
        expiresAt: { $gt: new Date() },
      })
    : 0;

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: phoneChanged ? 'BENEFICIARY_PHONE_UPDATED' : 'BENEFICIARY_UPDATED',
    entityType: 'Beneficiary',
    entityId: doc._id,
    changedFields,
    previousValues,
    newValues: {
      fullName: doc.fullName,
      phone: doc.phone,
      alternativePhone: doc.alternativePhone || '',
      governorate: doc.governorate,
      cityDistrict: doc.cityDistrict,
      address: doc.address,
      economicStatus: doc.economicStatus,
      socialStatus: doc.socialStatus,
      primaryCaseType: doc.primaryCaseType,
      beneficiaryStatus: doc.beneficiaryStatus,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return {
    beneficiary: formatBeneficiaryAdminView(doc, family),
    activeOtpSessionsPreserved: activeOtpCount,
  };
}

async function reviewBeneficiaryEligibility(beneficiaryId, { eligibilityStatus, decisionReason }, adminUser, meta = {}) {
  const doc = await Beneficiary.findById(beneficiaryId);
  if (!doc) throw new AppError('المستفيد غير موجود', 404, 'BENEFICIARY_NOT_FOUND');

  const prev = doc.eligibilityStatus;
  doc.eligibilityStatus = eligibilityStatus;
  doc.decisionReason = (decisionReason || '').trim();
  doc.reviewDate = new Date();
  doc.reviewedBy = adminUser.id;
  await doc.save();

  await BeneficiaryCase.updateMany(
    { beneficiaryId: doc._id },
    {
      $set: {
        eligibilityStatus,
        decisionReason: doc.decisionReason,
        reviewerId: adminUser.id,
      },
    }
  );

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'BENEFICIARY_ELIGIBILITY_REVIEWED',
    entityType: 'Beneficiary',
    entityId: doc._id,
    changedFields: ['eligibilityStatus', 'decisionReason'],
    previousValues: { eligibilityStatus: prev },
    newValues: { eligibilityStatus, decisionReason: doc.decisionReason },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatBeneficiaryAdminView(doc);
}

async function addFamilyMember(familyId, payload, adminUser, meta = {}) {
  const family = await Family.findById(familyId);
  if (!family) throw new AppError('الأسرة غير موجودة', 404, 'FAMILY_NOT_FOUND');

  const member = await FamilyMember.create({
    familyId: family._id,
    fullName: payload.fullName.trim(),
    fullNameNormalized: normalizeArabicText(payload.fullName),
    relationship: payload.relationship.trim(),
    ageOrBirthDate: String(payload.ageOrBirthDate || '').trim(),
    gender: payload.gender || 'unspecified',
    assistanceInfo: (payload.assistanceInfo || '').trim(),
    notes: (payload.notes || '').trim(),
    memberStatus: 'active',
    createdBy: adminUser.id,
  });

  family.membersCount = (await FamilyMember.countDocuments({ familyId: family._id, memberStatus: 'active' })) + 1;
  await family.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'FAMILY_MEMBER_ADDED',
    entityType: 'Family',
    entityId: family._id,
    newValues: { fullName: member.fullName, relationship: member.relationship },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return member;
}

async function removeFamilyMemberHistorical(memberId, reason, adminUser, meta = {}) {
  const member = await FamilyMember.findById(memberId);
  if (!member) throw new AppError('فرد الأسرة غير موجود', 404, 'MEMBER_NOT_FOUND');
  if (member.memberStatus === 'historical_removed') {
    throw new AppError('تم أرشفة سجل هذا الفرد مسبقاً', 400, 'ALREADY_ARCHIVED');
  }

  member.memberStatus = 'historical_removed';
  member.removedAt = new Date();
  member.removedBy = adminUser.id;
  member.removalReason = (reason || 'تحديث تكوين الأسرة').trim();
  await member.save();

  const family = await Family.findById(member.familyId);
  if (family) {
    const activeMembers = await FamilyMember.countDocuments({
      familyId: family._id,
      memberStatus: 'active',
    });
    family.membersCount = Math.max(1, activeMembers + 1);
    await family.save();
  }

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'FAMILY_MEMBER_ARCHIVED',
    entityType: 'FamilyMember',
    entityId: member._id,
    previousValues: { memberStatus: 'active' },
    newValues: { memberStatus: 'historical_removed', removalReason: member.removalReason },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return member;
}

module.exports = {
  normalizeConditionKeyList,
  validateAndNormalizeClassification,
  buildClassificationDisplayFields,
  formatConditionsCompact,
  formatBeneficiaryAdminView,
  generateNextFamilyCode,
  generateNextBeneficiaryCode,
  createFamilyAndBeneficiary,
  searchBeneficiaries,
  listBeneficiariesAdmin,
  getBeneficiaryDetailsAdmin,
  updateBeneficiaryAdmin,
  reviewBeneficiaryEligibility,
  addFamilyMember,
  removeFamilyMemberHistorical,
};
