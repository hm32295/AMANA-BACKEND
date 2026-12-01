const {
  Beneficiary,
  BeneficiaryCase,
  BeneficiaryRequest,
  Family,
  FamilyMember,
  SystemSetting,
} = require('../models');
const {
  CONDITION_KEYS,
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_KEYS,
  getEconomicStatusLabelAr,
  getSocialStatusLabelAr,
  getPrimaryCaseTypeLabelAr,
  normalizeEconomicStatus,
  normalizeSocialStatus,
  normalizePrimaryCaseType,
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
const { normalizeArabicText } = require('../utils/arabicSearch');
const { parsePagination, buildPaginationMeta } = require('../utils/pagination');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const {
  normalizeConditionKeyList,
  validateAndNormalizeClassification,
  buildClassificationDisplayFields,
  formatConditionsCompact,
  generateNextFamilyCode,
  generateNextBeneficiaryCode,
} = require('./beneficiaryService');

function parseConditionsInput(raw) {
  return normalizeConditionKeyList(raw);
}

function parseMembersInput(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_e) {
      return [];
    }
  }
  return [];
}

async function detectPossibleDuplicates({ nationalIdHash, phone, fullNameNormalized, excludeBeneficiaryId }) {
  const orConds = [];
  if (nationalIdHash) orConds.push({ nationalIdHash });
  if (phone) orConds.push({ phone }, { alternativePhone: phone });
  if (fullNameNormalized) orConds.push({ fullNameNormalized });

  if (orConds.length === 0) return [];

  const query = { $or: orConds };
  if (excludeBeneficiaryId) {
    query._id = { $ne: excludeBeneficiaryId };
  }

  const matches = await Beneficiary.find(query)
    .select('_id beneficiaryCode fullName nationalIdHash phone fullNameNormalized')
    .limit(10)
    .lean();

  return matches.map((m) => {
    const reasons = [];
    if (nationalIdHash && m.nationalIdHash === nationalIdHash) reasons.push('تطابق الرقم القومي');
    if (phone && m.phone === phone) reasons.push('تطابق رقم الهاتف');
    if (fullNameNormalized && m.fullNameNormalized === fullNameNormalized) reasons.push('تطابق الاسم');
    const matchReason = reasons.join(' و ') || 'تشابه محتمل';
    return {
      beneficiaryId: m._id,
      beneficiaryCode: m.beneficiaryCode,
      fullName: m.fullName,
      matchReason,
      matchReasons: reasons,
    };
  });
}

function formatDuplicatesSafe(rawDuplicates = []) {
  return (Array.isArray(rawDuplicates) ? rawDuplicates : []).map((d) => ({
    beneficiaryId: d.beneficiaryId ? String(d.beneficiaryId) : '',
    beneficiaryCode: d.beneficiaryCode || '',
    fullName: d.fullName || '',
    matchReason: d.matchReason || 'تشابه محتمل',
    matchReasons: Array.isArray(d.matchReasons) && d.matchReasons.length > 0 ? d.matchReasons : [d.matchReason || 'تشابه محتمل'],
  }));
}

function formatRequestSummary(doc, isAdmin = false) {
  const cls = buildClassificationDisplayFields({
    economicStatus: doc.economicStatus || normalizeEconomicStatus(doc.economicCondition, doc.conditions),
    socialStatus: doc.socialStatus || normalizeSocialStatus(doc.socialCondition, doc.conditions),
    primaryCaseType: doc.primaryCaseType || normalizePrimaryCaseType('', doc.conditions),
    conditions: doc.conditions,
    legacyConditions: doc.legacyConditions,
  });

  const safeDuplicates = isAdmin ? formatDuplicatesSafe(doc.possibleDuplicates) : [];
  const requestedMsg = doc.requestedInfoNotes || '';

  return {
    id: String(doc._id),
    requestNumber: doc.requestNumber,
    requestType: doc.requestType,
    targetBeneficiaryId: doc.targetBeneficiaryId ? String(doc.targetBeneficiaryId) : null,
    submittedBy: doc.submittedBy?._id
      ? {
          id: String(doc.submittedBy._id),
          name: doc.submittedBy.name,
          code: doc.submittedBy.code,
        }
      : String(doc.submittedBy),
    fullName: doc.fullName,
    phone: isAdmin ? doc.phone : maskPhone(doc.phone),
    maskedPhone: maskPhone(doc.phone),
    alternativePhone: isAdmin ? doc.alternativePhone || '' : '',
    maskedNationalId: doc.nationalIdLast4 ? maskNationalIdLast4(doc.nationalIdLast4) : '',
    governorate: doc.governorate,
    cityDistrict: doc.cityDistrict,
    village: doc.village || '',
    detailedAddress: doc.detailedAddress,
    familyHeadName: doc.familyHeadName || doc.fullName,
    familySize: doc.familySize || 1,
    familyMembers: doc.familyMembers || [],
    socialCondition: doc.socialCondition || cls.socialStatusLabelAr,
    economicCondition: doc.economicCondition || cls.economicStatusLabelAr,
    ...cls,
    conditions: formatConditionsCompact(doc.conditions),
    caseDescription: doc.caseDescription || '',
    notes: doc.notes || '',
    supportingDocuments: doc.supportingDocuments || [],
    status: doc.status,
    possibleDuplicates: safeDuplicates,
    potentialDuplicates: safeDuplicates,
    hasPossibleDuplicate: Array.isArray(doc.possibleDuplicates) && doc.possibleDuplicates.length > 0,
    reviewedAt: doc.reviewedAt || null,
    reviewNotes: doc.reviewNotes || '',
    rejectionReason: doc.rejectionReason || '',
    requestedInfoNotes: requestedMsg,
    requestedInformationMessage: requestedMsg,
    approvedBeneficiaryId: doc.approvedBeneficiaryId ? String(doc.approvedBeneficiaryId) : null,
    resubmissionHistory: doc.resubmissionHistory || [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function submitBeneficiaryRequest(payload, files, distributorUser, meta = {}) {
  const policyDoc = await SystemSetting.findOne({ key: 'distributor_submission_policy' }).lean();
  const policy = policyDoc?.value || {
    allowDistributorSupportingDocs: true,
    requireNationalIdInDistributorSubmission: false,
  };

  if (files && files.length > 0 && !policy.allowDistributorSupportingDocs) {
    throw new AppError('رفع المستندات من المندوبين غير مفعل حالياً في إعدادات الإدارة', 403, 'UPLOADS_DISABLED');
  }

  const cls = validateAndNormalizeClassification(payload);
  const requestType = payload.requestType;
  let targetBeneficiary = null;

  if (requestType === 'ADD_CASE_FOR_EXISTING') {
    const existingId = payload.targetBeneficiaryId || payload.existingBeneficiaryId;
    if (existingId) {
      targetBeneficiary = await Beneficiary.findById(existingId).lean();
    } else if (payload.existingLookup) {
      const lookup = String(payload.existingLookup).trim();
      const cleanPhone = normalizeEgyptianPhone(lookup);
      targetBeneficiary = await Beneficiary.findOne({
        $or: [{ beneficiaryCode: lookup.toUpperCase() }, ...(cleanPhone ? [{ phone: cleanPhone }] : [])],
      }).lean();
    }
    if (!targetBeneficiary) {
      throw new AppError('المستفيد المسجل غير موجود لتقديم حالة جديدة له', 404, 'BENEFICIARY_NOT_FOUND');
    }
  }

  const fullName = (payload.fullName || targetBeneficiary?.fullName || '').trim();
  const rawPhone = payload.phone || targetBeneficiary?.phone;
  const cleanPhone = normalizeEgyptianPhone(rawPhone);
  if (!fullName || fullName.length < 2) {
    throw new AppError('الاسم الكامل للمستفيد مطلوب', 400, 'VALIDATION_ERROR');
  }
  if (!isValidEgyptianPhone(cleanPhone)) {
    throw new AppError('رقم الهاتف المصري غير صالح (11 رقماً يبدأ بـ 01)', 400, 'INVALID_PHONE');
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
    nidEncrypted = encryptSensitiveField(cleanNid);
    nidLast4 = cleanNid.slice(-4);
  } else if (policy.requireNationalIdInDistributorSubmission && requestType === 'ADD_NEW_BENEFICIARY') {
    throw new AppError('الرقم القومي مطلوب وفق إعدادات الإدارة الحالية', 400, 'NATIONAL_ID_REQUIRED');
  }

  const governorate = (payload.governorate || targetBeneficiary?.governorate || '').trim();
  const cityDistrict = (payload.cityDistrict || targetBeneficiary?.cityDistrict || '').trim();
  const detailedAddress = (payload.detailedAddress || targetBeneficiary?.address || '').trim();
  if (!governorate || !cityDistrict || !detailedAddress) {
    throw new AppError('المحافظة والمركز والعنوان التفصيلي مطلوبة', 400, 'VALIDATION_ERROR');
  }

  const fullNameNormalized = normalizeArabicText(fullName);
  const possibleDuplicates =
    requestType === 'ADD_NEW_BENEFICIARY'
      ? await detectPossibleDuplicates({
          nationalIdHash: nidHash,
          phone: cleanPhone,
          fullNameNormalized,
        })
      : [];

  const supportingDocuments = (files || []).map((f) => ({
    filename: f.filename,
    originalName: f.originalname,
    mimeType: f.mimetype,
    size: f.size,
  }));

  const members = parseMembersInput(payload.familyMembers);

  const reqDoc = await BeneficiaryRequest.create({
    requestNumber: generateReference('REQ'),
    requestType,
    targetBeneficiaryId: targetBeneficiary ? targetBeneficiary._id : null,
    targetFamilyId: targetBeneficiary ? targetBeneficiary.familyId : null,
    submittedBy: distributorUser.id,
    fullName,
    fullNameNormalized,
    phone: cleanPhone,
    alternativePhone: cleanAltPhone || undefined,
    nationalIdHash: nidHash,
    nationalIdEncrypted: nidEncrypted,
    nationalIdLast4: nidLast4,
    governorate,
    cityDistrict,
    village: (payload.village || targetBeneficiary?.village || '').trim(),
    detailedAddress,
    familyHeadName: (payload.familyHeadName || fullName).trim(),
    familySize: Math.max(1, Number(payload.familySize || 1)),
    familyMembers: members,
    economicStatus: cls.economicStatus,
    socialStatus: cls.socialStatus,
    primaryCaseType: cls.primaryCaseType,
    socialCondition: (payload.socialCondition || getSocialStatusLabelAr(cls.socialStatus)).trim(),
    economicCondition: (payload.economicCondition || getEconomicStatusLabelAr(cls.economicStatus)).trim(),
    conditions: cls.conditions,
    legacyConditions: cls.conditions,
    caseDescription: (payload.caseDescription || '').trim(),
    notes: (payload.notes || '').trim(),
    supportingDocuments,
    status: 'PENDING_REVIEW',
    possibleDuplicates,
  });

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'BENEFICIARY_REQUEST_SUBMITTED',
    entityType: 'BeneficiaryRequest',
    entityId: reqDoc._id,
    newValues: {
      requestNumber: reqDoc.requestNumber,
      requestType,
      fullName,
      economicStatus: cls.economicStatus,
      socialStatus: cls.socialStatus,
      primaryCaseType: cls.primaryCaseType,
      status: 'PENDING_REVIEW',
      possibleDuplicatesCount: possibleDuplicates.length,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatRequestSummary(reqDoc, false);
}

async function listMyRequests(distributorUser, queryParams = {}) {
  const { page, limit, skip } = parsePagination(queryParams, { defaultLimit: 20, maxLimit: 50 });
  const filter = { submittedBy: distributorUser.id };
  if (queryParams.status) {
    filter.status = String(queryParams.status).toUpperCase();
  }

  const [total, rows] = await Promise.all([
    BeneficiaryRequest.countDocuments(filter),
    BeneficiaryRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
  ]);

  return {
    items: rows.map((r) => formatRequestSummary(r, false)),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

async function getMyRequestById(requestId, distributorUser) {
  const doc = await BeneficiaryRequest.findById(requestId).lean();
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (String(doc.submittedBy) !== String(distributorUser.id)) {
    throw new AppError('ليس لديك صلاحية الاطلاع على طلبات مندوبين آخرين', 403, 'FORBIDDEN');
  }
  return formatRequestSummary(doc, false);
}

async function resubmitRequest(requestId, payload, files, distributorUser, meta = {}) {
  const doc = await BeneficiaryRequest.findById(requestId);
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (String(doc.submittedBy) !== String(distributorUser.id)) {
    throw new AppError('ليس لديك صلاحية تعديل طلب لا يخصك', 403, 'FORBIDDEN');
  }
  if (doc.status !== 'NEEDS_MORE_INFORMATION') {
    throw new AppError('لا يمكن إعادة التقديم إلا للطلبات التي طُلب لها استكمال بيانات', 400, 'INVALID_STATUS_TRANSITION');
  }

  const updatedFields = [];
  if (payload.fullName) {
    doc.fullName = payload.fullName.trim();
    doc.fullNameNormalized = normalizeArabicText(doc.fullName);
    updatedFields.push('fullName');
  }
  if (payload.phone) {
    const cleanPhone = normalizeEgyptianPhone(payload.phone);
    if (!isValidEgyptianPhone(cleanPhone)) throw new AppError('رقم الهاتف غير صالح', 400, 'INVALID_PHONE');
    doc.phone = cleanPhone;
    updatedFields.push('phone');
  }
  for (const k of ['governorate', 'cityDistrict', 'village', 'detailedAddress', 'caseDescription', 'notes', 'familyHeadName']) {
    if (payload[k] !== undefined && String(payload[k]).trim() !== '') {
      doc[k] = String(payload[k]).trim();
      updatedFields.push(k);
    }
  }
  if (payload.economicStatus && ECONOMIC_STATUS_KEYS.includes(String(payload.economicStatus).toUpperCase())) {
    doc.economicStatus = String(payload.economicStatus).toUpperCase();
    doc.economicCondition = getEconomicStatusLabelAr(doc.economicStatus);
    updatedFields.push('economicStatus');
  }
  if (payload.socialStatus && SOCIAL_STATUS_KEYS.includes(String(payload.socialStatus).toUpperCase())) {
    doc.socialStatus = String(payload.socialStatus).toUpperCase();
    doc.socialCondition = getSocialStatusLabelAr(doc.socialStatus);
    updatedFields.push('socialStatus');
  }
  if (payload.primaryCaseType && PRIMARY_CASE_TYPE_KEYS.includes(String(payload.primaryCaseType).toUpperCase())) {
    doc.primaryCaseType = String(payload.primaryCaseType).toUpperCase();
    updatedFields.push('primaryCaseType');
  }
  if (payload.familySize !== undefined) {
    doc.familySize = Math.max(1, Number(payload.familySize));
    updatedFields.push('familySize');
  }
  if (payload.conditions !== undefined) {
    const parsedConds = parseConditionsInput(payload.conditions);
    if (parsedConds.length > 0) {
      doc.conditions = parsedConds;
      updatedFields.push('conditions');
    }
  }
  if (files && files.length > 0) {
    const added = files.map((f) => ({
      filename: f.filename,
      originalName: f.originalname,
      mimeType: f.mimetype,
      size: f.size,
    }));
    doc.supportingDocuments.push(...added);
    updatedFields.push('supportingDocuments');
  }

  doc.resubmissionHistory.push({
    resubmittedAt: new Date(),
    distributorNote: (payload.distributorNote || 'تم استكمال البيانات المطلوبة').trim(),
    updatedFields,
  });
  doc.status = 'PENDING_REVIEW';
  await doc.save();

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'BENEFICIARY_REQUEST_RESUBMITTED',
    entityType: 'BeneficiaryRequest',
    entityId: doc._id,
    changedFields: updatedFields,
    newValues: { status: 'PENDING_REVIEW', updatedFields },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatRequestSummary(doc, false);
}

async function listAdminRequests(queryParams = {}) {
  const { page, limit, skip } = parsePagination(queryParams, { defaultLimit: 20, maxLimit: 100 });
  const filter = {};
  if (queryParams.status) {
    filter.status = String(queryParams.status).toUpperCase();
  }
  if (queryParams.distributorId) {
    filter.submittedBy = queryParams.distributorId;
  }

  const [total, rows] = await Promise.all([
    BeneficiaryRequest.countDocuments(filter),
    BeneficiaryRequest.find(filter)
      .populate('submittedBy', 'name code phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
  ]);

  return {
    items: rows.map((r) => formatRequestSummary(r, true)),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

async function getAdminRequestById(requestId) {
  const doc = await BeneficiaryRequest.findById(requestId)
    .populate('submittedBy', 'name code phone email')
    .populate('reviewedBy', 'name code')
    .lean();
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  return formatRequestSummary(doc, true);
}

function applyAdminRequestEditsToDoc(doc, edits = {}) {
  const changedFields = [];

  if (edits.fullName !== undefined && String(edits.fullName).trim().length >= 2) {
    const val = String(edits.fullName).trim();
    if (val !== doc.fullName) {
      doc.fullName = val;
      doc.fullNameNormalized = normalizeArabicText(val);
      changedFields.push('fullName');
    }
  }

  if (edits.phone !== undefined && String(edits.phone).trim() !== '') {
    const cleanPhone = normalizeEgyptianPhone(edits.phone);
    if (!isValidEgyptianPhone(cleanPhone)) {
      throw new AppError('رقم الهاتف المصري غير صالح', 400, 'INVALID_PHONE');
    }
    if (cleanPhone !== doc.phone) {
      doc.phone = cleanPhone;
      changedFields.push('phone');
    }
  }

  if (edits.alternativePhone !== undefined) {
    const rawAlt = String(edits.alternativePhone || '').trim();
    if (rawAlt) {
      const cleanAlt = normalizeEgyptianPhone(rawAlt);
      if (!isValidEgyptianPhone(cleanAlt)) {
        throw new AppError('رقم الهاتف البديل غير صالح', 400, 'INVALID_PHONE');
      }
      doc.alternativePhone = cleanAlt;
    } else {
      doc.alternativePhone = undefined;
    }
    changedFields.push('alternativePhone');
  }

  if (edits.nationalId !== undefined && String(edits.nationalId).trim() !== '') {
    const cleanNid = normalizeNationalId(edits.nationalId);
    if (!isValidEgyptianNationalId(cleanNid)) {
      throw new AppError('الرقم القومي يجب أن يتكون من 14 رقماً صحيحاً', 400, 'INVALID_NATIONAL_ID');
    }
    doc.nationalIdHash = hashNationalId(cleanNid);
    doc.nationalIdEncrypted = encryptSensitiveField(cleanNid);
    doc.nationalIdLast4 = cleanNid.slice(-4);
    changedFields.push('nationalId');
  }

  for (const field of ['governorate', 'cityDistrict', 'detailedAddress']) {
    if (edits[field] !== undefined && String(edits[field]).trim() !== '') {
      const val = String(edits[field]).trim();
      if (val !== doc[field]) {
        doc[field] = val;
        changedFields.push(field);
      }
    }
  }

  for (const field of ['village', 'familyHeadName', 'caseDescription', 'notes', 'reviewNotes']) {
    if (edits[field] !== undefined) {
      const val = String(edits[field] || '').trim();
      if (val !== (doc[field] || '')) {
        doc[field] = val;
        changedFields.push(field);
      }
    }
  }

  if (edits.familySize !== undefined && edits.familySize !== '') {
    const size = Math.max(1, Number(edits.familySize || 1));
    if (size !== doc.familySize) {
      doc.familySize = size;
      changedFields.push('familySize');
    }
  }

  if (edits.economicStatus !== undefined && String(edits.economicStatus).trim() !== '') {
    const upper = String(edits.economicStatus).trim().toUpperCase();
    if (!ECONOMIC_STATUS_KEYS.includes(upper)) {
      throw new AppError('قيمة الوضع الاقتصادي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.economicStatus = upper;
    doc.economicCondition = getEconomicStatusLabelAr(upper);
    changedFields.push('economicStatus');
  } else if (edits.economicCondition !== undefined && String(edits.economicCondition).trim() !== '') {
    doc.economicCondition = String(edits.economicCondition).trim();
    const mapped = normalizeEconomicStatus(doc.economicCondition);
    if (mapped) doc.economicStatus = mapped;
    changedFields.push('economicCondition');
  }

  if (edits.socialStatus !== undefined && String(edits.socialStatus).trim() !== '') {
    const upper = String(edits.socialStatus).trim().toUpperCase();
    const mapped = SOCIAL_STATUS_KEYS.includes(upper) ? upper : normalizeSocialStatus(edits.socialStatus);
    if (!mapped || !SOCIAL_STATUS_KEYS.includes(mapped)) {
      throw new AppError('قيمة الحالة الاجتماعية غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.socialStatus = mapped;
    doc.socialCondition = getSocialStatusLabelAr(mapped);
    changedFields.push('socialStatus');
  } else if (edits.socialCondition !== undefined && String(edits.socialCondition).trim() !== '') {
    doc.socialCondition = String(edits.socialCondition).trim();
    const mapped = normalizeSocialStatus(doc.socialCondition);
    if (mapped) doc.socialStatus = mapped;
    changedFields.push('socialCondition');
  }

  if (edits.primaryCaseType !== undefined && String(edits.primaryCaseType).trim() !== '') {
    const upper = String(edits.primaryCaseType).trim().toUpperCase();
    if (!PRIMARY_CASE_TYPE_KEYS.includes(upper)) {
      throw new AppError('قيمة تصنيف الحالة الرئيسي غير صالحة', 400, 'INVALID_CLASSIFICATION');
    }
    doc.primaryCaseType = upper;
    changedFields.push('primaryCaseType');
  }

  // Safely handle legacy conditions array even if frontend sent objects { key, labelAr }
  if (edits.conditions !== undefined) {
    const parsed = parseConditionsInput(edits.conditions);
    if (parsed.length > 0) {
      doc.conditions = parsed;
      changedFields.push('conditions');
    }
  }

  return changedFields;
}

async function updateAdminRequest(requestId, updates = {}, adminUser, meta = {}) {
  const doc = await BeneficiaryRequest.findById(requestId).select('+nationalIdEncrypted');
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (['APPROVED', 'REJECTED'].includes(doc.status)) {
    throw new AppError('لا يمكن تعديل طلب تمت الموافقة عليه أو رفضه مسبقاً', 409, 'INVALID_STATUS_TRANSITION');
  }

  const prevSnapshot = {
    fullName: doc.fullName,
    phone: doc.phone,
    governorate: doc.governorate,
    cityDistrict: doc.cityDistrict,
    detailedAddress: doc.detailedAddress,
    economicStatus: doc.economicStatus,
    socialStatus: doc.socialStatus,
    primaryCaseType: doc.primaryCaseType,
  };

  const changedFields = applyAdminRequestEditsToDoc(doc, updates);
  doc.reviewedBy = adminUser.id;
  if (doc.status === 'PENDING_REVIEW') {
    doc.status = 'UNDER_REVIEW';
    changedFields.push('status');
  }
  await doc.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'BENEFICIARY_REQUEST_UPDATED',
    entityType: 'BeneficiaryRequest',
    entityId: doc._id,
    changedFields,
    previousValues: prevSnapshot,
    newValues: {
      fullName: doc.fullName,
      phone: doc.phone,
      economicStatus: doc.economicStatus,
      socialStatus: doc.socialStatus,
      primaryCaseType: doc.primaryCaseType,
      status: doc.status,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  const populated = await BeneficiaryRequest.findById(doc._id)
    .populate('submittedBy', 'name code phone email')
    .populate('reviewedBy', 'name code')
    .lean();
  return formatRequestSummary(populated || doc, true);
}

async function markRequestUnderReview(requestId, adminUser, meta = {}) {
  const doc = await BeneficiaryRequest.findById(requestId);
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (doc.status === 'APPROVED' || doc.status === 'REJECTED') {
    throw new AppError('تم البت في هذا الطلب مسبقاً', 409, 'INVALID_STATUS_TRANSITION');
  }
  const prev = doc.status;
  doc.status = 'UNDER_REVIEW';
  doc.reviewedBy = adminUser.id;
  await doc.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'BENEFICIARY_REQUEST_UNDER_REVIEW',
    entityType: 'BeneficiaryRequest',
    entityId: doc._id,
    previousValues: { status: prev },
    newValues: { status: 'UNDER_REVIEW' },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatRequestSummary(doc, true);
}

async function requestMoreInfoOnSubmission(requestId, payload = {}, adminUser, meta = {}) {
  const doc = await BeneficiaryRequest.findById(requestId);
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (doc.status === 'APPROVED' || doc.status === 'REJECTED') {
    throw new AppError('لا يمكن طلب استكمال بيانات لطلب منتهي', 409, 'INVALID_STATUS_TRANSITION');
  }
  const message = payload.requestedInfoNotes || payload.requestedInformationMessage || payload.reviewNotes;
  if (!message || !String(message).trim()) {
    throw new AppError('يرجى كتابة ملاحظات البيانات الإضافية المطلوبة', 400, 'VALIDATION_ERROR');
  }

  const prev = doc.status;
  doc.status = 'NEEDS_MORE_INFORMATION';
  doc.requestedInfoNotes = String(message).trim();
  doc.reviewedBy = adminUser.id;
  doc.reviewedAt = new Date();
  await doc.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'BENEFICIARY_REQUEST_MORE_INFO',
    entityType: 'BeneficiaryRequest',
    entityId: doc._id,
    previousValues: { status: prev },
    newValues: { status: 'NEEDS_MORE_INFORMATION', requestedInfoNotes: doc.requestedInfoNotes },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatRequestSummary(doc, true);
}

async function rejectBeneficiaryRequest(requestId, { rejectionReason, reviewNotes }, adminUser, meta = {}) {
  const doc = await BeneficiaryRequest.findById(requestId);
  if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
  if (doc.status === 'APPROVED') {
    throw new AppError('لا يمكن رفض طلب تمت الموافقة عليه بالفعل', 409, 'ALREADY_APPROVED');
  }
  if (!rejectionReason || !String(rejectionReason).trim()) {
    throw new AppError('يرجى إدخال سبب الرفض', 400, 'VALIDATION_ERROR');
  }

  const prev = doc.status;
  doc.status = 'REJECTED';
  doc.rejectionReason = String(rejectionReason).trim();
  doc.reviewNotes = (reviewNotes || '').trim();
  doc.reviewedBy = adminUser.id;
  doc.reviewedAt = new Date();
  await doc.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'BENEFICIARY_REQUEST_REJECTED',
    entityType: 'BeneficiaryRequest',
    entityId: doc._id,
    previousValues: { status: prev },
    newValues: { status: 'REJECTED', rejectionReason: doc.rejectionReason },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return formatRequestSummary(doc, true);
}

async function approveBeneficiaryRequest(requestId, adminEdits = {}, adminUser, meta = {}) {
  return withMongoTransaction(async (session) => {
    const doc = await BeneficiaryRequest.findById(requestId)
      .select('+nationalIdEncrypted')
      .session(session);
    if (!doc) throw new AppError('الطلب غير موجود', 404, 'REQUEST_NOT_FOUND');
    if (doc.status === 'APPROVED') {
      throw new AppError('تمت الموافقة على هذا الطلب مسبقاً', 409, 'ALREADY_APPROVED');
    }
    if (doc.status === 'REJECTED') {
      throw new AppError('لا يمكن اعتماد طلب مرفوض تاريخياً', 400, 'ALREADY_REJECTED');
    }

    // Apply optional admin edits cleanly (handles canonical enums & normalizes any objects safely)
    applyAdminRequestEditsToDoc(doc, adminEdits);

    // Ensure canonical classification fields are resolved cleanly
    const resolvedCls = validateAndNormalizeClassification({
      economicStatus: doc.economicStatus,
      socialStatus: doc.socialStatus,
      primaryCaseType: doc.primaryCaseType,
      economicCondition: doc.economicCondition,
      socialCondition: doc.socialCondition,
      conditions: doc.conditions,
    });
    doc.economicStatus = resolvedCls.economicStatus;
    doc.socialStatus = resolvedCls.socialStatus;
    doc.primaryCaseType = resolvedCls.primaryCaseType;

    let beneficiary = null;

    if (doc.requestType === 'ADD_CASE_FOR_EXISTING' && doc.targetBeneficiaryId) {
      beneficiary = await Beneficiary.findById(doc.targetBeneficiaryId).session(session);
      if (!beneficiary) throw new AppError('المستفيد المرتبط بالطلب غير موجود', 404, 'BENEFICIARY_NOT_FOUND');

      const mergedConditions = [...new Set([...(beneficiary.conditions || []), ...(doc.conditions || [])])];
      beneficiary.economicStatus = doc.economicStatus;
      beneficiary.socialStatus = doc.socialStatus;
      beneficiary.primaryCaseType = doc.primaryCaseType;
      beneficiary.economicSituation = getEconomicStatusLabelAr(doc.economicStatus);
      beneficiary.conditions = mergedConditions;
      beneficiary.eligibilityStatus = 'APPROVED';
      beneficiary.reviewDate = new Date();
      beneficiary.reviewedBy = adminUser.id;
      await beneficiary.save({ session });

      const caseTypesToUpsert = doc.conditions && doc.conditions.length > 0 ? [...new Set([doc.primaryCaseType, ...doc.conditions])] : [doc.primaryCaseType];
      for (const c of caseTypesToUpsert) {
        if (![...PRIMARY_CASE_TYPE_KEYS, ...CONDITION_KEYS].includes(c)) continue;
        await BeneficiaryCase.updateOne(
          { beneficiaryId: beneficiary._id, caseType: c },
          {
            $set: {
              familyId: beneficiary.familyId,
              description: doc.caseDescription || '',
              eligibilityStatus: 'APPROVED',
              reviewerId: adminUser.id,
              reviewNotes: (adminEdits.reviewNotes || doc.reviewNotes || '').trim(),
              assessmentDate: new Date(),
              submittedBy: doc.submittedBy,
            },
          },
          { upsert: true, session }
        );
      }
    } else {
      if (doc.nationalIdHash) {
        const [dupBen, dupFam] = await Promise.all([
          Beneficiary.findOne({ nationalIdHash: doc.nationalIdHash }).session(session),
          Family.findOne({ nationalIdHash: doc.nationalIdHash }).session(session),
        ]);
        if (dupBen || dupFam) {
          throw new AppError(
            dupBen
              ? `يوجد مستفيد مسجل مسبقاً بنفس الرقم القومي (${dupBen.fullName} - ${dupBen.beneficiaryCode}). لا يمكن إنشاء سجل مكرر.`
              : `يوجد ملف أسرة مسجل مسبقاً بنفس الرقم القومي (${dupFam.familyCode}). لا يمكن إنشاء سجل مكرر.`,
            409,
            'DUPLICATE_NATIONAL_ID'
          );
        }
      }

      const familyCode = await generateNextFamilyCode(session);
      const beneficiaryCode = await generateNextBeneficiaryCode(session);
      const headName = (doc.familyHeadName || doc.fullName).trim();

      const [family] = await Family.create(
        [
          {
            familyCode,
            headName,
            headNameNormalized: normalizeArabicText(headName),
            nationalIdHash: doc.nationalIdHash || undefined,
            nationalIdEncrypted: doc.nationalIdEncrypted || undefined,
            nationalIdLast4: doc.nationalIdLast4 || undefined,
            primaryPhone: doc.phone,
            alternativePhone: doc.alternativePhone || undefined,
            governorate: doc.governorate,
            cityDistrict: doc.cityDistrict,
            village: doc.village || '',
            detailedAddress: doc.detailedAddress,
            membersCount: Math.max(1, doc.familySize || 1),
            economicStatus: doc.economicStatus,
            economicSituation: getEconomicStatusLabelAr(doc.economicStatus),
            socialStatus: doc.socialStatus,
            createdBy: adminUser.id,
          },
        ],
        { session }
      );

      if (doc.familyMembers && doc.familyMembers.length > 0) {
        await FamilyMember.create(
          doc.familyMembers.map((m) => ({
            familyId: family._id,
            fullName: m.fullName,
            fullNameNormalized: normalizeArabicText(m.fullName),
            relationship: m.relationship,
            ageOrBirthDate: m.ageOrBirthDate,
            notes: m.notes || '',
            createdBy: adminUser.id,
          })),
          { session, ordered: true }
        );
      }

      const [createdBeneficiary] = await Beneficiary.create(
        [
          {
            beneficiaryCode,
            familyId: family._id,
            fullName: doc.fullName,
            fullNameNormalized: doc.fullNameNormalized || normalizeArabicText(doc.fullName),
            isHeadOfFamily: headName === doc.fullName,
            nationalIdHash: doc.nationalIdHash || undefined,
            nationalIdEncrypted: doc.nationalIdEncrypted || undefined,
            nationalIdLast4: doc.nationalIdLast4 || undefined,
            phone: doc.phone,
            alternativePhone: doc.alternativePhone || undefined,
            governorate: doc.governorate,
            cityDistrict: doc.cityDistrict,
            village: doc.village || '',
            address: doc.detailedAddress,
            economicStatus: doc.economicStatus,
            socialStatus: doc.socialStatus,
            primaryCaseType: doc.primaryCaseType,
            economicSituation: getEconomicStatusLabelAr(doc.economicStatus),
            conditions: doc.conditions,
            legacyConditions: doc.conditions,
            eligibilityStatus: 'APPROVED',
            beneficiaryStatus: 'active',
            assessmentDate: new Date(),
            reviewDate: new Date(),
            reviewedBy: adminUser.id,
            decisionReason: (adminEdits.reviewNotes || doc.reviewNotes || 'اعتماد بعد مراجعة طلب المندوب').trim(),
            supportingDocuments: doc.supportingDocuments || [],
            createdBy: adminUser.id,
          },
        ],
        { session }
      );
      beneficiary = createdBeneficiary;

      const caseTypes = doc.conditions && doc.conditions.length > 0 ? [...new Set([doc.primaryCaseType, ...doc.conditions])] : [doc.primaryCaseType];
      await BeneficiaryCase.create(
        caseTypes.map((c) => ({
          beneficiaryId: beneficiary._id,
          familyId: family._id,
          caseType: c,
          description: doc.caseDescription || '',
          supportingDocuments: doc.supportingDocuments || [],
          assessmentDate: new Date(),
          reviewerId: adminUser.id,
          reviewNotes: (adminEdits.reviewNotes || doc.reviewNotes || '').trim(),
          eligibilityStatus: 'APPROVED',
          submittedBy: doc.submittedBy,
        })),
        { session, ordered: true }
      );
    }

    const prevStatus = doc.status;
    doc.status = 'APPROVED';
    doc.reviewedBy = adminUser.id;
    doc.reviewedAt = new Date();
    doc.reviewNotes = (adminEdits.reviewNotes || doc.reviewNotes || '').trim();
    doc.approvedBeneficiaryId = beneficiary._id;
    await doc.save({ session });

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'BENEFICIARY_REQUEST_APPROVED',
        entityType: 'BeneficiaryRequest',
        entityId: doc._id,
        previousValues: { status: prevStatus },
        newValues: {
          status: 'APPROVED',
          approvedBeneficiaryId: String(beneficiary._id),
          beneficiaryCode: beneficiary.beneficiaryCode,
          economicStatus: beneficiary.economicStatus,
          socialStatus: beneficiary.socialStatus,
          primaryCaseType: beneficiary.primaryCaseType,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    const benCls = buildClassificationDisplayFields(beneficiary);
    return {
      request: formatRequestSummary(doc, true),
      beneficiary: {
        id: String(beneficiary._id),
        beneficiaryCode: beneficiary.beneficiaryCode,
        fullName: beneficiary.fullName,
        eligibilityStatus: beneficiary.eligibilityStatus,
        ...benCls,
        conditions: formatConditionsCompact(beneficiary.conditions),
      },
    };
  });
}

module.exports = {
  submitBeneficiaryRequest,
  listMyRequests,
  getMyRequestById,
  resubmitRequest,
  listAdminRequests,
  getAdminRequestById,
  updateAdminRequest,
  markRequestUnderReview,
  requestMoreInfoOnSubmission,
  rejectBeneficiaryRequest,
  approveBeneficiaryRequest,
};
