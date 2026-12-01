const mongoose = require('mongoose');
const {
  User,
  DonationType,
  CustodyTransaction,
  Disbursement,
  Allocation,
  AssignmentItem,
  Assignment,
  FinancialLedger,
} = require('../models');
const { generateReference } = require('../utils/crypto');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const { getDonationBalancesByType } = require('./donationService');

async function getDistributorCustodySummary(distributorId, filters = {}, session = null) {
  const match = {
    distributorId: new mongoose.Types.ObjectId(distributorId),
    type: {
      $in: [
        'CUSTODY_TRANSFER',
        'BENEFICIARY_DISBURSEMENT',
        'CUSTODY_RETURN',
        'TRANSACTION_REVERSAL',
        'APPROVED_ADJUSTMENT',
      ],
    },
  };
  if (filters.assistanceType) {
    match.assistanceType = String(filters.assistanceType);
  }
  if (filters.unitType) {
    match.unitType = String(filters.unitType);
  }
  if (filters.from || filters.to) {
    match.createdAt = {};
    if (filters.from) match.createdAt.$gte = new Date(filters.from);
    if (filters.to) {
      const end = new Date(filters.to);
      if (String(filters.to).length <= 10) end.setUTCHours(23, 59, 59, 999);
      match.createdAt.$lte = end;
    }
  }

  const pipeline = [
    { $match: match },
    {
      $group: {
        _id: '$type',
        totalAmount: { $sum: '$amount' },
        totalQuantity: { $sum: { $ifNull: ['$quantity', 0] } },
      },
    },
  ];

  const agg = session
    ? await FinancialLedger.aggregate(pipeline).session(session)
    : await FinancialLedger.aggregate(pipeline);

  const byTypeAmt = Object.fromEntries(agg.map((r) => [r._id, r.totalAmount || 0]));
  const byTypeQty = Object.fromEntries(agg.map((r) => [r._id, r.totalQuantity || 0]));

  const totalTransferred = Number((byTypeAmt.CUSTODY_TRANSFER || 0).toFixed(2));
  const grossDisbursed = Number((byTypeAmt.BENEFICIARY_DISBURSEMENT || 0).toFixed(2));
  const totalReturned = Number((byTypeAmt.CUSTODY_RETURN || 0).toFixed(2));
  const totalReversed = Number((byTypeAmt.TRANSACTION_REVERSAL || 0).toFixed(2));
  const totalAdjustments = Number((byTypeAmt.APPROVED_ADJUSTMENT || 0).toFixed(2));
  const netDisbursed = Number((grossDisbursed - totalReversed).toFixed(2));
  const closingBalance = Number(
    (totalTransferred - grossDisbursed - totalReturned + totalReversed + totalAdjustments).toFixed(2)
  );

  const totalTransferredQty = Number((byTypeQty.CUSTODY_TRANSFER || 0).toFixed(2));
  const grossDisbursedQty = Number((byTypeQty.BENEFICIARY_DISBURSEMENT || 0).toFixed(2));
  const totalReturnedQty = Number((byTypeQty.CUSTODY_RETURN || 0).toFixed(2));
  const totalReversedQty = Number((byTypeQty.TRANSACTION_REVERSAL || 0).toFixed(2));
  const totalAdjustmentsQty = Number((byTypeQty.APPROVED_ADJUSTMENT || 0).toFixed(2));
  const netDisbursedQty = Number((grossDisbursedQty - totalReversedQty).toFixed(2));
  const closingQuantity = Number(
    (totalTransferredQty - grossDisbursedQty - totalReturnedQty + totalReversedQty + totalAdjustmentsQty).toFixed(2)
  );

  return {
    totalTransferred,
    grossDisbursed,
    netDisbursed,
    totalReturned,
    totalReversed,
    totalAdjustments,
    closingBalance,
    totalTransferredQty,
    grossDisbursedQty,
    netDisbursedQty,
    totalReturnedQty,
    totalReversedQty,
    totalAdjustmentsQty,
    closingQuantity,
  };
}

async function getAssistanceCustodyPool(assistanceType, session = null) {
  const balances = await getDonationBalancesByType({ assistanceType, session });
  const row = balances[0];
  if (!row) {
    return {
      unitType: 'cash',
      unitLabelAr: 'ج.م',
      totalReceived: 0,
      totalReceivedQty: 0,
      netTransferred: 0,
      netTransferredQty: 0,
      availableToTransfer: 0,
      availableToTransferQty: 0,
    };
  }
  const netTransferred = Number((row.totalTransferred - row.totalReturned).toFixed(2));
  const netTransferredQty = Number((row.totalTransferredQty - row.totalReturnedQty).toFixed(2));
  return {
    unitType: row.unitType,
    unitLabelAr: row.unitLabelAr,
    totalReceived: row.totalReceived,
    totalReceivedQty: row.totalReceivedQty,
    netTransferred,
    netTransferredQty,
    availableToTransfer: Number((row.totalReceived - netTransferred).toFixed(2)),
    availableToTransferQty: Number((row.totalReceivedQty - netTransferredQty).toFixed(2)),
  };
}

async function transferCustody(payload, adminUser, meta = {}) {
  if (payload.idempotencyKey) {
    const existing = await CustodyTransaction.findOne({ idempotencyKey: payload.idempotencyKey }).lean();
    if (existing) return existing;
  }

  return withMongoTransaction(async (session) => {
    const [distributor, donationType] = await Promise.all([
      User.findOne({ _id: payload.distributorId, role: 'distributor' }).session(session),
      DonationType.findOne({ key: payload.assistanceType }).session(session),
    ]);
    if (!distributor) throw new AppError('المندوب غير موجود', 404);
    if (distributor.status !== 'active') throw new AppError('حساب المندوب غير مفعل', 400);
    if (!donationType) throw new AppError('نوع المساعدة غير موجود', 404);

    const unitType = donationType.unitType === 'in_kind' ? 'in_kind' : 'cash';
    const unitLabel = donationType.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
    const amount = unitType === 'cash' ? Number(payload.amount) : Number(payload.amount || 0);
    const quantity = unitType === 'in_kind' ? Number(payload.quantity || payload.amount) : 0;

    if (unitType === 'cash' && (!Number.isFinite(amount) || amount <= 0)) {
      throw new AppError('مبلغ العهدة يجب أن يكون أكبر من صفر', 400);
    }
    if (unitType === 'in_kind' && (!Number.isFinite(quantity) || quantity <= 0)) {
      throw new AppError('كمية العهدة العينية يجب أن تكون أكبر من صفر', 400);
    }

    const pool = await getAssistanceCustodyPool(donationType.key, session);
    if (unitType === 'cash' && pool.availableToTransfer + 0.0001 < amount) {
      throw new AppError(
        `الرصيد المتاح في تبرعات (${donationType.nameAr}) هو ${pool.availableToTransfer} ج.م فقط ولا يكفي لتحويل ${amount} ج.م`,
        400
      );
    }
    if (unitType === 'in_kind' && pool.availableToTransferQty + 0.0001 < quantity) {
      throw new AppError(
        `الرصيد المتاح في مخزون (${donationType.nameAr}) هو ${pool.availableToTransferQty} ${unitLabel} فقط ولا يكفي لتسليم ${quantity} ${unitLabel}`,
        400
      );
    }

    const reference = generateReference('CST-TR');
    const [tx] = await CustodyTransaction.create(
      [
        {
          reference,
          distributorId: distributor._id,
          assignmentId: payload.assignmentId || null,
          assistanceType: donationType.key,
          unitType,
          unitLabel,
          type: 'CUSTODY_TRANSFER',
          amount: Number((amount || 0).toFixed(2)),
          quantity: Number((quantity || 0).toFixed(2)),
          reason: (
            payload.reason ||
            (unitType === 'in_kind' ? `تسليم عهدة عينية (${unitLabel}) للمندوب` : 'تسليم عهدة نقدية للمندوب')
          ).trim(),
          idempotencyKey: payload.idempotencyKey || undefined,
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'CUSTODY_TRANSFER',
          amount: tx.amount,
          quantity: tx.quantity,
          unitType,
          unitLabel,
          assistanceType: donationType.key,
          assignmentId: payload.assignmentId || undefined,
          distributorId: distributor._id,
          custodyTransactionId: tx._id,
          relatedReference: reference,
          description:
            unitType === 'in_kind'
              ? `تسليم عهدة عينية (${tx.quantity} ${unitLabel}) إلى المندوب ${distributor.name}`
              : `تسليم عهدة نقدية (${tx.amount} ج.م) إلى المندوب ${distributor.name}`,
          reason: tx.reason,
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'CUSTODY_TRANSFERRED',
        entityType: 'CustodyTransaction',
        entityId: tx._id,
        newValues: {
          reference,
          distributorId: String(distributor._id),
          assistanceType: donationType.key,
          unitType,
          amount: tx.amount,
          quantity: tx.quantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return tx;
  });
}

async function returnCustody(payload, actorUser, meta = {}) {
  const targetDistributorId =
    actorUser.role === 'distributor' ? actorUser.id : payload.distributorId;
  if (!targetDistributorId) throw new AppError('معرّف المندوب مطلوب', 400);

  return withMongoTransaction(async (session) => {
    const donationType = await DonationType.findOne({ key: payload.assistanceType }).session(session);
    if (!donationType) throw new AppError('نوع المساعدة غير موجود', 404);

    const unitType = donationType.unitType === 'in_kind' ? 'in_kind' : 'cash';
    const unitLabel = donationType.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
    const amount = unitType === 'cash' ? Number(payload.amount) : Number(payload.amount || 0);
    const quantity = unitType === 'in_kind' ? Number(payload.quantity || payload.amount) : 0;

    if (unitType === 'cash' && (!Number.isFinite(amount) || amount <= 0)) {
      throw new AppError('مبلغ رد العهدة يجب أن يكون أكبر من صفر', 400);
    }
    if (unitType === 'in_kind' && (!Number.isFinite(quantity) || quantity <= 0)) {
      throw new AppError('كمية رد العهدة العينية يجب أن تكون أكبر من صفر', 400);
    }

    const custody = await getDistributorCustodySummary(
      targetDistributorId,
      { assistanceType: donationType.key, unitType },
      session
    );

    if (unitType === 'cash' && custody.closingBalance + 0.0001 < amount) {
      throw new AppError(
        `رصيد العهدة المتبقي (${custody.closingBalance} ج.م) أقل من مبلغ الرد المطلوب (${amount} ج.م)`,
        400
      );
    }
    if (unitType === 'in_kind' && custody.closingQuantity + 0.0001 < quantity) {
      throw new AppError(
        `رصيد العهدة العينية المتبقي (${custody.closingQuantity} ${unitLabel}) أقل من الكمية المطلوب ردها (${quantity})`,
        400
      );
    }

    const reference = generateReference('CST-RT');
    const [tx] = await CustodyTransaction.create(
      [
        {
          reference,
          distributorId: targetDistributorId,
          assistanceType: donationType.key,
          unitType,
          unitLabel,
          type: 'CUSTODY_RETURN',
          amount: Number((amount || 0).toFixed(2)),
          quantity: Number((quantity || 0).toFixed(2)),
          reason: (payload.reason || 'رد فائض العهدة').trim(),
          idempotencyKey: payload.idempotencyKey || undefined,
          createdBy: actorUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'CUSTODY_RETURN',
          amount: tx.amount,
          quantity: tx.quantity,
          unitType,
          unitLabel,
          assistanceType: donationType.key,
          distributorId: targetDistributorId,
          custodyTransactionId: tx._id,
          relatedReference: reference,
          description:
            unitType === 'in_kind'
              ? `رد فائض عهدة عينية (${tx.quantity} ${unitLabel})`
              : `رد فائض عهدة مالية (${tx.amount} ج.م)`,
          reason: tx.reason,
          createdBy: actorUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: actorUser.id,
        userRole: actorUser.role,
        action: 'CUSTODY_RETURNED',
        entityType: 'CustodyTransaction',
        entityId: tx._id,
        newValues: {
          reference,
          distributorId: String(targetDistributorId),
          assistanceType: donationType.key,
          unitType,
          amount: tx.amount,
          quantity: tx.quantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return tx;
  });
}

async function recordApprovedAdjustment(payload, adminUser, meta = {}) {
  const direction = payload.direction === 'credit' ? 'credit' : 'debit';
  if (!payload.reason || !String(payload.reason).trim()) {
    throw new AppError('سبب التسوية المالية المعتمدة مطلوب', 400);
  }

  return withMongoTransaction(async (session) => {
    const donationType = await DonationType.findOne({ key: payload.assistanceType }).session(session);
    if (!donationType) throw new AppError('نوع المساعدة غير موجود', 404);

    const unitType = donationType.unitType === 'in_kind' ? 'in_kind' : 'cash';
    const unitLabel = donationType.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م');
    const amount = unitType === 'cash' ? Number(payload.amount) : Number(payload.amount || 0);
    const quantity = unitType === 'in_kind' ? Number(payload.quantity || payload.amount) : 0;

    if (unitType === 'cash' && (!Number.isFinite(amount) || amount <= 0)) {
      throw new AppError('مبلغ التسوية يجب أن يكون أكبر من صفر', 400);
    }
    if (unitType === 'in_kind' && (!Number.isFinite(quantity) || quantity <= 0)) {
      throw new AppError('كمية التسوية يجب أن تكون أكبر من صفر', 400);
    }

    if (direction === 'debit') {
      const custody = await getDistributorCustodySummary(
        payload.distributorId,
        { assistanceType: donationType.key, unitType },
        session
      );
      if (unitType === 'cash' && custody.closingBalance + 0.0001 < amount) {
        throw new AppError('رصيد العهدة غير كافٍ لخصم التسوية', 400);
      }
      if (unitType === 'in_kind' && custody.closingQuantity + 0.0001 < quantity) {
        throw new AppError('رصيد العهدة العينية غير كافٍ لخصم التسوية', 400);
      }
    }

    const signedAmount = direction === 'credit' ? amount : -amount;
    const signedQuantity = direction === 'credit' ? quantity : -quantity;
    const reference = generateReference('CST-ADJ');
    const [tx] = await CustodyTransaction.create(
      [
        {
          reference,
          distributorId: payload.distributorId,
          assistanceType: donationType.key,
          unitType,
          unitLabel,
          type: 'APPROVED_ADJUSTMENT',
          amount: Number((amount || 0).toFixed(2)),
          quantity: Number((quantity || 0).toFixed(2)),
          reason: `[${direction}] ${String(payload.reason).trim()}`,
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'APPROVED_ADJUSTMENT',
          amount: Number((signedAmount || 0).toFixed(2)),
          quantity: Number((signedQuantity || 0).toFixed(2)),
          unitType,
          unitLabel,
          assistanceType: donationType.key,
          distributorId: payload.distributorId,
          custodyTransactionId: tx._id,
          relatedReference: reference,
          description: `تسوية مالية معتمدة (${direction})`,
          reason: String(payload.reason).trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'FINANCIAL_ADJUSTMENT_APPROVED',
        entityType: 'CustodyTransaction',
        entityId: tx._id,
        newValues: {
          reference,
          direction,
          amount: tx.amount,
          quantity: tx.quantity,
          assistanceType: donationType.key,
          reason: payload.reason,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return tx;
  });
}

async function reverseCompletedDisbursement(disbursementId, reason, adminUser, meta = {}) {
  if (!reason || !String(reason).trim()) {
    throw new AppError('سبب القيد العكسي مطلوب', 400);
  }

  return withMongoTransaction(async (session) => {
    const dsb = await Disbursement.findById(disbursementId).session(session);
    if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404);
    if (dsb.status !== 'COMPLETED') {
      throw new AppError('لا يمكن عكس إلا عمليات الصرف المكتملة فقط', 400);
    }

    dsb.status = 'REVERSED';
    dsb.reversedAt = new Date();
    dsb.reversedBy = adminUser.id;
    dsb.reversalReason = String(reason).trim();
    await dsb.save({ session });

    await Allocation.updateOne(
      { _id: dsb.allocationId },
      {
        $inc: {
          distributedAmount: -(dsb.amount || 0),
          distributedQuantity: -(dsb.quantity || 0),
        },
        $set: { status: 'ASSIGNED' },
      },
      { session }
    );

    await AssignmentItem.updateOne(
      { _id: dsb.assignmentItemId },
      {
        $inc: {
          distributedAmount: -(dsb.amount || 0),
          distributedQuantity: -(dsb.quantity || 0),
        },
        $set: { status: 'assigned' },
      },
      { session }
    );

    await Assignment.updateOne(
      { _id: dsb.assignmentId },
      { $set: { status: 'partially_completed' } },
      { session }
    );

    const revRef = generateReference('REV');
    const [tx] = await CustodyTransaction.create(
      [
        {
          reference: revRef,
          distributorId: dsb.distributorId,
          legacyCampaignId: dsb.legacyCampaignId || null,
          legacyCampaignName: dsb.legacyCampaignName || undefined,
          assignmentId: dsb.assignmentId,
          assistanceType: dsb.assistanceType,
          unitType: dsb.unitType || 'cash',
          unitLabel: dsb.unitLabel || 'ج.م',
          type: 'TRANSACTION_REVERSAL',
          amount: dsb.amount || 0,
          quantity: dsb.quantity || 0,
          reason: String(reason).trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'TRANSACTION_REVERSAL',
          amount: dsb.amount || 0,
          quantity: dsb.quantity || 0,
          unitType: dsb.unitType || 'cash',
          unitLabel: dsb.unitLabel || 'ج.م',
          assistanceType: dsb.assistanceType,
          legacyCampaignId: dsb.legacyCampaignId || null,
          legacyCampaignName: dsb.legacyCampaignName || undefined,
          allocationId: dsb.allocationId,
          assignmentId: dsb.assignmentId,
          beneficiaryId: dsb.beneficiaryId,
          distributorId: dsb.distributorId,
          disbursementId: dsb._id,
          custodyTransactionId: tx._id,
          sourceBreakdown: dsb.sourceBreakdown,
          relatedReference: dsb.reference,
          description: `قيد عكسي لعملية الصرف ${dsb.reference}`,
          reason: String(reason).trim(),
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'DISBURSEMENT_REVERSED',
        entityType: 'Disbursement',
        entityId: dsb._id,
        previousValues: { status: 'COMPLETED' },
        newValues: {
          status: 'REVERSED',
          reversalReason: dsb.reversalReason,
          amount: dsb.amount,
          quantity: dsb.quantity,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return dsb;
  });
}

async function listDistributorReconciliation(filters = {}) {
  const distributors = await User.find({ role: 'distributor' })
    .select('_id code name phone email status governorate')
    .sort({ code: 1 })
    .lean();

  const items = [];
  for (const dist of distributors) {
    const summary = await getDistributorCustodySummary(dist._id, filters);
    items.push({
      distributorId: String(dist._id),
      distributorCode: dist.code,
      distributorName: dist.name,
      status: dist.status,
      governorate: dist.governorate || '',
      ...summary,
    });
  }
  return items;
}

module.exports = {
  getDistributorCustodySummary,
  getAssistanceCustodyPool,
  transferCustody,
  returnCustody,
  recordApprovedAdjustment,
  reverseCompletedDisbursement,
  listDistributorReconciliation,
};
