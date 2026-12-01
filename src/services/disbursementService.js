const crypto = require('crypto');
const {
  Assignment,
  AssignmentItem,
  Allocation,
  Beneficiary,
  CustodyTransaction,
  DeliveryAttempt,
  Disbursement,
  DonationType,
  FinancialLedger,
  Receipt,
  SystemSetting,
  User,
  VerificationRecord,
} = require('../models');
const { getDonationTypeFallbackLabelAr } = require('../constants/amana');
const {
  generateNumericOtp,
  hashVerificationSecret,
  constantTimeHexEqual,
  generateReference,
} = require('../utils/crypto');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const { sendOtpSms } = require('./smsService');
const { getDistributorCustodySummary } = require('./custodyLedgerService');
const { formatConditionsCompact, buildClassificationDisplayFields } = require('./beneficiaryService');

async function getVerificationPolicy(assignment) {
  const settingDoc = await SystemSetting.findOne({ key: 'verification_policy' }).lean();
  const sys = settingDoc?.value || {
    defaultVerificationMethod: 'OTP',
    requireAdminApprovalForUnverified: false,
  };

  let method = sys.defaultVerificationMethod || 'OTP';
  let reason = 'السياسة الافتراضية للنظام';
  if (assignment?.verificationMethodOverride) {
    method = assignment.verificationMethodOverride;
    reason = 'تخصيص سياسة مهمة التوزيع';
  }

  const requireApprovalWhenUnverified =
    assignment?.requireApprovalWhenUnverified !== null &&
    assignment?.requireApprovalWhenUnverified !== undefined
      ? Boolean(assignment.requireApprovalWhenUnverified)
      : Boolean(sys.requireAdminApprovalForUnverified);

  return { method, requireApprovalWhenUnverified, reason };
}

async function getTypeLabelAr(key) {
  const dt = await DonationType.findOne({ key }).select('nameAr').lean();
  return dt?.nameAr || getDonationTypeFallbackLabelAr(key);
}

async function recalculateAssignmentStatus(assignmentId, session) {
  const statuses = await AssignmentItem.find({ assignmentId }).select('status').session(session).lean();
  if (statuses.length === 0) return;

  const allCompleted = statuses.every((s) => s.status === 'completed');
  const anyCompleted = statuses.some((s) => s.status === 'completed');
  const anyInProgress = statuses.some((s) => ['in_progress', 'requires_approval'].includes(s.status));
  const allFailed = statuses.every((s) => s.status === 'failed');
  const allCancelled = statuses.every((s) => s.status === 'cancelled');

  let nextStatus = 'assigned';
  if (allCompleted) nextStatus = 'completed';
  else if (allCancelled) nextStatus = 'cancelled';
  else if (allFailed) nextStatus = 'failed';
  else if (anyCompleted) nextStatus = 'partially_completed';
  else if (anyInProgress) nextStatus = 'in_progress';

  await Assignment.updateOne({ _id: assignmentId }, { $set: { status: nextStatus } }, { session });
}

/**
 * Returns ONLY the minimal operational context required for a distributor
 * to complete an assigned distribution for a selected beneficiary.
 */
async function getDistributorDistributionContext(beneficiaryId, distributorUser) {
  const beneficiary = await Beneficiary.findById(beneficiaryId)
    .select('_id fullName economicStatus socialStatus primaryCaseType economicSituation conditions eligibilityStatus beneficiaryStatus')
    .lean();
  if (!beneficiary) throw new AppError('المستفيد غير موجود', 404, 'BENEFICIARY_NOT_FOUND');
  if (beneficiary.eligibilityStatus !== 'APPROVED' || beneficiary.beneficiaryStatus !== 'active') {
    throw new AppError('المستفيد غير معتمد للاستلام', 403, 'BENEFICIARY_NOT_APPROVED');
  }

  const items = await AssignmentItem.find({
    distributorId: distributorUser.id,
    beneficiaryId: beneficiary._id,
    status: { $in: ['assigned', 'in_progress'] },
  })
    .populate('assignmentId', 'reference verificationMethodOverride requireApprovalWhenUnverified status')
    .lean();

  if (items.length === 0) {
    throw new AppError('هذا المستفيد غير مدرج ضمن مهامك النشطة', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  }

  const enrichedItems = [];
  for (const item of items) {
    const unitType = item.unitType || 'cash';
    const unitLabel = item.unitLabel || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
    const custody = await getDistributorCustodySummary(distributorUser.id, {
      assistanceType: item.assistanceType,
      unitType,
    });
    const policy = await getVerificationPolicy(item.assignmentId);
    const activeDsb = await Disbursement.findOne({
      assignmentItemId: item._id,
      status: { $in: ['PENDING', 'IN_PROGRESS', 'REQUIRES_APPROVAL'] },
    })
      .sort({ createdAt: -1 })
      .lean();

    let activeVerification = null;
    if (activeDsb) {
      const verRec = await VerificationRecord.findOne({ disbursementId: activeDsb._id })
        .sort({ createdAt: -1 })
        .select('method status expiresAt verifiedAt')
        .lean();
      activeVerification = {
        method: activeDsb.verificationMethod,
        verified: activeDsb.verificationMethod === 'NONE' || verRec?.status === 'verified',
        expiresAt: verRec?.expiresAt || null,
        requireApprovalWhenUnverified: policy.requireApprovalWhenUnverified,
      };
    }

    enrichedItems.push({
      assignmentItemId: String(item._id),
      assignmentId: String(item.assignmentId._id),
      assignmentReference: item.assignmentId.reference,
      allocationId: String(item.allocationId),
      assistanceType: item.assistanceType,
      assistanceTypeLabelAr: await getTypeLabelAr(item.assistanceType),
      unitType,
      unitLabel,
      approvedAmount: item.approvedAmount || 0,
      approvedQuantity: item.approvedQuantity || 0,
      status: item.status,
      custodyAvailable: unitType === 'in_kind' ? custody.closingQuantity : custody.closingBalance,
      verificationPolicy: policy,
      activeDisbursement: activeDsb
        ? {
            id: String(activeDsb._id),
            reference: activeDsb.reference,
            status: activeDsb.status,
            verificationMethod: activeDsb.verificationMethod,
            verification: activeVerification,
          }
        : null,
    });
  }

  const cls = buildClassificationDisplayFields(beneficiary);

  return {
    beneficiary: {
      id: String(beneficiary._id),
      fullName: beneficiary.fullName,
      economicStatus: cls.economicStatus,
      economicStatusLabelAr: cls.economicStatusLabelAr,
      socialStatus: cls.socialStatus,
      socialStatusLabelAr: cls.socialStatusLabelAr,
      primaryCaseType: cls.primaryCaseType,
      primaryCaseTypeLabelAr: cls.primaryCaseTypeLabelAr,
      classificationSummaryAr: cls.classificationSummaryAr,
      conditionLabels: cls.conditionLabels,
      conditions: formatConditionsCompact(beneficiary.conditions),
    },
    assignments: enrichedItems,
  };
}

async function startDisbursement(assignmentItemId, distributorUser, meta = {}) {
  if (!assignmentItemId) {
    throw new AppError('يرجى تحديد عنصر التكليف المطلوب لبدء التسليم', 400, 'VALIDATION_ERROR');
  }
  const item = await AssignmentItem.findById(assignmentItemId);
  if (!item) throw new AppError('عنصر التكليف غير موجود', 404, 'ASSIGNMENT_ITEM_NOT_FOUND');
  if (!item.distributorId || String(item.distributorId) !== String(distributorUser.id)) {
    throw new AppError('هذه المهمة مخصصة لمندوب آخر', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  }
  if (!['assigned', 'in_progress'].includes(item.status)) {
    throw new AppError('تم إغلاق أو إتمام هذا التكليف مسبقاً', 409, 'INVALID_STATUS_TRANSITION');
  }

  const [assignment, allocation, beneficiary, distributor] = await Promise.all([
    Assignment.findById(item.assignmentId),
    Allocation.findById(item.allocationId),
    Beneficiary.findById(item.beneficiaryId),
    User.findById(distributorUser.id),
  ]);

  if (!assignment) throw new AppError('مهمة التكليف غير موجودة', 404, 'ASSIGNMENT_NOT_FOUND');
  if (!distributor || distributor.status !== 'active') throw new AppError('حساب المندوب غير مفعل', 403, 'DISTRIBUTOR_INACTIVE');
  if (!beneficiary || beneficiary.eligibilityStatus !== 'APPROVED') {
    throw new AppError('أهلية المستفيد غير معتمدة للصرف', 400, 'BENEFICIARY_NOT_APPROVED');
  }
  if (!allocation || allocation.status === 'CANCELLED') {
    throw new AppError('التخصيص غير صالح أو ملغى', 400, 'INVALID_ALLOCATION');
  }

  const unitType = item.unitType || allocation.unitType || 'cash';
  const unitLabel = item.unitLabel || allocation.unitLabel || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
  const isInKind = unitType === 'in_kind';

  const remainingAlloc = isInKind
    ? Number(((allocation.allocatedQuantity || 0) - (allocation.distributedQuantity || 0)).toFixed(2))
    : Number(((allocation.allocatedAmount || 0) - (allocation.distributedAmount || 0)).toFixed(2));
  const itemNeed = isInKind ? item.approvedQuantity || 0 : item.approvedAmount || 0;

  if (remainingAlloc + 0.0001 < itemNeed) {
    throw new AppError('الرصيد المتبقي في التخصيص لا يكفي للصرف', 400, 'INSUFFICIENT_ALLOCATION');
  }

  const custody = await getDistributorCustodySummary(distributorUser.id, {
    assistanceType: item.assistanceType,
    unitType,
  });
  const custodyAvail = isInKind ? custody.closingQuantity : custody.closingBalance;
  if (custodyAvail + 0.0001 < itemNeed) {
    throw new AppError(
      `رصيد عهدتك المتاح في هذا التصنيف (${custodyAvail} ${unitLabel}) غير كافٍ لصرف (${itemNeed} ${unitLabel})`,
      400,
      'INSUFFICIENT_CUSTODY'
    );
  }

  const alreadyCompleted = await Disbursement.exists({
    assignmentItemId: item._id,
    status: 'COMPLETED',
  });
  if (alreadyCompleted) {
    throw new AppError('تم صرف هذه المساعدة مسبقاً ولا يمكن تكرار الصرف', 409, 'ALREADY_COMPLETED');
  }

  const policy = await getVerificationPolicy(assignment);

  const oldPending = await Disbursement.find({
    assignmentItemId: item._id,
    status: { $in: ['PENDING', 'IN_PROGRESS'] },
  }).select('_id');
  if (oldPending.length > 0) {
    const oldIds = oldPending.map((d) => d._id);
    await Promise.all([
      VerificationRecord.updateMany(
        { disbursementId: { $in: oldIds }, status: 'pending' },
        { $set: { status: 'superseded' } }
      ),
      DeliveryAttempt.updateMany(
        { disbursementId: { $in: oldIds }, status: 'IN_PROGRESS' },
        { $set: { status: 'SUPERSEDED' } }
      ),
      Disbursement.updateMany(
        { _id: { $in: oldIds } },
        { $set: { status: 'CANCELLED' } }
      ),
    ]);
  }

  const sourceList = (item.sourceBreakdown && item.sourceBreakdown.length > 0 ? item.sourceBreakdown : allocation.sourceBreakdown) || [];
  const disbursement = await Disbursement.create({
    reference: generateReference('DSB'),
    assignmentId: assignment._id,
    assignmentItemId: item._id,
    allocationId: allocation._id,
    legacyCampaignId: allocation.legacyCampaignId || assignment.legacyCampaignId || null,
    legacyCampaignName: allocation.legacyCampaignName || assignment.legacyCampaignName || undefined,
    beneficiaryId: beneficiary._id,
    familyId: beneficiary.familyId,
    distributorId: distributor._id,
    assistanceType: item.assistanceType,
    unitType,
    unitLabel,
    amount: isInKind ? 0 : item.approvedAmount,
    quantity: isInKind ? item.approvedQuantity : 0,
    sourceBreakdown: sourceList.map((s) => ({
      donationId: s.donationId,
      assistanceType: s.assistanceType,
      amount: isInKind ? 0 : Number((((s.amount || 0) / (allocation.allocatedAmount || 1)) * item.approvedAmount).toFixed(2)),
      quantity: isInKind ? Number((((s.quantity || 0) / (allocation.allocatedQuantity || 1)) * item.approvedQuantity).toFixed(2)) : 0,
    })),
    verificationMethod: policy.method,
    verificationPolicyReason: policy.reason,
    status: 'IN_PROGRESS',
  });

  item.status = 'in_progress';
  await item.save();

  const attemptsCount = await DeliveryAttempt.countDocuments({ assignmentItemId: item._id });
  await DeliveryAttempt.create({
    disbursementId: disbursement._id,
    assignmentId: assignment._id,
    assignmentItemId: item._id,
    beneficiaryId: beneficiary._id,
    distributorId: distributor._id,
    attemptNumber: attemptsCount + 1,
    status: 'IN_PROGRESS',
    notes: `بدء تسليم بوضع تحقق ${policy.method}`,
  });

  let qrToken = null;
  let verificationInfo = {
    method: policy.method,
    verified: policy.method === 'NONE',
    requireApprovalWhenUnverified: policy.requireApprovalWhenUnverified,
  };

  if (policy.method === 'OTP') {
    const code = generateNumericOtp(6);
    const salt = crypto.randomBytes(16).toString('hex');
    const otpHash = hashVerificationSecret(code, salt);
    const expiresAt = new Date(Date.now() + 3 * 60 * 1000);
    const smsRes = await sendOtpSms({
      phone: beneficiary.phone,
      code,
      beneficiaryName: beneficiary.fullName,
      expiresMinutes: 3,
    });

    await VerificationRecord.create({
      disbursementId: disbursement._id,
      assignmentId: assignment._id,
      beneficiaryId: beneficiary._id,
      distributorId: distributor._id,
      amount: itemNeed,
      method: 'OTP',
      targetPhone: beneficiary.phone,
      otpSalt: salt,
      otpHash,
      attempts: 0,
      maxAttempts: 5,
      lastSentAt: new Date(),
      expiresAt,
      status: 'pending',
      smsProvider: smsRes.provider,
      smsGatewayConfigured: smsRes.gatewayConfigured,
      smsDeliveryStatus: smsRes.deliveryStatus,
      smsProviderRef: smsRes.providerRef,
    });

    verificationInfo = {
      method: 'OTP',
      verified: false,
      expiresAt,
      smsDeliveryStatus: smsRes.deliveryStatus,
      smsGatewayConfigured: smsRes.gatewayConfigured,
    };
  } else if (policy.method === 'QR_CODE') {
    qrToken = `AMANA-QR-${crypto.randomBytes(18).toString('hex')}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const otpHash = hashVerificationSecret(qrToken, salt);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await VerificationRecord.create({
      disbursementId: disbursement._id,
      assignmentId: assignment._id,
      beneficiaryId: beneficiary._id,
      distributorId: distributor._id,
      amount: itemNeed,
      method: 'QR_CODE',
      otpSalt: salt,
      otpHash,
      attempts: 0,
      maxAttempts: 5,
      lastSentAt: new Date(),
      expiresAt,
      status: 'pending',
    });

    verificationInfo = {
      method: 'QR_CODE',
      verified: false,
      expiresAt,
      qrToken,
    };
  }

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'DISBURSEMENT_STARTED',
    entityType: 'Disbursement',
    entityId: disbursement._id,
    newValues: {
      reference: disbursement.reference,
      verificationMethod: policy.method,
      amount: disbursement.amount,
      quantity: disbursement.quantity,
      unitType,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return {
    disbursement: {
      id: String(disbursement._id),
      reference: disbursement.reference,
      status: disbursement.status,
      amount: disbursement.amount,
      quantity: disbursement.quantity,
      unitType,
      unitLabel,
      assistanceType: disbursement.assistanceType,
      verificationMethod: disbursement.verificationMethod,
    },
    verification: verificationInfo,
  };
}

async function verifyCodeOrQr(disbursementId, methodExpected, inputCode, distributorUser, meta = {}) {
  const dsb = await Disbursement.findById(disbursementId);
  if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404, 'DISBURSEMENT_NOT_FOUND');
  if (String(dsb.distributorId) !== String(distributorUser.id)) {
    throw new AppError('غير مصرح لك بتأكيد هذه العملية', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  }
  if (dsb.status === 'COMPLETED') {
    throw new AppError('هذه العملية مكتملة مسبقاً', 409, 'ALREADY_COMPLETED');
  }

  const record = await VerificationRecord.findOne({
    disbursementId: dsb._id,
    method: methodExpected,
    status: { $in: ['pending', 'verified'] },
  })
    .sort({ createdAt: -1 })
    .select('+otpSalt +otpHash');

  if (!record) throw new AppError('لا توجد جلسة تحقق نشطة لهذه العملية', 404, 'VERIFICATION_SESSION_NOT_FOUND');
  if (record.status === 'verified') {
    throw new AppError('تم استخدام رمز التحقق مسبقاً (لا يسمح بإعادة الاستخدام)', 400, 'VERIFICATION_ALREADY_USED');
  }
  if (record.expiresAt.getTime() < Date.now()) {
    record.status = 'expired';
    await record.save();
    throw new AppError('انتهت صلاحية رمز التحقق', 400, 'VERIFICATION_EXPIRED');
  }
  if (record.attempts >= record.maxAttempts) {
    record.status = 'locked';
    await record.save();
    throw new AppError('تم تجاوز الحد الأقصى لمحاولات التحقق', 429, 'VERIFICATION_LOCKED');
  }

  const candidateHash = hashVerificationSecret(String(inputCode || '').trim(), record.otpSalt);
  const valid = constantTimeHexEqual(candidateHash, record.otpHash);

  if (!valid) {
    record.attempts += 1;
    if (record.attempts >= record.maxAttempts) {
      record.status = 'locked';
    }
    await record.save();
    throw new AppError(
      record.status === 'locked'
        ? 'تم قفل التحقق لتجاوز عدد المحاولات المسموح'
        : `رمز التحقق غير صحيح (المتبقي ${record.maxAttempts - record.attempts} محاولات)`,
      400,
      'INVALID_VERIFICATION_CODE'
    );
  }

  record.status = 'verified';
  record.verifiedAt = new Date();
  await record.save();

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: `${methodExpected}_VERIFIED`,
    entityType: 'Disbursement',
    entityId: dsb._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { verified: true, method: methodExpected };
}

async function resendOtp(disbursementId, distributorUser, meta = {}) {
  const dsb = await Disbursement.findById(disbursementId);
  if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404, 'DISBURSEMENT_NOT_FOUND');
  if (String(dsb.distributorId) !== String(distributorUser.id)) throw new AppError('غير مصرح', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  if (dsb.verificationMethod !== 'OTP') throw new AppError('وضع التحقق لهذه العملية ليس OTP', 400, 'INVALID_VERIFICATION_MODE');

  const prev = await VerificationRecord.findOne({ disbursementId: dsb._id, method: 'OTP' }).sort({ createdAt: -1 });
  if (prev && Date.now() - prev.lastSentAt.getTime() < 30 * 1000) {
    throw new AppError('يرجى الانتظار 30 ثانية قبل إعادة إرسال الرمز', 429, 'RATE_LIMIT_EXCEEDED');
  }
  if (prev && prev.resendCount >= 3) {
    throw new AppError('تم استهلاك الحد الأقصى لإعادة إرسال رمز التحقق', 429, 'RESEND_LIMIT_EXCEEDED');
  }

  const beneficiary = await Beneficiary.findById(dsb.beneficiaryId);
  const targetPhone = prev?.targetPhone || beneficiary.phone;
  if (prev && prev.status === 'pending') {
    prev.status = 'superseded';
    await prev.save();
  }

  const code = generateNumericOtp(6);
  const salt = crypto.randomBytes(16).toString('hex');
  const otpHash = hashVerificationSecret(code, salt);
  const expiresAt = new Date(Date.now() + 3 * 60 * 1000);
  const smsRes = await sendOtpSms({
    phone: targetPhone,
    code,
    beneficiaryName: beneficiary.fullName,
    expiresMinutes: 3,
  });

  await VerificationRecord.create({
    disbursementId: dsb._id,
    assignmentId: dsb.assignmentId,
    beneficiaryId: dsb.beneficiaryId,
    distributorId: dsb.distributorId,
    amount: dsb.unitType === 'in_kind' ? dsb.quantity : dsb.amount,
    method: 'OTP',
    targetPhone,
    otpSalt: salt,
    otpHash,
    resendCount: (prev?.resendCount || 0) + 1,
    lastSentAt: new Date(),
    expiresAt,
    status: 'pending',
    smsProvider: smsRes.provider,
    smsGatewayConfigured: smsRes.gatewayConfigured,
    smsDeliveryStatus: smsRes.deliveryStatus,
    smsProviderRef: smsRes.providerRef,
  });

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'OTP_RESENT',
    entityType: 'Disbursement',
    entityId: dsb._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { resent: true, expiresAt };
}

async function finalizeDisbursementInSession(dsb, actorUser, session, meta = {}) {
  const [allocation, item, assignment, beneficiary, distributor] = await Promise.all([
    Allocation.findById(dsb.allocationId).session(session),
    AssignmentItem.findById(dsb.assignmentItemId).session(session),
    Assignment.findById(dsb.assignmentId).session(session),
    Beneficiary.findById(dsb.beneficiaryId).session(session),
    User.findById(dsb.distributorId).session(session),
  ]);

  if (!distributor || distributor.status !== 'active') throw new AppError('حساب المندوب غير مفعل', 403, 'DISTRIBUTOR_INACTIVE');
  if (!beneficiary || beneficiary.eligibilityStatus !== 'APPROVED') {
    throw new AppError('المستفيد غير معتمد للصرف', 400, 'BENEFICIARY_NOT_APPROVED');
  }
  if (!allocation || !item) {
    throw new AppError('بيانات التخصيص أو التكليف غير مكتملة', 404, 'ALLOCATION_OR_ITEM_NOT_FOUND');
  }

  const unitType = dsb.unitType || item?.unitType || 'cash';
  const unitLabel = dsb.unitLabel || item?.unitLabel || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
  const isInKind = unitType === 'in_kind';

  const remainingAlloc = isInKind
    ? Number(((allocation.allocatedQuantity || 0) - (allocation.distributedQuantity || 0)).toFixed(2))
    : Number(((allocation.allocatedAmount || 0) - (allocation.distributedAmount || 0)).toFixed(2));
  const dsbNeed = isInKind ? dsb.quantity || 0 : dsb.amount || 0;

  if (remainingAlloc + 0.0001 < dsbNeed) {
    throw new AppError('الرصيد المتاح بالتخصيص غير كافٍ لإتمام الصرف', 400, 'INSUFFICIENT_ALLOCATION');
  }

  const custody = await getDistributorCustodySummary(
    dsb.distributorId,
    { assistanceType: dsb.assistanceType, unitType },
    session
  );
  const custodyAvail = isInKind ? custody.closingQuantity : custody.closingBalance;
  if (custodyAvail + 0.0001 < dsbNeed) {
    throw new AppError(
      `رصيد عهدة المندوب غير كافٍ لإتمام الصرف (${custodyAvail} ${unitLabel} متاح)`,
      400,
      'INSUFFICIENT_CUSTODY'
    );
  }

  dsb.status = 'COMPLETED';
  dsb.handoverConfirmedAt = new Date();
  await dsb.save({ session });

  if (isInKind) {
    allocation.distributedQuantity = Number(((allocation.distributedQuantity || 0) + dsb.quantity).toFixed(2));
    allocation.status =
      allocation.distributedQuantity + 0.001 >= (allocation.allocatedQuantity || 0)
        ? 'COMPLETED'
        : 'PARTIALLY_DISTRIBUTED';
    item.distributedQuantity = Number(((item.distributedQuantity || 0) + dsb.quantity).toFixed(2));
  } else {
    allocation.distributedAmount = Number(((allocation.distributedAmount || 0) + dsb.amount).toFixed(2));
    allocation.status =
      allocation.distributedAmount + 0.001 >= (allocation.allocatedAmount || 0)
        ? 'COMPLETED'
        : 'PARTIALLY_DISTRIBUTED';
    item.distributedAmount = Number(((item.distributedAmount || 0) + dsb.amount).toFixed(2));
  }
  await allocation.save({ session });

  item.status = 'completed';
  await item.save({ session });

  await recalculateAssignmentStatus(dsb.assignmentId, session);

  const attemptUpdated = await DeliveryAttempt.findOneAndUpdate(
    { disbursementId: dsb._id },
    {
      $set: {
        status: 'COMPLETED',
        notes: dsb.notes ? `تم تأكيد التسليم: ${dsb.notes}` : 'تم تأكيد تسليم المساعدة يداً بيد',
      },
    },
    { session, new: true }
  );
  if (!attemptUpdated) {
    const attemptsCount = await DeliveryAttempt.countDocuments({ assignmentItemId: item._id }).session(session);
    await DeliveryAttempt.create(
      [
        {
          disbursementId: dsb._id,
          assignmentId: dsb.assignmentId,
          assignmentItemId: item._id,
          beneficiaryId: beneficiary._id,
          distributorId: distributor._id,
          attemptNumber: attemptsCount + 1,
          status: 'COMPLETED',
          notes: dsb.notes ? `تم تأكيد التسليم: ${dsb.notes}` : 'تم تأكيد تسليم المساعدة يداً بيد',
        },
      ],
      { session }
    );
  }

  const typeLabelAr = await getTypeLabelAr(dsb.assistanceType);
  const receiptNumber = generateReference('RCP');
  const [receipt] = await Receipt.create(
    [
      {
        receiptNumber,
        disbursementId: dsb._id,
        assignmentId: assignment?._id,
        assignmentReference: assignment?.reference || '',
        legacyCampaignId: dsb.legacyCampaignId || null,
        legacyCampaignName: dsb.legacyCampaignName || undefined,
        beneficiaryId: beneficiary._id,
        beneficiaryName: beneficiary.fullName,
        familyId: beneficiary.familyId,
        distributorId: distributor._id,
        distributorName: distributor.name,
        assistanceType: dsb.assistanceType,
        assistanceTypeLabelAr: typeLabelAr,
        unitType,
        unitLabel,
        amount: dsb.amount || 0,
        quantity: dsb.quantity || 0,
        currency: 'EGP',
        verificationMethod: dsb.verificationMethod,
        transactionReference: dsb.reference,
        notes: dsb.notes || '',
        issuedAt: dsb.handoverConfirmedAt,
      },
    ],
    { session }
  );

  dsb.receiptId = receipt._id;
  await dsb.save({ session });

  const custodyRef = generateReference('CST-DB');
  const [custodyTx] = await CustodyTransaction.create(
    [
      {
        reference: custodyRef,
        distributorId: distributor._id,
        legacyCampaignId: dsb.legacyCampaignId || null,
        legacyCampaignName: dsb.legacyCampaignName || undefined,
        assignmentId: dsb.assignmentId,
        assistanceType: dsb.assistanceType,
        unitType,
        unitLabel,
        type: 'BENEFICIARY_DISBURSEMENT',
        amount: dsb.amount || 0,
        quantity: dsb.quantity || 0,
        reason: `صرف مساعدة (${typeLabelAr}) للمستفيد ${beneficiary.fullName}`,
        createdBy: actorUser.id,
      },
    ],
    { session }
  );

  await FinancialLedger.create(
    [
      {
        reference: generateReference('LDG'),
        type: 'BENEFICIARY_DISBURSEMENT',
        amount: dsb.amount || 0,
        quantity: dsb.quantity || 0,
        unitType,
        unitLabel,
        assistanceType: dsb.assistanceType,
        legacyCampaignId: dsb.legacyCampaignId || null,
        legacyCampaignName: dsb.legacyCampaignName || undefined,
        allocationId: allocation._id,
        assignmentId: dsb.assignmentId,
        beneficiaryId: beneficiary._id,
        distributorId: distributor._id,
        disbursementId: dsb._id,
        custodyTransactionId: custodyTx._id,
        sourceBreakdown: (dsb.sourceBreakdown || []).map((s) => ({
          donationId: s.donationId,
          assistanceType: s.assistanceType,
          amount: s.amount || 0,
          quantity: s.quantity || 0,
        })),
        relatedReference: dsb.reference,
        description: isInKind
          ? `صرف ${dsb.quantity} ${unitLabel} (${typeLabelAr}) للمستفيد ${beneficiary.fullName} عبر ${distributor.name}`
          : `صرف ${dsb.amount} ج.م (${typeLabelAr}) للمستفيد ${beneficiary.fullName} عبر ${distributor.name}`,
        createdBy: actorUser.id,
      },
    ],
    { session }
  );

  await recordAuditLog(
    {
      userId: actorUser.id,
      userRole: actorUser.role,
      action: 'DISBURSEMENT_COMPLETED',
      entityType: 'Disbursement',
      entityId: dsb._id,
      newValues: {
        reference: dsb.reference,
        receiptNumber,
        amount: dsb.amount,
        quantity: dsb.quantity,
        unitType,
        assistanceType: dsb.assistanceType,
        verificationMethod: dsb.verificationMethod,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    },
    session
  );

  return { disbursement: dsb, receipt };
}

async function confirmPhysicalHandover(disbursementId, payload = {}, distributorUser, meta = {}) {
  if (payload.physicalHandoverConfirmed !== true) {
    throw new AppError(
      'يجب تأكيد تسليم المساعدة فعلياً يداً بيد لإتمام العملية',
      400,
      'HANDOVER_CONFIRMATION_REQUIRED'
    );
  }

  const idemKey = payload.idempotencyKey ? String(payload.idempotencyKey).trim() : '';
  if (idemKey) {
    const existing = await Disbursement.findOne({ idempotencyKey: idemKey })
      .populate('receiptId')
      .lean();
    if (existing && String(existing.distributorId) === String(distributorUser.id)) {
      if (existing.status === 'COMPLETED') {
        return { disbursement: existing, receipt: existing.receiptId, idempotentReplay: true };
      }
      if (existing.status === 'REQUIRES_APPROVAL') {
        return { disbursement: existing, receipt: null, awaitingApproval: true, idempotentReplay: true };
      }
    }
  }

  return withMongoTransaction(async (session) => {
    const dsb = await Disbursement.findById(disbursementId).session(session);
    if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404, 'DISBURSEMENT_NOT_FOUND');
    if (String(dsb.distributorId) !== String(distributorUser.id)) {
      throw new AppError('غير مصرح لك بتأكيد هذه العملية', 403, 'UNAUTHORIZED_DISTRIBUTOR');
    }
    if (dsb.status === 'COMPLETED') {
      throw new AppError('تم تأكيد وصرف هذه العملية مسبقاً', 409, 'ALREADY_COMPLETED');
    }
    if (dsb.status === 'REQUIRES_APPROVAL') {
      throw new AppError('هذه العملية مرفوعة بالفعل بانتظار موافقة الإدارة', 409, 'ALREADY_SUBMITTED_FOR_APPROVAL');
    }
    if (!['PENDING', 'IN_PROGRESS'].includes(dsb.status)) {
      throw new AppError('حالة عملية الصرف الحالية لا تسمح بإتمام التسليم', 400, 'INVALID_STATUS_TRANSITION');
    }

    const dupCompleted = await Disbursement.exists({
      assignmentItemId: dsb.assignmentItemId,
      status: 'COMPLETED',
      _id: { $ne: dsb._id },
    }).session(session);
    if (dupCompleted) {
      throw new AppError('تم صرف مساعدة هذا التكليف مسبقاً', 409, 'ALREADY_COMPLETED');
    }

    if (payload.notes) dsb.notes = String(payload.notes).trim();
    if (idemKey) dsb.idempotencyKey = idemKey;

    if (dsb.verificationMethod === 'OTP' || dsb.verificationMethod === 'QR_CODE') {
      const verifiedRec = await VerificationRecord.exists({
        disbursementId: dsb._id,
        method: dsb.verificationMethod,
        status: 'verified',
      }).session(session);
      if (!verifiedRec) {
        throw new AppError(
          `يجب إتمام التحقق عبر ${dsb.verificationMethod} قبل تأكيد التسليم`,
          400,
          'VERIFICATION_REQUIRED'
        );
      }
      return finalizeDisbursementInSession(dsb, distributorUser, session, meta);
    }

    const assignment = await Assignment.findById(dsb.assignmentId).session(session);
    const policy = await getVerificationPolicy(assignment);

    if (policy.requireApprovalWhenUnverified) {
      dsb.status = 'REQUIRES_APPROVAL';
      dsb.handoverConfirmedAt = new Date();
      await dsb.save({ session });

      await AssignmentItem.updateOne(
        { _id: dsb.assignmentItemId },
        { $set: { status: 'requires_approval' } },
        { session }
      );
      await DeliveryAttempt.updateOne(
        { disbursementId: dsb._id },
        { $set: { status: 'COMPLETED', notes: dsb.notes || 'تسليم غير محقق بانتظار اعتماد الإدارة' } },
        { session }
      );
      await recalculateAssignmentStatus(dsb.assignmentId, session);

      await recordAuditLog(
        {
          userId: distributorUser.id,
          userRole: distributorUser.role,
          action: 'DISBURSEMENT_SUBMITTED_FOR_APPROVAL',
          entityType: 'Disbursement',
          entityId: dsb._id,
          newValues: { status: 'REQUIRES_APPROVAL', verificationMethod: 'NONE' },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        session
      );

      return { disbursement: dsb, receipt: null, awaitingApproval: true };
    }

    return finalizeDisbursementInSession(dsb, distributorUser, session, meta);
  });
}

async function reviewUnverifiedDisbursement(disbursementId, payload = {}, adminUser, meta = {}) {
  const decision = String(payload.decision || '').trim().toLowerCase();
  const reason = (payload.reason ?? payload.notes ?? '').trim();

  if (!['approve', 'reject'].includes(decision)) {
    throw new AppError('القرار يجب أن يكون approve أو reject', 400, 'VALIDATION_ERROR');
  }
  if (decision === 'reject' && !reason) {
    throw new AppError('يرجى إدخال سبب رفض التسليم غير المحقق', 400, 'VALIDATION_ERROR');
  }

  return withMongoTransaction(async (session) => {
    const dsb = await Disbursement.findById(disbursementId).session(session);
    if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404, 'DISBURSEMENT_NOT_FOUND');
    if (dsb.status !== 'REQUIRES_APPROVAL') {
      throw new AppError('هذه العملية ليست بانتظار موافقة الإدارة', 409, 'INVALID_STATUS_TRANSITION');
    }

    dsb.approvalDecisionBy = adminUser.id;
    dsb.approvalDecisionAt = new Date();
    dsb.approvalDecisionReason = reason;

    if (decision === 'reject') {
      dsb.status = 'REJECTED';
      await dsb.save({ session });
      await AssignmentItem.updateOne({ _id: dsb.assignmentItemId }, { $set: { status: 'assigned' } }, { session });
      await recalculateAssignmentStatus(dsb.assignmentId, session);
      await recordAuditLog(
        {
          userId: adminUser.id,
          userRole: adminUser.role,
          action: 'UNVERIFIED_DISBURSEMENT_REJECTED',
          entityType: 'Disbursement',
          entityId: dsb._id,
          newValues: { status: 'REJECTED', reason: dsb.approvalDecisionReason },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        session
      );
      return { disbursement: dsb, receipt: null };
    }

    return finalizeDisbursementInSession(dsb, adminUser, session, meta);
  });
}

async function recordFailedAttempt(assignmentItemId, payload = {}, distributorUser, meta = {}) {
  const failureReason = String(payload.failureReason || payload.reason || '').trim();
  const notes = String(payload.notes || '').trim();

  const item = await AssignmentItem.findById(assignmentItemId);
  if (!item) throw new AppError('عنصر التكليف غير موجود', 404, 'ASSIGNMENT_ITEM_NOT_FOUND');
  if (!item.distributorId || String(item.distributorId) !== String(distributorUser.id)) {
    throw new AppError('غير مصرح لك بتسجيل محاولة لهذا التكليف', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  }
  if (item.status === 'completed') {
    throw new AppError('لا يمكن تسجيل تعذر تسليم لتكليف مكتمل مسبقاً', 409, 'ALREADY_COMPLETED');
  }
  if (!failureReason) {
    throw new AppError('سبب تعذر التسليم مطلوب', 400, 'VALIDATION_ERROR');
  }

  const activeDsb = await Disbursement.findOne({
    assignmentItemId: item._id,
    status: { $in: ['PENDING', 'IN_PROGRESS'] },
  }).sort({ createdAt: -1 });

  let attempt = null;
  if (activeDsb) {
    attempt = await DeliveryAttempt.findOneAndUpdate(
      { disbursementId: activeDsb._id, status: 'IN_PROGRESS' },
      {
        $set: {
          status: 'FAILED',
          failureReason,
          notes,
          attemptedAt: new Date(),
        },
      },
      { new: true }
    );
  }

  if (!attempt) {
    const attemptsCount = await DeliveryAttempt.countDocuments({ assignmentItemId: item._id });
    attempt = await DeliveryAttempt.create({
      disbursementId: activeDsb?._id,
      assignmentId: item.assignmentId,
      assignmentItemId: item._id,
      beneficiaryId: item.beneficiaryId,
      distributorId: distributorUser.id,
      attemptNumber: attemptsCount + 1,
      status: 'FAILED',
      failureReason,
      notes,
    });
  }

  await Disbursement.updateMany(
    { assignmentItemId: item._id, status: { $in: ['PENDING', 'IN_PROGRESS'] } },
    {
      $set: {
        status: 'FAILED',
        failureReason,
        failureNotes: notes,
      },
    }
  );

  item.status = 'assigned';
  await item.save();
  await recalculateAssignmentStatus(item.assignmentId);

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'DELIVERY_ATTEMPT_FAILED',
    entityType: 'AssignmentItem',
    entityId: item._id,
    newValues: { failureReason, attemptNumber: attempt.attemptNumber },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return attempt;
}

async function requestException(disbursementId, payload = {}, distributorUser, meta = {}) {
  const reason = String(payload.reason || payload.exceptionReason || '').trim();
  const notes = String(payload.notes || '').trim();
  const dsb = await Disbursement.findById(disbursementId);
  if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404, 'DISBURSEMENT_NOT_FOUND');
  if (String(dsb.distributorId) !== String(distributorUser.id)) {
    throw new AppError('غير مصرح', 403, 'UNAUTHORIZED_DISTRIBUTOR');
  }
  if (dsb.status === 'COMPLETED') throw new AppError('العملية مكتملة مسبقاً', 409, 'ALREADY_COMPLETED');
  if (!reason) throw new AppError('سبب طلب الاستثناء مطلوب', 400, 'VALIDATION_ERROR');

  dsb.status = 'REQUIRES_APPROVAL';
  dsb.exceptionReason = reason;
  dsb.exceptionNotes = notes;
  await dsb.save();

  await AssignmentItem.updateOne({ _id: dsb.assignmentItemId }, { $set: { status: 'requires_approval' } });
  await recalculateAssignmentStatus(dsb.assignmentId);

  await recordAuditLog({
    userId: distributorUser.id,
    userRole: distributorUser.role,
    action: 'EXCEPTION_REQUESTED',
    entityType: 'Disbursement',
    entityId: dsb._id,
    newValues: { exceptionReason: dsb.exceptionReason },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return dsb;
}

module.exports = {
  getVerificationPolicy,
  recalculateAssignmentStatus,
  getDistributorDistributionContext,
  startDisbursement,
  verifyCodeOrQr,
  resendOtp,
  confirmPhysicalHandover,
  reviewUnverifiedDisbursement,
  recordFailedAttempt,
  requestException,
};
