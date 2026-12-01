const mongoose = require('mongoose');
const {
  DonationType,
  Donation,
  Allocation,
  FinancialLedger,
} = require('../models');
const { generateReference } = require('../utils/crypto');
const { parsePagination, buildPaginationMeta } = require('../utils/pagination');
const { withMongoTransaction } = require('../utils/transactions');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const { getDonationTypeFallbackLabelAr, isAdminRole } = require('../constants/amana');

async function listDonationTypes(includeInactive = false) {
  const filter = includeInactive ? {} : { isActive: true };
  return DonationType.find(filter).sort({ sortOrder: 1, nameAr: 1 }).lean();
}

async function createDonationType(payload, adminUser, meta = {}) {
  const key = String(payload.key || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!key || !/^[a-z0-9_]+$/.test(key)) {
    throw new AppError('مفتاح نوع التبرع يجب أن يتكون من أحرف إنجليزية وأرقام وشرطة سفلية فقط', 400);
  }
  const exists = await DonationType.exists({ key });
  if (exists) throw new AppError('نوع التبرع موجود مسبقاً', 409);

  const unitType = payload.unitType === 'in_kind' ? 'in_kind' : 'cash';
  const unitLabelAr = (payload.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م')).trim();
  const unitLabelEn = (payload.unitLabelEn || (unitType === 'in_kind' ? 'Unit' : 'EGP')).trim();

  const created = await DonationType.create({
    key,
    nameAr: payload.nameAr.trim(),
    nameEn: (payload.nameEn || '').trim(),
    description: (payload.description || '').trim(),
    restrictedByDefault: payload.restrictedByDefault !== false,
    unitType,
    unitLabelAr,
    unitLabelEn,
    isActive: true,
    sortOrder: Number(payload.sortOrder || 50),
    createdBy: adminUser.id,
  });

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'DONATION_TYPE_CREATED',
    entityType: 'DonationType',
    entityId: created._id,
    newValues: {
      key,
      nameAr: created.nameAr,
      restrictedByDefault: created.restrictedByDefault,
      unitType: created.unitType,
      unitLabelAr: created.unitLabelAr,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return created;
}

async function updateDonationType(id, updates, adminUser, meta = {}) {
  const doc = await DonationType.findById(id);
  if (!doc) throw new AppError('نوع التبرع غير موجود', 404);

  const prev = {
    nameAr: doc.nameAr,
    isActive: doc.isActive,
    restrictedByDefault: doc.restrictedByDefault,
    unitType: doc.unitType,
    unitLabelAr: doc.unitLabelAr,
  };
  if (updates.nameAr !== undefined) doc.nameAr = String(updates.nameAr).trim();
  if (updates.nameEn !== undefined) doc.nameEn = String(updates.nameEn).trim();
  if (updates.description !== undefined) doc.description = String(updates.description).trim();
  if (updates.restrictedByDefault !== undefined) doc.restrictedByDefault = Boolean(updates.restrictedByDefault);
  if (updates.isActive !== undefined) doc.isActive = Boolean(updates.isActive);
  if (updates.sortOrder !== undefined) doc.sortOrder = Number(updates.sortOrder);
  if (updates.unitLabelAr !== undefined) doc.unitLabelAr = String(updates.unitLabelAr).trim();
  if (updates.unitLabelEn !== undefined) doc.unitLabelEn = String(updates.unitLabelEn).trim();
  await doc.save();

  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'DONATION_TYPE_UPDATED',
    entityType: 'DonationType',
    entityId: doc._id,
    previousValues: prev,
    newValues: {
      nameAr: doc.nameAr,
      isActive: doc.isActive,
      restrictedByDefault: doc.restrictedByDefault,
      unitLabelAr: doc.unitLabelAr,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return doc;
}

async function deleteDonationType(id, adminUser, meta = {}) {
  const doc = await DonationType.findById(id);
  if (!doc) throw new AppError('نوع التبرع غير موجود', 404);

  const [usedInDonations, usedInLedger] = await Promise.all([
    Donation.exists({ donationTypeKey: doc.key }),
    FinancialLedger.exists({ assistanceType: doc.key }),
  ]);

  if (usedInDonations || usedInLedger) {
    throw new AppError('لا يمكن حذف نوع تبرع مستخدم في سجلات مالية. يمكنك إلغاء تفعيله بدلاً من ذلك.', 409);
  }

  await doc.deleteOne();
  await recordAuditLog({
    userId: adminUser.id,
    userRole: adminUser.role,
    action: 'DONATION_TYPE_DELETED',
    entityType: 'DonationType',
    entityId: id,
    previousValues: { key: doc.key, nameAr: doc.nameAr },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });
  return { deleted: true };
}

async function getDonationRemainingUsageMap(donationIds = null, session = null) {
  const matchStage = { status: { $ne: 'CANCELLED' } };
  if (Array.isArray(donationIds) && donationIds.length > 0) {
    matchStage['sourceBreakdown.donationId'] = { $in: donationIds };
  }

  const pipeline = [
    { $match: matchStage },
    { $unwind: '$sourceBreakdown' },
    ...(Array.isArray(donationIds) && donationIds.length > 0
      ? [{ $match: { 'sourceBreakdown.donationId': { $in: donationIds } } }]
      : []),
    {
      $group: {
        _id: '$sourceBreakdown.donationId',
        allocatedAmount: { $sum: '$sourceBreakdown.amount' },
        allocatedQuantity: { $sum: { $ifNull: ['$sourceBreakdown.quantity', 0] } },
      },
    },
  ];

  const rows = session
    ? await Allocation.aggregate(pipeline).session(session)
    : await Allocation.aggregate(pipeline);

  const map = {};
  for (const r of rows) {
    map[String(r._id)] = {
      allocatedAmount: Number((r.allocatedAmount || 0).toFixed(2)),
      allocatedQuantity: Number((r.allocatedQuantity || 0).toFixed(2)),
    };
  }
  return map;
}

async function createDonation(payload, files, adminUser, meta = {}) {
  const donationType = await DonationType.findOne({ key: payload.donationTypeKey, isActive: true });
  if (!donationType) {
    throw new AppError('نوع التبرع المختار غير موجود أو غير مفعل', 400);
  }

  const unitType = donationType.unitType === 'in_kind' ? 'in_kind' : 'cash';
  const amount = unitType === 'cash' ? Number(payload.amount) : Number(payload.amount || 0);
  const quantity = unitType === 'in_kind' ? Number(payload.quantity) : 0;

  if (unitType === 'cash' && (!Number.isFinite(amount) || amount <= 0)) {
    throw new AppError('مبلغ التبرع النقدي يجب أن يكون أكبر من صفر', 400);
  }
  if (unitType === 'in_kind' && (!Number.isFinite(quantity) || quantity <= 0)) {
    throw new AppError('كمية التبرع العيني يجب أن تكون أكبر من صفر', 400);
  }

  return withMongoTransaction(async (session) => {
    const reference = payload.reference?.trim() || generateReference('DON');
    const supportingDocuments = (files || []).map((f) => ({
      filename: f.filename,
      originalName: f.originalname,
      mimeType: f.mimetype,
      size: f.size,
    }));

    const unitLabel = (payload.unitLabel || donationType.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م')).trim();

    const [donation] = await Donation.create(
      [
        {
          reference,
          amount: Number((amount || 0).toFixed(2)),
          quantity: Number((quantity || 0).toFixed(2)),
          unitType,
          unitLabel,
          currency: 'EGP',
          donationTypeKey: donationType.key,
          donationTypeId: donationType._id,
          donorName: (payload.donorName || 'فاعل خير').trim(),
          donorPhone: (payload.donorPhone || '').trim(),
          donationDate: payload.donationDate ? new Date(payload.donationDate) : new Date(),
          paymentMethod: (payload.paymentMethod || (unitType === 'in_kind' ? 'in_kind_delivery' : 'cash')).trim(),
          restrictionsNote: (payload.restrictionsNote || '').trim(),
          description: (payload.description || '').trim(),
          supportingDocuments,
          status: 'completed',
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await FinancialLedger.create(
      [
        {
          reference: generateReference('LDG'),
          type: 'DONATION_RECEIVED',
          amount: donation.amount,
          quantity: donation.quantity,
          unitType: donation.unitType,
          unitLabel: donation.unitLabel,
          assistanceType: donationType.key,
          donationId: donation._id,
          relatedReference: reference,
          description:
            unitType === 'in_kind'
              ? `استلام تبرع عيني (${donation.quantity} ${unitLabel}) - ${donationType.nameAr} من ${donation.donorName}`
              : `استلام تبرع ${donationType.nameAr} بمبلغ ${donation.amount} ج.م من ${donation.donorName}`,
          createdBy: adminUser.id,
        },
      ],
      { session }
    );

    await recordAuditLog(
      {
        userId: adminUser.id,
        userRole: adminUser.role,
        action: 'DONATION_REGISTERED',
        entityType: 'Donation',
        entityId: donation._id,
        newValues: {
          reference,
          amount: donation.amount,
          quantity: donation.quantity,
          unitType: donation.unitType,
          donationTypeKey: donationType.key,
          donorName: donation.donorName,
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
      session
    );

    return donation;
  });
}

async function listDonations(queryParams = {}) {
  const { page, limit, skip } = parsePagination(queryParams, { defaultLimit: 20, maxLimit: 100 });
  const filter = {};
  if (queryParams.donationTypeKey) filter.donationTypeKey = queryParams.donationTypeKey;
  if (queryParams.status) filter.status = queryParams.status;
  if (queryParams.unitType) filter.unitType = queryParams.unitType;

  const [total, donations, types] = await Promise.all([
    Donation.countDocuments(filter),
    Donation.find(filter).sort({ donationDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
    DonationType.find().lean(),
  ]);

  const typeMap = Object.fromEntries(types.map((t) => [t.key, t]));
  const ids = donations.map((d) => d._id);
  const usageMap = await getDonationRemainingUsageMap(ids);

  const items = donations.map((d) => {
    const usage = usageMap[String(d._id)] || { allocatedAmount: 0, allocatedQuantity: 0 };
    const unitType = d.unitType || typeMap[d.donationTypeKey]?.unitType || 'cash';
    const availableAmount =
      d.status === 'reversed' ? 0 : Number(Math.max(0, (d.amount || 0) - usage.allocatedAmount).toFixed(2));
    const availableQuantity =
      d.status === 'reversed' ? 0 : Number(Math.max(0, (d.quantity || 0) - usage.allocatedQuantity).toFixed(2));

    return {
      ...d,
      id: String(d._id),
      unitType,
      unitLabel: d.unitLabel || typeMap[d.donationTypeKey]?.unitLabelAr || (unitType === 'in_kind' ? 'وحدة' : 'ج.م'),
      donationTypeNameAr: typeMap[d.donationTypeKey]?.nameAr || getDonationTypeFallbackLabelAr(d.donationTypeKey),
      allocatedAmount: usage.allocatedAmount,
      allocatedQuantity: usage.allocatedQuantity,
      availableAmount,
      availableQuantity,
    };
  });

  return { items, pagination: buildPaginationMeta(page, limit, total) };
}

/**
 * Authoritative balance calculator per donation type directly from Donation + Allocation + FinancialLedger.
 */
async function getDonationBalancesByType({ assistanceType = null, from = null, to = null, session = null } = {}) {
  const dateFilter = {};
  if (from || to) {
    dateFilter.createdAt = {};
    if (from) dateFilter.createdAt.$gte = new Date(from);
    if (to) {
      const end = new Date(to);
      if (String(to).length <= 10) end.setUTCHours(23, 59, 59, 999);
      dateFilter.createdAt.$lte = end;
    }
  }
  const donDateFilter = {};
  if (from || to) {
    donDateFilter.donationDate = {};
    if (from) donDateFilter.donationDate.$gte = new Date(from);
    if (to) {
      const end = new Date(to);
      if (String(to).length <= 10) end.setUTCHours(23, 59, 59, 999);
      donDateFilter.donationDate.$lte = end;
    }
  }

  const runAgg = (Model, pipeline) => (session ? Model.aggregate(pipeline).session(session) : Model.aggregate(pipeline));

  const donTypeFilter = assistanceType ? { donationTypeKey: assistanceType } : {};
  const ledgerTypeFilter = assistanceType ? { assistanceType } : {};

  const [donationTypes, donAgg, allocBySourceAgg, allocLegacyAgg, ledgerAgg] = await Promise.all([
    DonationType.find(assistanceType ? { key: assistanceType } : {}).sort({ sortOrder: 1, nameAr: 1 }).lean(),
    runAgg(Donation, [
      { $match: { status: 'completed', ...donTypeFilter, ...donDateFilter } },
      {
        $group: {
          _id: '$donationTypeKey',
          totalAmount: { $sum: '$amount' },
          totalQuantity: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    runAgg(Allocation, [
      {
        $match: {
          status: { $ne: 'CANCELLED' },
          'sourceBreakdown.0': { $exists: true },
          ...dateFilter,
        },
      },
      { $unwind: '$sourceBreakdown' },
      ...(assistanceType ? [{ $match: { 'sourceBreakdown.assistanceType': assistanceType } }] : []),
      {
        $group: {
          _id: '$sourceBreakdown.assistanceType',
          allocatedAmount: { $sum: '$sourceBreakdown.amount' },
          allocatedQuantity: { $sum: { $ifNull: ['$sourceBreakdown.quantity', 0] } },
        },
      },
    ]),
    runAgg(Allocation, [
      {
        $match: {
          status: { $ne: 'CANCELLED' },
          'sourceBreakdown.0': { $exists: false },
          ...ledgerTypeFilter,
          ...dateFilter,
        },
      },
      {
        $group: {
          _id: '$assistanceType',
          allocatedAmount: { $sum: '$allocatedAmount' },
          allocatedQuantity: { $sum: { $ifNull: ['$allocatedQuantity', 0] } },
        },
      },
    ]),
    runAgg(FinancialLedger, [
      {
        $match: {
          type: {
            $in: [
              'CUSTODY_TRANSFER',
              'BENEFICIARY_DISBURSEMENT',
              'CUSTODY_RETURN',
              'TRANSACTION_REVERSAL',
              'APPROVED_ADJUSTMENT',
            ],
          },
          ...ledgerTypeFilter,
          ...dateFilter,
        },
      },
      {
        $group: {
          _id: { assistanceType: '$assistanceType', type: '$type' },
          totalAmount: { $sum: '$amount' },
          totalQuantity: { $sum: { $ifNull: ['$quantity', 0] } },
        },
      },
    ]),
  ]);

  const map = new Map();
  const typeMetaMap = Object.fromEntries(donationTypes.map((t) => [t.key, t]));

  const ensure = (key) => {
    if (!map.has(key)) {
      const meta = typeMetaMap[key];
      map.set(key, {
        assistanceType: key,
        labelAr: meta?.nameAr || getDonationTypeFallbackLabelAr(key),
        labelEn: meta?.nameEn || key,
        unitType: meta?.unitType || 'cash',
        unitLabelAr: meta?.unitLabelAr || (meta?.unitType === 'in_kind' ? 'وحدة' : 'ج.م'),
        restrictedByDefault: meta ? Boolean(meta.restrictedByDefault) : true,
        isActive: meta ? Boolean(meta.isActive) : true,
        donationsCount: 0,
        totalReceived: 0,
        totalReceivedQty: 0,
        totalAllocated: 0,
        totalAllocatedQty: 0,
        totalTransferred: 0,
        totalTransferredQty: 0,
        totalReturned: 0,
        totalReturnedQty: 0,
        grossDisbursed: 0,
        grossDisbursedQty: 0,
        totalReversed: 0,
        totalReversedQty: 0,
        totalAdjustments: 0,
        totalAdjustmentsQty: 0,
      });
    }
    return map.get(key);
  };

  for (const dt of donationTypes) {
    ensure(dt.key);
  }
  for (const d of donAgg) {
    const row = ensure(d._id);
    row.donationsCount = d.count;
    row.totalReceived = Number((d.totalAmount || 0).toFixed(2));
    row.totalReceivedQty = Number((d.totalQuantity || 0).toFixed(2));
  }
  for (const a of [...allocBySourceAgg, ...allocLegacyAgg]) {
    if (!a._id) continue;
    const row = ensure(a._id);
    row.totalAllocated = Number((row.totalAllocated + (a.allocatedAmount || 0)).toFixed(2));
    row.totalAllocatedQty = Number((row.totalAllocatedQty + (a.allocatedQuantity || 0)).toFixed(2));
  }
  for (const l of ledgerAgg) {
    const k = l._id.assistanceType || 'other_donations';
    if (assistanceType && k !== assistanceType) continue;
    const row = ensure(k);
    const t = l._id.type;
    if (t === 'CUSTODY_TRANSFER') {
      row.totalTransferred += l.totalAmount || 0;
      row.totalTransferredQty += l.totalQuantity || 0;
    } else if (t === 'CUSTODY_RETURN') {
      row.totalReturned += l.totalAmount || 0;
      row.totalReturnedQty += l.totalQuantity || 0;
    } else if (t === 'BENEFICIARY_DISBURSEMENT') {
      row.grossDisbursed += l.totalAmount || 0;
      row.grossDisbursedQty += l.totalQuantity || 0;
    } else if (t === 'TRANSACTION_REVERSAL') {
      row.totalReversed += l.totalAmount || 0;
      row.totalReversedQty += l.totalQuantity || 0;
    } else if (t === 'APPROVED_ADJUSTMENT') {
      row.totalAdjustments += l.totalAmount || 0;
      row.totalAdjustmentsQty += l.totalQuantity || 0;
    }
  }

  return Array.from(map.values()).map((r) => {
    const totalActuallyDistributed = Number((r.grossDisbursed - r.totalReversed).toFixed(2));
    const totalActuallyDistributedQty = Number((r.grossDisbursedQty - r.totalReversedQty).toFixed(2));
    const heldByDistributors = Number(
      (r.totalTransferred - r.grossDisbursed - r.totalReturned + r.totalReversed + r.totalAdjustments).toFixed(2)
    );
    const heldByDistributorsQty = Number(
      (r.totalTransferredQty - r.grossDisbursedQty - r.totalReturnedQty + r.totalReversedQty + r.totalAdjustmentsQty).toFixed(2)
    );
    const availableToAllocate = Number(Math.max(0, r.totalReceived - r.totalAllocated).toFixed(2));
    const availableToAllocateQty = Number(Math.max(0, r.totalReceivedQty - r.totalAllocatedQty).toFixed(2));
    const remainingBalance = Number((r.totalReceived - totalActuallyDistributed).toFixed(2));
    const remainingBalanceQty = Number((r.totalReceivedQty - totalActuallyDistributedQty).toFixed(2));

    return {
      ...r,
      totalTransferred: Number(r.totalTransferred.toFixed(2)),
      totalTransferredQty: Number(r.totalTransferredQty.toFixed(2)),
      totalReturned: Number(r.totalReturned.toFixed(2)),
      totalReturnedQty: Number(r.totalReturnedQty.toFixed(2)),
      totalActuallyDistributed,
      totalActuallyDistributedQty,
      heldByDistributors,
      heldByDistributorsQty,
      availableToAllocate,
      availableToAllocateQty,
      availableBalance: r.unitType === 'in_kind' ? availableToAllocateQty : availableToAllocate,
      remainingBalance,
      remainingBalanceQty,
    };
  });
}

module.exports = {
  listDonationTypes,
  createDonationType,
  updateDonationType,
  deleteDonationType,
  getDonationRemainingUsageMap,
  createDonation,
  listDonations,
  getDonationBalancesByType,
};
