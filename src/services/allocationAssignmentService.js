const mongoose = require('mongoose');
const {
  Beneficiary,
  Donation,
  DonationType,
  Allocation,
  Assignment,
  AssignmentItem,
  User,
  FinancialLedger,
} = require('../models');
const { generateReference } = require('../utils/crypto');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const { getDonationRemainingUsageMap } = require('./donationService');

/**
 * Allocates funds/stock FIFO across completed Donation documents of a specific assistanceType.
 * Preserves exact source attribution across Allocation, AssignmentItem, Disbursement, and FinancialLedger.
 */
async function buildDonationFifoSlice({
  assistanceType,
  unitType,
  neededAmount = 0,
  neededQuantity = 0,
  preferredDonationId = null,
  session,
  allocatedTracker = new Map(),
}) {
  const filter = {
    donationTypeKey: assistanceType,
    status: 'completed',
  };
  if (preferredDonationId) {
    filter._id = new mongoose.Types.ObjectId(preferredDonationId);
  }

  const donations = await Donation.find(filter)
    .sort({ donationDate: 1, createdAt: 1, _id: 1 })
    .session(session)
    .lean();

  if (donations.length === 0) {
    throw new AppError(`لا توجد تبرعات مكتملة متاحة من نوع (${assistanceType})`, 400);
  }

  const ids = donations.map((d) => d._id);
  const existingUsageMap = await getDonationRemainingUsageMap(ids, session);

  const isInKind = unitType === 'in_kind';
  let remaining = Number((isInKind ? neededQuantity : neededAmount).toFixed(2));
  const sources = [];

  for (const d of donations) {
    if (remaining <= 0.0001) break;
    const dKey = String(d._id);
    const dbUsed = existingUsageMap[dKey] || { allocatedAmount: 0, allocatedQuantity: 0 };
    const memUsed = allocatedTracker.get(dKey) || { amount: 0, quantity: 0 };

    const totalCap = isInKind ? Number(d.quantity || 0) : Number(d.amount || 0);
    const alreadyUsed = isInKind
      ? dbUsed.allocatedQuantity + memUsed.quantity
      : dbUsed.allocatedAmount + memUsed.amount;

    const avail = Number((totalCap - alreadyUsed).toFixed(2));
    if (avail <= 0.0001) continue;

    const take = Number(Math.min(avail, remaining).toFixed(2));
    sources.push({
      donationId: d._id,
      assistanceType,
      amount: isInKind ? 0 : take,
      quantity: isInKind ? take : 0,
    });

    allocatedTracker.set(dKey, {
      amount: memUsed.amount + (isInKind ? 0 : take),
      quantity: memUsed.quantity + (isInKind ? take : 0),
    });
    remaining = Number((remaining - take).toFixed(2));
  }

  if (remaining > 0.01) {
    const unitLabel = isInKind ? 'وحدة' : 'ج.م';
    throw new AppError(
      `الرصيد المتاح في تبرعات (${assistanceType}) لا يكفي للمطلوب (العجز: ${remaining} ${unitLabel})`,
      400
    );
  }

  return sources;
}

/**
 * Validates and allocates a funding plan (single-source FIFO or multi-source breakdown) inside a MongoDB transaction.
 * Enforces strict restriction rules so restricted donations (e.g., Zakat, Kaffarah) are never misused for incompatible purposes.
 */
async function reserveFundingPoolForBulk({
  targetAssistanceType,
  fundingSources,
  totalAmount,
  totalQuantity,
  session,
}) {
  const targetTypeDoc = await DonationType.findOne({ key: targetAssistanceType, isActive: true })
    .session(session)
    .lean();
  if (!targetTypeDoc) {
    throw new AppError('نوع التبرع/المساعدة المختار غير موجود أو غير مفعل', 400);
  }

  const unitType = targetTypeDoc.unitType === 'in_kind' ? 'in_kind' : 'cash';
  const unitLabel = targetTypeDoc.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
  const isInKind = unitType === 'in_kind';
  const totalNeeded = isInKind ? Number(totalQuantity) : Number(totalAmount);

  const tracker = new Map();
  const poolChunks = [];

  if (!Array.isArray(fundingSources) || fundingSources.length === 0) {
    const slice = await buildDonationFifoSlice({
      assistanceType: targetTypeDoc.key,
      unitType,
      neededAmount: isInKind ? 0 : totalNeeded,
      neededQuantity: isInKind ? totalNeeded : 0,
      session,
      allocatedTracker: tracker,
    });
    poolChunks.push(...slice);
  } else {
    const srcKeys = [...new Set(fundingSources.map((s) => String(s.assistanceType || '').trim()).filter(Boolean))];
    const srcTypeDocs = await DonationType.find({ key: { $in: srcKeys }, isActive: true })
      .session(session)
      .lean();
    const srcTypeMap = Object.fromEntries(srcTypeDocs.map((t) => [t.key, t]));

    let sumSources = 0;
    for (const src of fundingSources) {
      const srcKey = String(src.assistanceType || '').trim();
      const srcType = srcTypeMap[srcKey];
      if (!srcType) {
        throw new AppError(`نوع التمويل المصدر (${srcKey}) غير موجود أو غير مفعل`, 400);
      }
      if ((srcType.unitType || 'cash') !== unitType) {
        throw new AppError(
          `لا يمكن خلط التبرعات العينية مع النقدية في نفس التخصيص (${srcType.nameAr})`,
          400
        );
      }

      // Restricted donation protection:
      // Restricted source (like Kaffarah, Zakat Al-Mal) CANNOT be mixed to fund a DIFFERENT assistance type.
      // Unrestricted sources (General Sadaqah / Other Donations) MAY co-fund compatible assignments.
      if (srcType.restrictedByDefault && srcKey !== targetTypeDoc.key) {
        throw new AppError(
          `لا يمكن استخدام أموال مقيدة من نوع (${srcType.nameAr}) لتمويل مساعدة من نوع (${targetTypeDoc.nameAr})`,
          400
        );
      }

      const val = Number(isInKind ? src.quantity || src.amount : src.amount);
      if (!Number.isFinite(val) || val <= 0) {
        throw new AppError('قيمة كل مصدر تمويل يجب أن تكون أكبر من صفر', 400);
      }
      sumSources = Number((sumSources + val).toFixed(2));

      const slice = await buildDonationFifoSlice({
        assistanceType: srcKey,
        unitType,
        neededAmount: isInKind ? 0 : val,
        neededQuantity: isInKind ? val : 0,
        preferredDonationId: src.donationId || null,
        session,
        allocatedTracker: tracker,
      });
      poolChunks.push(...slice);
    }

    if (Math.abs(sumSources - totalNeeded) > 0.01) {
      throw new AppError(
        `مجموع مصادر التمويل (${sumSources} ${unitLabel}) لا يطابق إجمالي التكليف المطلوب (${totalNeeded} ${unitLabel})`,
        400
      );
    }
  }

  // Acquire pessimistic transactional write lock on source Donation documents so concurrent allocations
  // serialize via WiredTiger WriteConflict + session.withTransaction retry and cannot double-spend balances.
  const touchedDonationIds = [...new Set(poolChunks.map((c) => c.donationId).filter(Boolean))];
  if (touchedDonationIds.length > 0) {
    await Donation.updateMany(
      { _id: { $in: touchedDonationIds } },
      { $inc: { balanceVersion: 1 } },
      { session }
    );
  }

  return {
    targetTypeDoc,
    unitType,
    unitLabel,
    poolChunks,
  };
}

/**
 * Slices sequential portions from poolChunks for each item so sum(item.sourceBreakdown) === sum(poolChunks)
 * with exact per-donation attribution.
 */
function consumeFromPoolChunks(poolChunks, valueNeeded, isInKind) {
  let rem = Number(valueNeeded.toFixed(2));
  const itemSources = [];
  for (const chunk of poolChunks) {
    if (rem <= 0.0001) break;
    const avail = isInKind ? Number(chunk.quantity || 0) : Number(chunk.amount || 0);
    if (avail <= 0.0001) continue;

    const take = Number(Math.min(avail, rem).toFixed(2));
    if (isInKind) {
      chunk.quantity = Number((avail - take).toFixed(2));
      itemSources.push({
        donationId: chunk.donationId,
        assistanceType: chunk.assistanceType,
        amount: 0,
        quantity: take,
      });
    } else {
      chunk.amount = Number((avail - take).toFixed(2));
      itemSources.push({
        donationId: chunk.donationId,
        assistanceType: chunk.assistanceType,
        amount: take,
        quantity: 0,
      });
    }
    rem = Number((rem - take).toFixed(2));
  }
  return itemSources;
}

function aggregateFundingSummary(poolChunks) {
  const byDonation = new Map();
  for (const c of poolChunks) {
    const k = `${String(c.donationId)}:${c.assistanceType}`;
    if (!byDonation.has(k)) {
      byDonation.set(k, {
        donationId: c.donationId,
        assistanceType: c.assistanceType,
        amount: 0,
        quantity: 0,
      });
    }
    const row = byDonation.get(k);
    row.amount = Number((row.amount + (c.amount || 0)).toFixed(2));
    row.quantity = Number((row.quantity + (c.quantity || 0)).toFixed(2));
  }
  return Array.from(byDonation.values());
}

/**
 * Standalone single-beneficiary Allocation (no campaigns).
 */
async function createAllocation(payload, adminUser, meta = {}) {
  return withMongoTransaction(async (session) => {
    const beneficiary = await Beneficiary.findById(payload.beneficiaryId).session(session);
    if (!beneficiary) throw new AppError('المستفيد غير موجود', 404);
    if (beneficiary.eligibilityStatus !== 'APPROVED' || beneficiary.beneficiaryStatus !== 'active') {
      throw new AppError('لا يمكن تخصيص مساعدات لمستفيد غير معتمد الأهلية (يجب موافقة الإدارة أولاً)', 400);
    }

    const assistanceType = String(payload.assistanceType || '').trim();
    const dt = await DonationType.findOne({ key: assistanceType, isActive: true }).session(session).lean();
    if (!dt) throw new AppError('نوع التبرع غير موجود أو غير مفعل', 400);

    const isInKind = dt.unitType === 'in_kind';
    const allocatedAmount = isInKind ? Number(payload.allocatedAmount || 0) : Number(payload.allocatedAmount);
    const allocatedQuantity = isInKind ? Number(payload.allocatedQuantity || payload.allocatedAmount) : 0;

    if (!isInKind && (!Number.isFinite(allocatedAmount) || allocatedAmount <= 0)) {
      throw new AppError('المبلغ المخصص يجب أن يكون أكبر من صفر', 400);
    }
    if (isInKind && (!Number.isFinite(allocatedQuantity) || allocatedQuantity <= 0)) {
      throw new AppError('الكمية المخصصة يجب أن تكون أكبر من صفر', 400);
    }

    const { unitType, unitLabel, poolChunks } = await reserveFundingPoolForBulk({
      targetAssistanceType: assistanceType,
      fundingSources: payload.fundingSources,
      totalAmount: allocatedAmount,
      totalQuantity: allocatedQuantity,
      session,
    });

    const reference = generateReference('ALC');
    const [allocation] = await Allocation.create(
      [
        {
          reference,
          assistanceType,
          unitType,
          unitLabel,
          beneficiaryId: beneficiary._id,
          familyId: beneficiary.familyId,
          allocatedAmount: isInKind ? 0 : Number(allocatedAmount.toFixed(2)),
          allocatedQuantity: isInKind ? Number(allocatedQuantity.toFixed(2)) : 0,
          distributedAmount: 0,
          distributedQuantity: 0,
          allocationDate: new Date(),
          expirationDate: payload.expirationDate ? new Date(payload.expirationDate) : undefined,
          status: 'APPROVED',
          sourceBreakdown: poolChunks,
          notes: (payload.notes || '').trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'FUND_ALLOCATION',
          amount: allocation.allocatedAmount,
          quantity: allocation.allocatedQuantity,
          unitType,
          unitLabel,
          assistanceType,
          allocationId: allocation._id,
          beneficiaryId: beneficiary._id,
          sourceBreakdown: poolChunks,
          relatedReference: reference,
          description: isInKind
            ? `تخصيص ${allocation.allocatedQuantity} ${unitLabel} للمستفيد ${beneficiary.fullName}`
            : `تخصيص مبلغ ${allocation.allocatedAmount} ج.م للمستفيد ${beneficiary.fullName}`,
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'ALLOCATION_CREATED',
        entityType: 'Allocation',
        entityId: allocation._id,
        newValues: {
          reference,
          beneficiaryId: String(beneficiary._id),
          assistanceType,
          unitType,
          allocatedAmount: allocation.allocatedAmount,
          allocatedQuantity: allocation.allocatedQuantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return allocation;
  });
}

/**
 * Direct Bulk Assignment Workflow:
 * Creates 1 Parent Assignment + N Allocations + N AssignmentItems in ONE atomic MongoDB transaction.
 * Supports 1, 20, 100+ beneficiaries with common equal values OR individual per-beneficiary customization,
 * cash OR in-kind units, optional distributor assignment, and multi-source attribution.
 */
async function createBulkAssignment(payload, adminUser, meta = {}) {
  if (payload.idempotencyKey) {
    const existingAsg = await Assignment.findOne({ idempotencyKey: payload.idempotencyKey }).lean();
    if (existingAsg) {
      const existingItems = await AssignmentItem.find({ assignmentId: existingAsg._id }).lean();
      return { assignment: existingAsg, items: existingItems };
    }
  }

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  if (rawItems.length === 0) {
    throw new AppError('يجب تحديد مستفيد واحد على الأقل لإتمام التكليف الجماعي', 400);
  }

  // Duplicate beneficiary check inside the same bulk assignment
  const benIdsRaw = rawItems.map((i) => String(i.beneficiaryId || '').trim());
  if (benIdsRaw.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new AppError('يوجد معرّف مستفيد غير صالح ضمن القائمة', 400);
  }
  const uniqueBenSet = new Set(benIdsRaw);
  if (uniqueBenSet.size !== benIdsRaw.length) {
    throw new AppError('لا يمكن تكرار نفس المستفيد أكثر من مرة في نفس مهمة التكليف الجماعي', 400);
  }

  return withMongoTransaction(async (session) => {
    let distributor = null;
    if (payload.distributorId) {
      distributor = await User.findOne({ _id: payload.distributorId, role: 'distributor' }).session(session);
      if (!distributor) throw new AppError('المندوب غير موجود', 404);
      if (distributor.status !== 'active') throw new AppError('حساب المندوب غير مفعل', 400);
    }

    const assistanceType = String(payload.assistanceType || '').trim();
    const dt = await DonationType.findOne({ key: assistanceType, isActive: true }).session(session).lean();
    if (!dt) throw new AppError('نوع التبرع / المساعدة غير موجود أو غير مفعل', 400);

    const isInKind = dt.unitType === 'in_kind';
    const unitType = isInKind ? 'in_kind' : 'cash';
    const unitLabel = dt.unitLabelAr || (isInKind ? 'وحدة' : 'ج.م');

    const benObjectIds = benIdsRaw.map((id) => new mongoose.Types.ObjectId(id));
    const beneficiaries = await Beneficiary.find({ _id: { $in: benObjectIds } })
      .select('_id familyId fullName eligibilityStatus beneficiaryStatus')
      .session(session)
      .lean();

    if (beneficiaries.length !== benObjectIds.length) {
      throw new AppError('بعض المستفيدين المحددين غير موجودين في النظام', 404);
    }

    const benMap = new Map(beneficiaries.map((b) => [String(b._id), b]));
    const normalizedItems = [];
    let totalAmount = 0;
    let totalQuantity = 0;

    const defaultAmount = payload.commonAmount !== undefined ? Number(payload.commonAmount) : 0;
    const defaultQty = payload.commonQuantity !== undefined ? Number(payload.commonQuantity) : 0;

    for (const raw of rawItems) {
      const b = benMap.get(String(raw.beneficiaryId));
      if (b.eligibilityStatus !== 'APPROVED' || b.beneficiaryStatus !== 'active') {
        throw new AppError(`المستفيد (${b.fullName}) غير معتمد الأهلية أو غير نشط ولا يمكن إسناد مساعدة له`, 400);
      }

      const amt = isInKind ? 0 : Number(raw.amount ?? raw.approvedAmount ?? defaultAmount);
      const qty = isInKind ? Number(raw.quantity ?? raw.approvedQuantity ?? defaultQty) : 0;

      if (!isInKind && (!Number.isFinite(amt) || amt <= 0)) {
        throw new AppError(`المبلغ المخصص للمستفيد (${b.fullName}) يجب أن يكون أكبر من صفر`, 400);
      }
      if (isInKind && (!Number.isFinite(qty) || qty <= 0)) {
        throw new AppError(`الكمية المخصصة للمستفيد (${b.fullName}) يجب أن تكون أكبر من صفر`, 400);
      }

      totalAmount = Number((totalAmount + amt).toFixed(2));
      totalQuantity = Number((totalQuantity + qty).toFixed(2));
      normalizedItems.push({
        beneficiary: b,
        approvedAmount: Number(amt.toFixed(2)),
        approvedQuantity: Number(qty.toFixed(2)),
        instructions: (raw.instructions || '').trim(),
      });
    }

    const { poolChunks } = await reserveFundingPoolForBulk({
      targetAssistanceType: assistanceType,
      fundingSources: payload.fundingSources,
      totalAmount,
      totalQuantity,
      session,
    });

    const fundingSummary = aggregateFundingSummary(poolChunks);
    // Work on a mutable clone of poolChunks to slice per beneficiary
    const mutableChunks = poolChunks.map((c) => ({ ...c }));

    const asgRef = generateReference('ASG');
    const [assignment] = await Assignment.create(
      [
        {
          reference: asgRef,
          distributorId: distributor ? distributor._id : null,
          assistanceType,
          unitType,
          unitLabel,
          currency: 'EGP',
          totalBeneficiaries: normalizedItems.length,
          totalAmount,
          totalQuantity,
          fundingSummary,
          assignmentDate: payload.assignmentDate ? new Date(payload.assignmentDate) : new Date(),
          dueDate: payload.dueDate ? new Date(payload.dueDate) : undefined,
          verificationMethodOverride: payload.verificationMethodOverride || null,
          requireApprovalWhenUnverified:
            payload.requireApprovalWhenUnverified !== undefined ? payload.requireApprovalWhenUnverified : null,
          status: 'assigned',
          notes: (payload.notes || '').trim(),
          idempotencyKey: payload.idempotencyKey || undefined,
          assignedBy: adminUser.id,
        },
      ],
      { session }
    );

    const allocationDocs = [];
    const baseAllocTs = Date.now().toString(36).toUpperCase();
    for (let idx = 0; idx < normalizedItems.length; idx++) {
      const entry = normalizedItems[idx];
      const itemVal = isInKind ? entry.approvedQuantity : entry.approvedAmount;
      const itemSourceBreakdown = consumeFromPoolChunks(mutableChunks, itemVal, isInKind);
      entry.sourceBreakdown = itemSourceBreakdown;
      const allocId = new mongoose.Types.ObjectId();
      entry.allocationId = allocId;

      allocationDocs.push({
        _id: allocId,
        reference: `ALC-${baseAllocTs}-${String(idx + 1).padStart(4, '0')}`,
        assignmentId: assignment._id,
        assistanceType,
        unitType,
        unitLabel,
        beneficiaryId: entry.beneficiary._id,
        familyId: entry.beneficiary.familyId,
        allocatedAmount: entry.approvedAmount,
        allocatedQuantity: entry.approvedQuantity,
        distributedAmount: 0,
        distributedQuantity: 0,
        allocationDate: assignment.assignmentDate,
        status: 'ASSIGNED',
        sourceBreakdown: itemSourceBreakdown,
        notes: entry.instructions || assignment.notes,
        createdBy: adminUser.id,
      });
    }

    await Allocation.insertMany(allocationDocs, { session, ordered: true });

    const itemDocs = normalizedItems.map((entry) => ({
      assignmentId: assignment._id,
      allocationId: entry.allocationId,
      distributorId: distributor ? distributor._id : null,
      beneficiaryId: entry.beneficiary._id,
      familyId: entry.beneficiary.familyId,
      assistanceType,
      unitType,
      unitLabel,
      approvedAmount: entry.approvedAmount,
      approvedQuantity: entry.approvedQuantity,
      distributedAmount: 0,
      distributedQuantity: 0,
      sourceBreakdown: entry.sourceBreakdown,
      status: 'assigned',
      instructions: entry.instructions,
    }));

    const createdItems = await AssignmentItem.insertMany(itemDocs, { session, ordered: true });

    const ledgerDocs = normalizedItems.map((entry, idx) => ({
      reference: `LDG-${baseAllocTs}-${String(idx + 1).padStart(4, '0')}`,
      type: 'FUND_ALLOCATION',
      amount: entry.approvedAmount,
      quantity: entry.approvedQuantity,
      unitType,
      unitLabel,
      assistanceType,
      allocationId: entry.allocationId,
      assignmentId: assignment._id,
      beneficiaryId: entry.beneficiary._id,
      distributorId: distributor ? distributor._id : undefined,
      sourceBreakdown: entry.sourceBreakdown,
      relatedReference: asgRef,
      description: isInKind
        ? `تخصيص جماعي (${entry.approvedQuantity} ${unitLabel}) للمستفيد ${entry.beneficiary.fullName}`
        : `تخصيص جماعي (${entry.approvedAmount} ج.م) للمستفيد ${entry.beneficiary.fullName}`,
      createdBy: adminUser.id,
    }));

    await FinancialLedger.insertMany(ledgerDocs, { session, ordered: true });

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'BULK_ASSIGNMENT_CREATED',
        entityType: 'Assignment',
        entityId: assignment._id,
        newValues: {
          reference: asgRef,
          distributorId: distributor ? String(distributor._id) : null,
          assistanceType,
          unitType,
          totalBeneficiaries: normalizedItems.length,
          totalAmount,
          totalQuantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return { assignment, items: createdItems };
  });
}

/**
 * Supports BOTH:
 * 1. Direct bulk assignment payload ({ assistanceType, items: [{ beneficiaryId, amount/quantity }] })
 * 2. Wrapping existing unassigned APPROVED Allocation records ({ distributorId, items: [{ allocationId, approvedAmount }] })
 */
async function createAssignment(payload, adminUser, meta = {}) {
  const firstItem = Array.isArray(payload.items) && payload.items[0];
  if (firstItem && firstItem.beneficiaryId && !firstItem.allocationId) {
    return createBulkAssignment(payload, adminUser, meta);
  }

  return withMongoTransaction(async (session) => {
    const distributor = await User.findOne({ _id: payload.distributorId, role: 'distributor' }).session(session);
    if (!distributor) throw new AppError('المندوب غير موجود', 404);
    if (distributor.status !== 'active') throw new AppError('حساب المندوب غير مفعل', 400);

    const allocationIds = (payload.items || []).map((i) => i.allocationId);
    const allocations = await Allocation.find({ _id: { $in: allocationIds } }).session(session);
    if (allocations.length !== allocationIds.length) {
      throw new AppError('بعض التخصيصات المحددة غير موجودة', 404);
    }

    const firstAlloc = allocations[0];
    const unitType = firstAlloc.unitType || 'cash';
    const unitLabel = firstAlloc.unitLabel || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
    const isInKind = unitType === 'in_kind';
    const reference = generateReference('ASG');

    let totalAmount = 0;
    let totalQuantity = 0;
    const itemDocs = [];
    const summaryChunks = [];

    for (const itemInput of payload.items) {
      const alloc = allocations.find((a) => String(a._id) === String(itemInput.allocationId));
      if (!['APPROVED', 'PARTIALLY_DISTRIBUTED'].includes(alloc.status)) {
        throw new AppError(`التخصيص ${alloc.reference} مسند بالفعل أو غير متاح للتكليف`, 400);
      }

      const remainingAmt = Number(((alloc.allocatedAmount || 0) - (alloc.distributedAmount || 0)).toFixed(2));
      const remainingQty = Number(((alloc.allocatedQuantity || 0) - (alloc.distributedQuantity || 0)).toFixed(2));
      const approvedAmount = isInKind ? 0 : Number(itemInput.approvedAmount || remainingAmt);
      const approvedQuantity = isInKind ? Number(itemInput.approvedQuantity || remainingQty) : 0;

      if (!isInKind && (approvedAmount <= 0 || approvedAmount > remainingAmt + 0.0001)) {
        throw new AppError(`المبلغ المعتمد (${approvedAmount}) يتجاوز المتبقي من التخصيص (${remainingAmt})`, 400);
      }
      if (isInKind && (approvedQuantity <= 0 || approvedQuantity > remainingQty + 0.0001)) {
        throw new AppError(`الكمية المعتمدة (${approvedQuantity}) تتجاوز المتبقي من التخصيص (${remainingQty})`, 400);
      }

      totalAmount = Number((totalAmount + approvedAmount).toFixed(2));
      totalQuantity = Number((totalQuantity + approvedQuantity).toFixed(2));
      summaryChunks.push(...(alloc.sourceBreakdown || []));

      itemDocs.push({
        allocationId: alloc._id,
        distributorId: distributor._id,
        beneficiaryId: alloc.beneficiaryId,
        familyId: alloc.familyId,
        assistanceType: alloc.assistanceType,
        unitType: alloc.unitType || unitType,
        unitLabel: alloc.unitLabel || unitLabel,
        approvedAmount,
        approvedQuantity,
        sourceBreakdown: alloc.sourceBreakdown || [],
        status: 'assigned',
        instructions: (itemInput.instructions || '').trim(),
      });

      alloc.status = 'ASSIGNED';
      await alloc.save({ session });
    }

    const [assignment] = await Assignment.create(
      [
        {
          reference,
          distributorId: distributor._id,
          assistanceType: payload.assistanceType || firstAlloc.assistanceType,
          unitType,
          unitLabel,
          currency: 'EGP',
          totalBeneficiaries: itemDocs.length,
          totalAmount,
          totalQuantity,
          fundingSummary: aggregateFundingSummary(summaryChunks),
          dueDate: payload.dueDate ? new Date(payload.dueDate) : undefined,
          verificationMethodOverride: payload.verificationMethodOverride || null,
          status: 'assigned',
          notes: (payload.notes || '').trim(),
          assignedBy: adminUser.id,
        },
      ],
      { session }
    );

    const createdItems = await AssignmentItem.insertMany(
      itemDocs.map((it) => ({ ...it, assignmentId: assignment._id })),
      { session, ordered: true }
    );

    await Allocation.updateMany(
      { _id: { $in: allocationIds } },
      { $set: { assignmentId: assignment._id } },
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'ASSIGNMENT_CREATED',
        entityType: 'Assignment',
        entityId: assignment._id,
        newValues: {
          reference,
          distributorId: String(distributor._id),
          itemsCount: createdItems.length,
          totalAmount,
          totalQuantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return { assignment, items: createdItems };
  });
}

async function reassignIncompleteItems(assignmentId, { itemIds, newDistributorId, instructions }, adminUser, meta = {}) {
  return withMongoTransaction(async (session) => {
    const [assignment, newDistributor] = await Promise.all([
      Assignment.findById(assignmentId).session(session),
      User.findOne({ _id: newDistributorId, role: 'distributor' }).session(session),
    ]);
    if (!assignment) throw new AppError('التكليف غير موجود', 404);
    if (!newDistributor) throw new AppError('المندوب الجديد غير موجود', 404);
    if (newDistributor.status !== 'active') throw new AppError('حساب المندوب الجديد غير مفعل', 400);

    const filter = {
      assignmentId: assignment._id,
      status: { $in: ['assigned', 'failed', 'in_progress'] },
    };
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      filter._id = { $in: itemIds };
    }

    const items = await AssignmentItem.find(filter).session(session);
    if (items.length === 0) {
      throw new AppError('لا توجد بنود غير مكتملة قابلة لإعادة الإسناد', 400);
    }

    const now = new Date();
    for (const item of items) {
      item.reassignedFromDistributorId = item.distributorId || undefined;
      item.distributorId = newDistributor._id;
      item.status = 'assigned';
      item.reassignedAt = now;
      if (instructions) item.instructions = String(instructions).trim();
      await item.save({ session });
    }

    if (!assignment.distributorId) {
      assignment.distributorId = newDistributor._id;
    }
    await assignment.save({ session });

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'ASSIGNMENT_ITEMS_REASSIGNED',
        entityType: 'Assignment',
        entityId: assignment._id,
        newValues: {
          newDistributorId: String(newDistributor._id),
          reassignedItemsCount: items.length,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return { reassignedCount: items.length, items };
  });
}

async function listAllocations(queryParams = {}) {
  const filter = {};
  if (queryParams.assistanceType) filter.assistanceType = queryParams.assistanceType;
  if (queryParams.status) filter.status = queryParams.status;

  return Allocation.find(filter)
    .populate('beneficiaryId', 'beneficiaryCode fullName eligibilityStatus')
    .populate('assignmentId', 'reference status')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
}

async function listAssignments(currentUser, queryParams = {}) {
  const filter = {};
  if (currentUser.role === 'distributor') {
    const distItemIds = await AssignmentItem.distinct('assignmentId', { distributorId: currentUser.id });
    filter.$or = [{ distributorId: currentUser.id }, { _id: { $in: distItemIds } }];
  } else if (queryParams.distributorId) {
    filter.distributorId = queryParams.distributorId;
  }
  if (queryParams.assistanceType) filter.assistanceType = queryParams.assistanceType;
  if (queryParams.status) filter.status = queryParams.status;

  const assignments = await Assignment.find(filter)
    .populate('distributorId', 'code name phone')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  const ids = assignments.map((a) => a._id);
  const itemFilter = { assignmentId: { $in: ids } };
  if (currentUser.role === 'distributor') {
    itemFilter.distributorId = currentUser.id;
  }
  const items = await AssignmentItem.find(itemFilter)
    .populate('beneficiaryId', 'beneficiaryCode fullName conditions')
    .populate('distributorId', 'code name')
    .lean();

  const itemsByAsg = {};
  for (const it of items) {
    const k = String(it.assignmentId);
    if (!itemsByAsg[k]) itemsByAsg[k] = [];
    itemsByAsg[k].push({
      id: String(it._id),
      allocationId: String(it.allocationId),
      beneficiaryId: String(it.beneficiaryId?._id || it.beneficiaryId),
      beneficiaryName: it.beneficiaryId?.fullName || '',
      beneficiaryCode: currentUser.role === 'distributor' ? undefined : it.beneficiaryId?.beneficiaryCode,
      distributorId: it.distributorId ? String(it.distributorId._id || it.distributorId) : null,
      distributorName: it.distributorId?.name || '',
      assistanceType: it.assistanceType,
      unitType: it.unitType || 'cash',
      unitLabel: it.unitLabel || 'ج.م',
      approvedAmount: it.approvedAmount || 0,
      approvedQuantity: it.approvedQuantity || 0,
      distributedAmount: it.distributedAmount || 0,
      distributedQuantity: it.distributedQuantity || 0,
      status: it.status,
      sourceBreakdown: it.sourceBreakdown || [],
    });
  }

  return assignments.map((a) => {
    const asgItems = itemsByAsg[String(a._id)] || [];
    return {
      ...a,
      id: String(a._id),
      completedCount: asgItems.filter((i) => i.status === 'completed').length,
      pendingCount: asgItems.filter((i) => ['assigned', 'in_progress', 'requires_approval'].includes(i.status)).length,
      failedCount: asgItems.filter((i) => i.status === 'failed').length,
      items: asgItems,
    };
  });
}

async function getAssignmentDetails(assignmentId, currentUser) {
  const assignment = await Assignment.findById(assignmentId)
    .populate('distributorId', 'code name phone')
    .populate('assignedBy', 'code name')
    .lean();
  if (!assignment) throw new AppError('التكليف غير موجود', 404);

  const itemFilter = { assignmentId: assignment._id };
  if (currentUser.role === 'distributor') {
    itemFilter.distributorId = currentUser.id;
  }

  const items = await AssignmentItem.find(itemFilter)
    .populate('beneficiaryId', 'beneficiaryCode fullName governorate conditions')
    .populate('distributorId', 'code name')
    .sort({ createdAt: 1 })
    .lean();

  if (currentUser.role === 'distributor' && String(assignment.distributorId?._id || '') !== String(currentUser.id) && items.length === 0) {
    throw new AppError('غير مصرح لك بعرض هذا التكليف', 403);
  }

  const donationIds = [...new Set((assignment.fundingSummary || []).map((s) => String(s.donationId)).filter(Boolean))];
  const donations = donationIds.length
    ? await Donation.find({ _id: { $in: donationIds } }).select('_id reference donorName donationTypeKey donationDate').lean()
    : [];
  const donMap = Object.fromEntries(donations.map((d) => [String(d._id), d]));

  return {
    ...assignment,
    id: String(assignment._id),
    fundingSummary: (assignment.fundingSummary || []).map((f) => ({
      ...f,
      donation: donMap[String(f.donationId)] || null,
    })),
    items: items.map((it) => ({
      id: String(it._id),
      allocationId: String(it.allocationId),
      beneficiaryId: String(it.beneficiaryId?._id || it.beneficiaryId),
      beneficiaryName: it.beneficiaryId?.fullName || '',
      beneficiaryCode: currentUser.role === 'distributor' ? undefined : it.beneficiaryId?.beneficiaryCode,
      governorate: it.beneficiaryId?.governorate || '',
      distributorId: it.distributorId ? String(it.distributorId._id || it.distributorId) : null,
      distributorName: it.distributorId?.name || '',
      assistanceType: it.assistanceType,
      unitType: it.unitType || assignment.unitType || 'cash',
      unitLabel: it.unitLabel || assignment.unitLabel || 'ج.م',
      approvedAmount: it.approvedAmount || 0,
      approvedQuantity: it.approvedQuantity || 0,
      distributedAmount: it.distributedAmount || 0,
      distributedQuantity: it.distributedQuantity || 0,
      remainingAmount: Number(Math.max(0, (it.approvedAmount || 0) - (it.distributedAmount || 0)).toFixed(2)),
      remainingQuantity: Number(Math.max(0, (it.approvedQuantity || 0) - (it.distributedQuantity || 0)).toFixed(2)),
      status: it.status,
      instructions: it.instructions || '',
      sourceBreakdown: it.sourceBreakdown || [],
    })),
  };
}

module.exports = {
  createAllocation,
  createBulkAssignment,
  createAssignment,
  reassignIncompleteItems,
  listAllocations,
  listAssignments,
  getAssignmentDetails,
};
