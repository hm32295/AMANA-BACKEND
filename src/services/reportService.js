const mongoose = require('mongoose');
const {
  Beneficiary,
  Allocation,
  Assignment,
  AssignmentItem,
  DeliveryAttempt,
  Disbursement,
  Donation,
  DonationType,
  Family,
  FinancialLedger,
  User,
} = require('../models');
const { getDonationTypeFallbackLabelAr } = require('../constants/amana');
const { maskPhone } = require('../utils/crypto');
const { parsePagination, buildPaginationMeta } = require('../utils/pagination');
const { buildArabicTokenRegexes } = require('../utils/arabicSearch');
const { AppError } = require('../utils/errors');
const { getDistributorCustodySummary } = require('./custodyLedgerService');
const { getDonationBalancesByType } = require('./donationService');

function buildDateFilter(from, to, field = 'createdAt') {
  if (!from && !to) return {};
  const range = {};
  if (from) range.$gte = new Date(from);
  if (to) {
    const end = new Date(to);
    if (String(to).length <= 10) end.setUTCHours(23, 59, 59, 999);
    range.$lte = end;
  }
  return { [field]: range };
}

async function getDonationTypeLabelMap() {
  const types = await DonationType.find().lean();
  const map = {};
  for (const t of types) map[t.key] = t;
  return map;
}

async function getDashboardOverview(queryParams = {}) {
  const dateFilter = buildDateFilter(queryParams.from, queryParams.to, 'createdAt');
  const labelMap = await getDonationTypeLabelMap();

  const [
    ledgerAgg,
    donationsByType,
    distByType,
    distByGovernorate,
    monthlyTimeline,
    familyCount,
    beneficiaryCounts,
    activeDistributors,
    assignmentsCount,
    disbursementCounts,
    failedAttemptsCount,
    allocAgg,
    donationBalances,
  ] = await Promise.all([
    FinancialLedger.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: '$type',
          total: { $sum: '$amount' },
          totalQty: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    Donation.aggregate([
      { $match: { status: 'completed', ...buildDateFilter(queryParams.from, queryParams.to, 'donationDate') } },
      {
        $group: {
          _id: '$donationTypeKey',
          total: { $sum: '$amount' },
          totalQty: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    Disbursement.aggregate([
      { $match: { status: 'COMPLETED', ...dateFilter } },
      {
        $group: {
          _id: '$assistanceType',
          total: { $sum: '$amount' },
          totalQty: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    Disbursement.aggregate([
      { $match: { status: 'COMPLETED', ...dateFilter } },
      {
        $lookup: {
          from: 'beneficiaries',
          localField: 'beneficiaryId',
          foreignField: '_id',
          as: 'beneficiary',
        },
      },
      { $unwind: '$beneficiary' },
      {
        $group: {
          _id: '$beneficiary.governorate',
          total: { $sum: '$amount' },
          totalQty: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
    FinancialLedger.aggregate([
      {
        $match: {
          type: { $in: ['DONATION_RECEIVED', 'BENEFICIARY_DISBURSEMENT'] },
          ...dateFilter,
        },
      },
      {
        $group: {
          _id: {
            month: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
            type: '$type',
          },
          total: { $sum: '$amount' },
        },
      },
      { $sort: { '_id.month': 1 } },
    ]),
    Family.countDocuments(),
    Beneficiary.aggregate([{ $group: { _id: '$eligibilityStatus', count: { $sum: 1 } } }]),
    User.countDocuments({ role: 'distributor', status: 'active' }),
    Assignment.countDocuments({ status: { $in: ['assigned', 'in_progress', 'partially_completed'] } }),
    Disbursement.aggregate([
      { $match: dateFilter },
      { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]),
    DeliveryAttempt.countDocuments({ status: 'FAILED', ...dateFilter }),
    Allocation.aggregate([
      { $match: { status: { $ne: 'CANCELLED' }, ...dateFilter } },
      {
        $group: {
          _id: null,
          total: { $sum: '$allocatedAmount' },
          totalQty: { $sum: { $ifNull: ['$allocatedQuantity', 0] } },
        },
      },
    ]),
    getDonationBalancesByType({ from: queryParams.from, to: queryParams.to }),
  ]);

  const byLedgerType = Object.fromEntries(ledgerAgg.map((r) => [r._id, r.total || 0]));
  const totalDonations = Number((byLedgerType.DONATION_RECEIVED || 0).toFixed(2));
  const totalAllocated = Number((allocAgg[0]?.total || 0).toFixed(2));
  const totalCustodyTransferred = Number((byLedgerType.CUSTODY_TRANSFER || 0).toFixed(2));
  const grossDisbursed = Number((byLedgerType.BENEFICIARY_DISBURSEMENT || 0).toFixed(2));
  const totalReturned = Number((byLedgerType.CUSTODY_RETURN || 0).toFixed(2));
  const totalReversed = Number((byLedgerType.TRANSACTION_REVERSAL || 0).toFixed(2));
  const totalAdjustments = Number((byLedgerType.APPROVED_ADJUSTMENT || 0).toFixed(2));

  const netDistributed = Number((grossDisbursed - totalReversed).toFixed(2));
  const heldByDistributors = Number(
    (totalCustodyTransferred - grossDisbursed - totalReturned + totalReversed + totalAdjustments).toFixed(2)
  );
  const availableForAllocation = Number((totalDonations - totalAllocated).toFixed(2));
  const remainingUnspentDonations = Number((totalDonations - netDistributed - heldByDistributors).toFixed(2));

  const byDonTypeMap = Object.fromEntries(donationsByType.map((r) => [r._id, r.total]));
  const totalZakat = Number(((byDonTypeMap.zakat_al_mal || 0) + (byDonTypeMap.zakat_al_fitr || 0)).toFixed(2));
  const totalKaffarah = Number((byDonTypeMap.kaffarah || 0).toFixed(2));
  const totalSadaqah = Number((byDonTypeMap.general_sadaqah || 0).toFixed(2));

  const benByStatus = Object.fromEntries(beneficiaryCounts.map((r) => [r._id, r.count]));
  const dsbByStatus = Object.fromEntries(disbursementCounts.map((r) => [r._id, r.count]));

  return {
    financialSummary: {
      totalDonations,
      totalZakat,
      totalKaffarah,
      totalSadaqah,
      totalAllocated,
      totalCustodyTransferred,
      netDistributed,
      totalReturned,
      heldByDistributors,
      availableForAllocation,
      remainingUnspentDonations,
      totalReversed,
      totalAdjustments,
      reconciliationBalanced:
        Math.abs(totalDonations - (netDistributed + heldByDistributors + remainingUnspentDonations)) < 0.05,
    },
    operationalSummary: {
      totalFamilies: familyCount,
      totalBeneficiaries: Object.values(benByStatus).reduce((s, c) => s + c, 0),
      approvedBeneficiaries: benByStatus.APPROVED || 0,
      pendingBeneficiaries: benByStatus.PENDING_REVIEW || 0,
      suspendedBeneficiaries: benByStatus.SUSPENDED || 0,
      activeDistributors,
      activeAssignments: assignmentsCount,
      completedDistributions: dsbByStatus.COMPLETED || 0,
      pendingDistributions: (dsbByStatus.PENDING || 0) + (dsbByStatus.IN_PROGRESS || 0),
      failedDeliveryAttempts: failedAttemptsCount,
      awaitingApproval: dsbByStatus.REQUIRES_APPROVAL || 0,
    },
    donationBalancesByType: donationBalances,
    analytics: {
      donationsByType: donationsByType.map((r) => ({
        assistanceType: r._id,
        labelAr: labelMap[r._id]?.nameAr || getDonationTypeFallbackLabelAr(r._id),
        unitType: labelMap[r._id]?.unitType || 'cash',
        unitLabelAr: labelMap[r._id]?.unitLabelAr || 'ج.م',
        total: Number((r.total || 0).toFixed(2)),
        totalQty: Number((r.totalQty || 0).toFixed(2)),
        count: r.count,
      })),
      distributionByType: distByType.map((r) => ({
        assistanceType: r._id,
        labelAr: labelMap[r._id]?.nameAr || getDonationTypeFallbackLabelAr(r._id),
        unitType: labelMap[r._id]?.unitType || 'cash',
        unitLabelAr: labelMap[r._id]?.unitLabelAr || 'ج.م',
        total: Number((r.total || 0).toFixed(2)),
        totalQty: Number((r.totalQty || 0).toFixed(2)),
        count: r.count,
      })),
      distributionByGovernorate: distByGovernorate.map((r) => ({
        governorate: r._id || 'غير محدد',
        total: Number((r.total || 0).toFixed(2)),
        totalQty: Number((r.totalQty || 0).toFixed(2)),
        count: r.count,
      })),
      monthlyTimeline,
    },
  };
}

async function queryDetailedDistributions(queryParams = {}, currentUser = null) {
  const { page, limit, skip, sortSpec } = parsePagination(queryParams, {
    defaultLimit: 20,
    maxLimit: 100,
    allowedSortFields: ['createdAt', 'handoverConfirmedAt', 'amount', 'quantity', 'status'],
    defaultSortBy: 'createdAt',
  });

  const filter = {};
  if (currentUser && currentUser.role === 'distributor') {
    filter.distributorId = new mongoose.Types.ObjectId(currentUser.id);
  } else if (queryParams.distributorId) {
    filter.distributorId = new mongoose.Types.ObjectId(queryParams.distributorId);
  }
  if (queryParams.assistanceType) {
    filter.assistanceType = String(queryParams.assistanceType);
  }
  if (queryParams.assignmentId) {
    filter.assignmentId = new mongoose.Types.ObjectId(queryParams.assignmentId);
  }
  if (queryParams.beneficiaryId) {
    filter.beneficiaryId = new mongoose.Types.ObjectId(queryParams.beneficiaryId);
  }
  if (queryParams.status) {
    filter.status = String(queryParams.status).toUpperCase();
  }
  Object.assign(filter, buildDateFilter(queryParams.from, queryParams.to, 'createdAt'));

  if (queryParams.q) {
    const tokenRegexes = buildArabicTokenRegexes(queryParams.q);
    if (tokenRegexes.length > 0) {
      const matchingBens = await Beneficiary.find({
        $and: tokenRegexes.map((rx) => ({ $or: [{ fullName: rx }, { fullNameNormalized: rx }, { beneficiaryCode: rx }] })),
      })
        .select('_id')
        .limit(200)
        .lean();
      const benIds = matchingBens.map((b) => b._id);
      filter.$or = [
        { reference: { $regex: queryParams.q, $options: 'i' } },
        ...(benIds.length > 0 ? [{ beneficiaryId: { $in: benIds } }] : []),
      ];
    }
  }

  const labelMap = await getDonationTypeLabelMap();

  const [total, docs, totalsAgg] = await Promise.all([
    Disbursement.countDocuments(filter),
    Disbursement.find(filter)
      .populate('beneficiaryId', 'beneficiaryCode fullName')
      .populate('familyId', 'familyCode headName')
      .populate('distributorId', 'code name')
      .populate('assignmentId', 'reference')
      .populate('allocationId', 'reference allocatedAmount allocatedQuantity')
      .populate('receiptId', 'receiptNumber issuedAt')
      .sort(sortSpec)
      .skip(skip)
      .limit(limit)
      .lean(),
    Disbursement.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$status',
          amount: { $sum: '$amount' },
          quantity: { $sum: { $ifNull: ['$quantity', 0] } },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const items = docs.map((d) => ({
    id: String(d._id),
    reference: d.reference,
    date: d.handoverConfirmedAt || d.createdAt,
    beneficiaryId: String(d.beneficiaryId?._id || d.beneficiaryId),
    beneficiaryName: d.beneficiaryId?.fullName || '',
    beneficiaryCode: currentUser?.role === 'distributor' ? undefined : d.beneficiaryId?.beneficiaryCode,
    familyCode: currentUser?.role === 'distributor' ? undefined : d.familyId?.familyCode,
    familyHeadName: d.familyId?.headName || '',
    distributorId: String(d.distributorId?._id || d.distributorId),
    distributorName: d.distributorId?.name || '',
    distributorCode: d.distributorId?.code || '',
    assignmentId: String(d.assignmentId?._id || d.assignmentId || ''),
    assignmentReference: d.assignmentId?.reference || d.legacyCampaignName || '-',
    assistanceType: d.assistanceType,
    assistanceTypeLabelAr: labelMap[d.assistanceType]?.nameAr || getDonationTypeFallbackLabelAr(d.assistanceType),
    unitType: d.unitType || labelMap[d.assistanceType]?.unitType || 'cash',
    unitLabel: d.unitLabel || labelMap[d.assistanceType]?.unitLabelAr || 'ج.م',
    allocatedAmount: d.allocationId?.allocatedAmount ?? d.amount ?? 0,
    allocatedQuantity: d.allocationId?.allocatedQuantity ?? d.quantity ?? 0,
    deliveredAmount: d.status === 'COMPLETED' ? d.amount || 0 : 0,
    deliveredQuantity: d.status === 'COMPLETED' ? d.quantity || 0 : 0,
    amount: d.amount || 0,
    quantity: d.quantity || 0,
    status: d.status,
    verificationMethod: d.verificationMethod,
    receiptNumber: d.receiptId?.receiptNumber || null,
    receiptId: d.receiptId?._id ? String(d.receiptId._id) : null,
    notes: d.notes || d.failureReason || d.reversalReason || '',
  }));

  const completedTotal = totalsAgg.find((t) => t._id === 'COMPLETED')?.amount || 0;
  const completedQtyTotal = totalsAgg.find((t) => t._id === 'COMPLETED')?.quantity || 0;
  const reversedTotal = totalsAgg.find((t) => t._id === 'REVERSED')?.amount || 0;

  return {
    items,
    totals: {
      totalDeliveredAmount: Number(completedTotal.toFixed(2)),
      totalDeliveredQuantity: Number(completedQtyTotal.toFixed(2)),
      totalReversedAmount: Number(reversedTotal.toFixed(2)),
      totalMatchingCount: total,
    },
    pagination: buildPaginationMeta(page, limit, total),
  };
}

async function getDistributorsSummaryReport(queryParams = {}) {
  const distributors = await User.find({ role: 'distributor' })
    .select('_id code name status governorate')
    .sort({ code: 1 })
    .lean();

  const items = [];
  for (const dist of distributors) {
    const custody = await getDistributorCustodySummary(dist._id, queryParams);
    const assignedItems = await AssignmentItem.find({ distributorId: dist._id }).lean();
    const dsbMatch = {
      distributorId: dist._id,
      ...buildDateFilter(queryParams.from, queryParams.to, 'createdAt'),
    };
    if (queryParams.assistanceType) dsbMatch.assistanceType = queryParams.assistanceType;

    const dsbCounts = await Disbursement.aggregate([
      { $match: dsbMatch },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const map = Object.fromEntries(dsbCounts.map((r) => [r._id, r.count]));
    const failedAttempts = await DeliveryAttempt.countDocuments({
      distributorId: dist._id,
      status: 'FAILED',
      ...buildDateFilter(queryParams.from, queryParams.to, 'createdAt'),
    });

    items.push({
      distributorId: String(dist._id),
      distributorCode: dist.code,
      distributorName: dist.name,
      status: dist.status,
      governorate: dist.governorate || '',
      totalAssignedAmount: Number(assignedItems.reduce((s, a) => s + (a.approvedAmount || 0), 0).toFixed(2)),
      totalAssignedQuantity: Number(assignedItems.reduce((s, a) => s + (a.approvedQuantity || 0), 0).toFixed(2)),
      assignedBeneficiariesCount: new Set(assignedItems.map((a) => String(a.beneficiaryId))).size,
      totalCustodyReceived: custody.totalTransferred,
      totalDistributed: custody.netDisbursed,
      totalReturned: custody.totalReturned,
      totalReversed: custody.totalReversed,
      totalAdjustments: custody.totalAdjustments,
      remainingCustodyBalance: custody.closingBalance,
      totalCustodyReceivedQty: custody.totalTransferredQty,
      totalDistributedQty: custody.netDisbursedQty,
      totalReturnedQty: custody.totalReturnedQty,
      remainingCustodyQuantity: custody.closingQuantity,
      completedCount: map.COMPLETED || 0,
      pendingCount: (map.PENDING || 0) + (map.IN_PROGRESS || 0),
      failedAttemptsCount: failedAttempts,
      awaitingApprovalCount: map.REQUIRES_APPROVAL || 0,
    });
  }

  return items;
}

async function getSingleDistributorReport(distributorId, queryParams = {}) {
  const dist = await User.findOne({ _id: distributorId, role: 'distributor' })
    .select('_id code name phone status governorate')
    .lean();
  if (!dist) throw new AppError('المندوب غير موجود', 404);

  let openingBalance = 0;
  let openingQty = 0;
  if (queryParams.from) {
    const beforeFrom = new Date(new Date(queryParams.from).getTime() - 1);
    const opening = await getDistributorCustodySummary(distributorId, {
      ...queryParams,
      from: undefined,
      to: beforeFrom.toISOString(),
    });
    openingBalance = opening.closingBalance;
    openingQty = opening.closingQuantity;
  }

  const periodCustody = await getDistributorCustodySummary(distributorId, queryParams);
  const closingBalance = Number((openingBalance + periodCustody.closingBalance).toFixed(2));
  const closingQuantity = Number((openingQty + periodCustody.closingQuantity).toFixed(2));

  const assignedItems = await AssignmentItem.find({ distributorId: dist._id }).lean();
  const distributions = await queryDetailedDistributions({ ...queryParams, distributorId });

  return {
    distributor: {
      id: String(dist._id),
      code: dist.code,
      name: dist.name,
      status: dist.status,
      governorate: dist.governorate || '',
    },
    period: { from: queryParams.from || null, to: queryParams.to || null },
    summary: {
      totalAssignedAmount: Number(assignedItems.reduce((s, a) => s + (a.approvedAmount || 0), 0).toFixed(2)),
      totalAssignedQuantity: Number(assignedItems.reduce((s, a) => s + (a.approvedQuantity || 0), 0).toFixed(2)),
      assignedBeneficiariesCount: new Set(assignedItems.map((a) => String(a.beneficiaryId))).size,
      totalCustodyReceived: periodCustody.totalTransferred,
      totalDistributed: periodCustody.netDisbursed,
      totalReturned: periodCustody.totalReturned,
      remainingCustodyBalance: closingBalance,
      totalCustodyReceivedQty: periodCustody.totalTransferredQty,
      totalDistributedQty: periodCustody.netDisbursedQty,
      totalReturnedQty: periodCustody.totalReturnedQty,
      remainingCustodyQuantity: closingQuantity,
      completedCount: distributions.items.filter((i) => i.status === 'COMPLETED').length,
      pendingCount: distributions.items.filter((i) => ['PENDING', 'IN_PROGRESS'].includes(i.status)).length,
      failedCount: distributions.items.filter((i) => i.status === 'FAILED').length,
      awaitingApprovalCount: distributions.items.filter((i) => i.status === 'REQUIRES_APPROVAL').length,
    },
    reconciliation: {
      openingBalance,
      newCustodyReceived: periodCustody.totalTransferred,
      completedDistributions: periodCustody.netDisbursed,
      returnedFunds: periodCustody.totalReturned,
      approvedAdjustments: periodCustody.totalAdjustments,
      reversals: periodCustody.totalReversed,
      closingBalance,
      openingQuantity: openingQty,
      newCustodyReceivedQty: periodCustody.totalTransferredQty,
      completedDistributionsQty: periodCustody.netDisbursedQty,
      returnedQuantity: periodCustody.totalReturnedQty,
      closingQuantity,
    },
    distributions,
  };
}

async function getAssistanceTypeReport(assistanceType, queryParams = {}) {
  const balances = await getDonationBalancesByType({
    assistanceType,
    from: queryParams.from,
    to: queryParams.to,
  });
  const bal = balances[0] || {
    assistanceType,
    labelAr: getDonationTypeFallbackLabelAr(assistanceType),
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    totalReceived: 0,
    totalReceivedQty: 0,
    totalAllocated: 0,
    totalAllocatedQty: 0,
    totalTransferred: 0,
    totalTransferredQty: 0,
    totalActuallyDistributed: 0,
    totalActuallyDistributedQty: 0,
    totalReturned: 0,
    totalReturnedQty: 0,
    heldByDistributors: 0,
    heldByDistributorsQty: 0,
    availableToAllocate: 0,
    availableToAllocateQty: 0,
    remainingBalance: 0,
    remainingBalanceQty: 0,
  };

  const dateFilter = buildDateFilter(queryParams.from, queryParams.to, 'createdAt');
  const [completedBens, pendingDsb] = await Promise.all([
    Disbursement.distinct('beneficiaryId', {
      assistanceType,
      status: 'COMPLETED',
      ...(queryParams.distributorId ? { distributorId: new mongoose.Types.ObjectId(queryParams.distributorId) } : {}),
      ...dateFilter,
    }),
    Disbursement.countDocuments({
      assistanceType,
      status: { $in: ['PENDING', 'IN_PROGRESS', 'REQUIRES_APPROVAL'] },
      ...dateFilter,
    }),
  ]);

  const distributions = await queryDetailedDistributions({ ...queryParams, assistanceType });

  return {
    assistanceType,
    labelAr: bal.labelAr,
    unitType: bal.unitType,
    unitLabelAr: bal.unitLabelAr,
    summary: {
      ...bal,
      remainingAvailableBalance: bal.remainingBalance,
      beneficiariesCount: completedBens.length,
      completedDistributionsCount: distributions.totals.totalMatchingCount,
      pendingCount: pendingDsb,
    },
    distributions,
  };
}

async function getBulkAssignmentsReport(queryParams = {}) {
  const filter = {};
  if (queryParams.assistanceType) filter.assistanceType = queryParams.assistanceType;
  if (queryParams.distributorId) filter.distributorId = queryParams.distributorId;
  if (queryParams.status) filter.status = queryParams.status;
  Object.assign(filter, buildDateFilter(queryParams.from, queryParams.to, 'assignmentDate'));

  const assignments = await Assignment.find(filter)
    .populate('distributorId', 'code name')
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  const ids = assignments.map((a) => a._id);
  const itemAgg = await AssignmentItem.aggregate([
    { $match: { assignmentId: { $in: ids } } },
    {
      $group: {
        _id: { assignmentId: '$assignmentId', status: '$status' },
        count: { $sum: 1 },
        amount: { $sum: '$approvedAmount' },
        quantity: { $sum: { $ifNull: ['$approvedQuantity', 0] } },
        distAmount: { $sum: { $ifNull: ['$distributedAmount', 0] } },
        distQuantity: { $sum: { $ifNull: ['$distributedQuantity', 0] } },
      },
    },
  ]);

  const byAsg = {};
  for (const row of itemAgg) {
    const aid = String(row._id.assignmentId);
    if (!byAsg[aid]) {
      byAsg[aid] = {
        completedCount: 0,
        pendingCount: 0,
        failedCount: 0,
        distributedAmount: 0,
        distributedQuantity: 0,
      };
    }
    if (row._id.status === 'completed') byAsg[aid].completedCount += row.count;
    else if (row._id.status === 'failed') byAsg[aid].failedCount += row.count;
    else if (['assigned', 'in_progress', 'requires_approval'].includes(row._id.status)) byAsg[aid].pendingCount += row.count;
    byAsg[aid].distributedAmount += row.distAmount || 0;
    byAsg[aid].distributedQuantity += row.distQuantity || 0;
  }

  const labelMap = await getDonationTypeLabelMap();
  return assignments.map((a) => {
    const st = byAsg[String(a._id)] || {
      completedCount: 0,
      pendingCount: 0,
      failedCount: 0,
      distributedAmount: 0,
      distributedQuantity: 0,
    };
    return {
      id: String(a._id),
      reference: a.reference,
      assignmentDate: a.assignmentDate || a.createdAt,
      assistanceType: a.assistanceType,
      assistanceTypeLabelAr: labelMap[a.assistanceType]?.nameAr || getDonationTypeFallbackLabelAr(a.assistanceType),
      unitType: a.unitType || 'cash',
      unitLabel: a.unitLabel || 'ج.م',
      distributorName: a.distributorId?.name || 'تكليف متعدد / غير محدد',
      totalBeneficiaries: a.totalBeneficiaries || 0,
      totalAmount: a.totalAmount || 0,
      totalQuantity: a.totalQuantity || 0,
      distributedAmount: Number(st.distributedAmount.toFixed(2)),
      distributedQuantity: Number(st.distributedQuantity.toFixed(2)),
      remainingAmount: Number(Math.max(0, (a.totalAmount || 0) - st.distributedAmount).toFixed(2)),
      remainingQuantity: Number(Math.max(0, (a.totalQuantity || 0) - st.distributedQuantity).toFixed(2)),
      completedCount: st.completedCount,
      pendingCount: st.pendingCount,
      failedCount: st.failedCount,
      status: a.status,
    };
  });
}

async function getBeneficiaryAssistanceHistory(beneficiaryId, queryParams = {}) {
  const beneficiary = await Beneficiary.findById(beneficiaryId)
    .populate('familyId', 'familyCode headName')
    .lean();
  if (!beneficiary) throw new AppError('المستفيد غير موجود', 404);

  const labelMap = await getDonationTypeLabelMap();
  const filter = {
    beneficiaryId: beneficiary._id,
    ...buildDateFilter(queryParams.from, queryParams.to, 'createdAt'),
  };
  if (queryParams.assistanceType) filter.assistanceType = queryParams.assistanceType;

  const allDsb = await Disbursement.find(filter)
    .populate('distributorId', 'code name')
    .populate('assignmentId', 'reference')
    .populate('receiptId', 'receiptNumber')
    .sort({ createdAt: -1 })
    .lean();

  const mapItem = (d) => ({
    id: String(d._id),
    reference: d.reference,
    date: d.handoverConfirmedAt || d.createdAt,
    assistanceType: d.assistanceType,
    assistanceTypeLabelAr: labelMap[d.assistanceType]?.nameAr || getDonationTypeFallbackLabelAr(d.assistanceType),
    unitType: d.unitType || 'cash',
    unitLabel: d.unitLabel || 'ج.م',
    amount: d.amount || 0,
    quantity: d.quantity || 0,
    distributorName: d.distributorId?.name || '',
    assignmentReference: d.assignmentId?.reference || d.legacyCampaignName || '-',
    receiptNumber: d.receiptId?.receiptNumber || null,
    verificationMethod: d.verificationMethod,
    status: d.status,
    notes: d.failureReason || d.reversalReason || d.notes || '',
  });

  const completedAssistance = allDsb.filter((d) => d.status === 'COMPLETED').map(mapItem);
  const nonCompletedAttempts = allDsb.filter((d) => d.status !== 'COMPLETED').map(mapItem);

  return {
    beneficiary: {
      id: String(beneficiary._id),
      beneficiaryCode: beneficiary.beneficiaryCode,
      familyCode: beneficiary.familyId?.familyCode || '',
      fullName: beneficiary.fullName,
      maskedPhone: maskPhone(beneficiary.phone),
      governorate: beneficiary.governorate,
      eligibilityStatus: beneficiary.eligibilityStatus,
    },
    summary: {
      totalCompletedReceived: Number(completedAssistance.reduce((s, a) => s + a.amount, 0).toFixed(2)),
      totalCompletedQuantity: Number(completedAssistance.reduce((s, a) => s + a.quantity, 0).toFixed(2)),
      completedCount: completedAssistance.length,
      pendingCount: nonCompletedAttempts.filter((a) => ['PENDING', 'IN_PROGRESS', 'REQUIRES_APPROVAL'].includes(a.status)).length,
      failedCount: nonCompletedAttempts.filter((a) => a.status === 'FAILED').length,
      reversedCount: nonCompletedAttempts.filter((a) => a.status === 'REVERSED').length,
      rejectedOrCancelledCount: nonCompletedAttempts.filter((a) => ['REJECTED', 'CANCELLED'].includes(a.status)).length,
    },
    completedAssistance,
    nonCompletedAttempts,
  };
}

async function getDisbursementTraceability(disbursementId) {
  const dsb = await Disbursement.findById(disbursementId)
    .populate('beneficiaryId', 'beneficiaryCode fullName governorate')
    .populate('familyId', 'familyCode headName')
    .populate('distributorId', 'code name')
    .populate('assignmentId', 'reference assignmentDate')
    .populate('allocationId', 'reference allocatedAmount allocatedQuantity createdAt')
    .populate('receiptId')
    .lean();
  if (!dsb) throw new AppError('عملية الصرف غير موجودة', 404);

  const donationIds = (dsb.sourceBreakdown || []).map((s) => s.donationId);
  const donations = await Donation.find({ _id: { $in: donationIds } })
    .select('_id reference donorName donationTypeKey amount quantity unitType unitLabel donationDate paymentMethod')
    .lean();
  const donMap = Object.fromEntries(donations.map((d) => [String(d._id), d]));

  const ledgerEntries = await FinancialLedger.find({
    $or: [{ disbursementId: dsb._id }, { allocationId: dsb.allocationId?._id }],
  })
    .sort({ createdAt: 1 })
    .lean();

  return {
    disbursement: {
      id: String(dsb._id),
      reference: dsb.reference,
      amount: dsb.amount,
      quantity: dsb.quantity || 0,
      unitType: dsb.unitType || 'cash',
      unitLabel: dsb.unitLabel || 'ج.م',
      assistanceType: dsb.assistanceType,
      status: dsb.status,
      verificationMethod: dsb.verificationMethod,
      handoverConfirmedAt: dsb.handoverConfirmedAt,
    },
    beneficiary: dsb.beneficiaryId,
    family: dsb.familyId,
    distributor: dsb.distributorId,
    assignment: dsb.assignmentId,
    allocation: dsb.allocationId,
    receipt: dsb.receiptId,
    originalDonations: (dsb.sourceBreakdown || []).map((s) => ({
      amountAttributed: s.amount || 0,
      quantityAttributed: s.quantity || 0,
      assistanceType: s.assistanceType,
      donation: donMap[String(s.donationId)] || null,
    })),
    ledgerEntries,
  };
}

module.exports = {
  getDashboardOverview,
  queryDetailedDistributions,
  getDistributorsSummaryReport,
  getSingleDistributorReport,
  getAssistanceTypeReport,
  getBulkAssignmentsReport,
  getBeneficiaryAssistanceHistory,
  getDisbursementTraceability,
};
