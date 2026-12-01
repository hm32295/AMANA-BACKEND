const donationService = require('../services/donationService');
const allocationAssignmentService = require('../services/allocationAssignmentService');
const custodyLedgerService = require('../services/custodyLedgerService');
const { CustodyTransaction, FinancialLedger } = require('../models');
const { isAdminRole } = require('../constants/amana');
const { parsePagination, buildPaginationMeta } = require('../utils/pagination');

function reqMeta(req) {
  return { ipAddress: req.ip || '', userAgent: req.get('user-agent') || '' };
}

async function listDonationTypes(req, res, next) {
  try {
    const includeInactive = isAdminRole(req.user.role) && req.query.includeInactive === 'true';
    const data = await donationService.listDonationTypes(includeInactive);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function createDonationType(req, res, next) {
  try {
    const data = await donationService.createDonationType(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم إضافة نوع التبرع بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function updateDonationType(req, res, next) {
  try {
    const data = await donationService.updateDonationType(req.params.id, req.body, req.user, reqMeta(req));
    res.json({ success: true, message: 'تم تحديث نوع التبرع', data });
  } catch (err) {
    next(err);
  }
}

async function deleteDonationType(req, res, next) {
  try {
    const data = await donationService.deleteDonationType(req.params.id, req.user, reqMeta(req));
    res.json({ success: true, message: 'تم حذف نوع التبرع', data });
  } catch (err) {
    next(err);
  }
}

async function listDonations(req, res, next) {
  try {
    const data = await donationService.listDonations(req.query);
    res.json({ success: true, data: data.items, pagination: data.pagination });
  } catch (err) {
    next(err);
  }
}

async function getDonationBalances(req, res, next) {
  try {
    const data = await donationService.getDonationBalancesByType({
      assistanceType: req.query.assistanceType || null,
      from: req.query.from || null,
      to: req.query.to || null,
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function createDonation(req, res, next) {
  try {
    const data = await donationService.createDonation(req.body, req.files, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم تسجيل التبرع في الدفتر المالي بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function listAllocations(req, res, next) {
  try {
    const data = await allocationAssignmentService.listAllocations(req.query);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function createAllocation(req, res, next) {
  try {
    const data = await allocationAssignmentService.createAllocation(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم تخصيص المساعدة للمستفيد بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function listAssignments(req, res, next) {
  try {
    const data = await allocationAssignmentService.listAssignments(req.user, req.query);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function getAssignmentDetails(req, res, next) {
  try {
    const data = await allocationAssignmentService.getAssignmentDetails(req.params.id, req.user);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function createAssignment(req, res, next) {
  try {
    const data = await allocationAssignmentService.createAssignment(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم إنشاء تكليف التوزيع بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function createBulkAssignment(req, res, next) {
  try {
    const data = await allocationAssignmentService.createBulkAssignment(req.body, req.user, reqMeta(req));
    res.status(201).json({
      success: true,
      message: `تم تنفيذ التكليف الجماعي لعدد ${data.items.length} مستفيد بنجاح`,
      data,
    });
  } catch (err) {
    next(err);
  }
}

async function reassignAssignmentItems(req, res, next) {
  try {
    const data = await allocationAssignmentService.reassignIncompleteItems(
      req.params.id,
      req.body,
      req.user,
      reqMeta(req)
    );
    res.json({ success: true, message: 'تم إعادة إسناد البنود غير المكتملة بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function transferCustody(req, res, next) {
  try {
    const data = await custodyLedgerService.transferCustody(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم تسليم العهدة للمندوب بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function returnCustody(req, res, next) {
  try {
    const data = await custodyLedgerService.returnCustody(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم تسجيل رد العهدة بنجاح', data });
  } catch (err) {
    next(err);
  }
}

async function recordAdjustment(req, res, next) {
  try {
    const data = await custodyLedgerService.recordApprovedAdjustment(req.body, req.user, reqMeta(req));
    res.status(201).json({ success: true, message: 'تم تسجيل التسوية المالية المعتمدة', data });
  } catch (err) {
    next(err);
  }
}

async function getCustodyReconciliation(req, res, next) {
  try {
    if (req.user.role === 'distributor') {
      const summary = await custodyLedgerService.getDistributorCustodySummary(req.user.id, req.query);
      const txs = await CustodyTransaction.find({ distributorId: req.user.id })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      return res.json({ success: true, data: { summary, transactions: txs } });
    }
    const items = await custodyLedgerService.listDistributorReconciliation(req.query);
    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

async function listFinancialLedger(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 30, maxLimit: 100 });
    const filter = {};
    if (req.query.type) filter.type = req.query.type;
    if (req.query.assistanceType) filter.assistanceType = req.query.assistanceType;
    if (req.query.distributorId) filter.distributorId = req.query.distributorId;

    const [total, items] = await Promise.all([
      FinancialLedger.countDocuments(filter),
      FinancialLedger.find(filter)
        .populate('distributorId', 'name code')
        .populate('beneficiaryId', 'beneficiaryCode fullName')
        .populate('assignmentId', 'reference')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    res.json({ success: true, data: items, pagination: buildPaginationMeta(page, limit, total) });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listDonationTypes,
  createDonationType,
  updateDonationType,
  deleteDonationType,
  listDonations,
  getDonationBalances,
  createDonation,
  listAllocations,
  createAllocation,
  listAssignments,
  getAssignmentDetails,
  createAssignment,
  createBulkAssignment,
  reassignAssignmentItems,
  transferCustody,
  returnCustody,
  recordAdjustment,
  getCustodyReconciliation,
  listFinancialLedger,
};
