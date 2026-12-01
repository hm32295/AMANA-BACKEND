const express = require('express');
const fs = require('fs');
const { requireAuth, requireRole, requirePermission } = require('../middlewares/auth');
const {
  loginRateLimiter,
  passwordResetRateLimiter,
  emailVerificationRateLimiter,
  refreshRateLimiter,
  otpRateLimiter,
} = require('../middlewares/rateLimiter');
const { validateRequest } = require('../middlewares/validate');
const { uploadMiddleware, resolveUploadPathSafe } = require('../config/upload');
const { PERMISSIONS, ROLES } = require('../constants/amana');
const {
  loginValidator,
  bootstrapAdminValidator,
  inviteAdminValidator,
  updateAdminPermissionsValidator,
  verifyEmailValidator,
  passwordResetRequestValidator,
  passwordResetConfirmValidator,
  createDistributorValidator,
  createBeneficiaryRequestValidator,
  updateBeneficiaryRequestValidator,
  createBeneficiaryAdminValidator,
  confirmHandoverValidator,
  recordFailedAttemptValidator,
  donationValidator,
  allocationValidator,
  assignmentValidator,
  bulkAssignmentValidator,
  custodyTxValidator,
  verificationSettingsValidator,
  searchQueryValidator,
  mongoIdParamValidator,
} = require('../validators/schemas');

const authController = require('../controllers/authController');
const beneficiaryController = require('../controllers/beneficiaryController');
const financeController = require('../controllers/financeController');
const distributionController = require('../controllers/distributionController');
const reportController = require('../controllers/reportController');
const { AppError } = require('../utils/errors');

const router = express.Router();

// ─── Auth, 7-Day Session & Email Verification Routes ──────────────────────────
router.get('/auth/status', authController.getAuthStatus);
router.post('/auth/bootstrap-admin', bootstrapAdminValidator, validateRequest, authController.bootstrapAdmin);
router.post('/auth/login', loginRateLimiter, loginValidator, validateRequest, authController.login);
router.post('/auth/refresh', refreshRateLimiter, authController.refresh);
router.post('/auth/logout', authController.logout);
router.post('/auth/logout-all', requireAuth, authController.logoutAll);
router.get('/auth/sessions', requireAuth, authController.listSessions);
router.delete(
  '/auth/sessions/:sessionId',
  requireAuth,
  mongoIdParamValidator('sessionId'),
  validateRequest,
  authController.revokeSession
);
router.post(
  '/auth/verify-email',
  emailVerificationRateLimiter,
  verifyEmailValidator,
  validateRequest,
  authController.verifyEmail
);
router.post(
  '/auth/resend-verification',
  emailVerificationRateLimiter,
  authController.resendVerification
);
router.post(
  '/auth/request-password-reset',
  passwordResetRateLimiter,
  passwordResetRequestValidator,
  validateRequest,
  authController.requestPasswordReset
);
router.post(
  '/auth/reset-password',
  passwordResetRateLimiter,
  passwordResetConfirmValidator,
  validateRequest,
  authController.resetPassword
);
router.get('/auth/me', requireAuth, authController.getMe);
router.post('/auth/change-password', requireAuth, authController.changePassword);

// ─── Multi-Admin Management (RBAC: MANAGE_ADMINS / SUPER_ADMIN) ────────────────
router.get(
  '/admins',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  authController.listAdmins
);
router.post(
  '/admins',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  inviteAdminValidator,
  validateRequest,
  authController.createAdmin
);
router.post(
  '/admins/:id/resend-verification',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  emailVerificationRateLimiter,
  mongoIdParamValidator('id'),
  validateRequest,
  authController.resendVerification
);
router.patch(
  '/admins/:id/activate',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  mongoIdParamValidator('id'),
  validateRequest,
  authController.activateAdmin
);
router.patch(
  '/admins/:id/deactivate',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  mongoIdParamValidator('id'),
  validateRequest,
  authController.deactivateAdmin
);
router.patch(
  '/admins/:id/permissions',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  mongoIdParamValidator('id'),
  updateAdminPermissionsValidator,
  validateRequest,
  authController.updateAdminPermissions
);
router.get(
  '/admins/:id/activity',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ADMINS),
  mongoIdParamValidator('id'),
  validateRequest,
  authController.getAdminActivity
);

// ─── Distributors ─────────────────────────────────────────────────────────────
router.get(
  '/distributors',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DISTRIBUTORS, PERMISSIONS.MANAGE_ASSIGNMENTS, PERMISSIONS.MANAGE_CUSTODY, PERMISSIONS.VIEW_REPORTS),
  authController.listDistributors
);
router.post(
  '/distributors',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DISTRIBUTORS),
  createDistributorValidator,
  validateRequest,
  authController.createDistributor
);
router.patch(
  '/distributors/:id',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DISTRIBUTORS),
  mongoIdParamValidator('id'),
  validateRequest,
  authController.updateDistributor
);

// ─── Beneficiaries, Families, Cases & Manual Search ───────────────────────────
router.get(
  '/beneficiaries/search',
  requireAuth,
  (req, res, next) => {
    if (req.user.role === ROLES.DISTRIBUTOR) return next();
    return requirePermission(
      PERMISSIONS.MANAGE_BENEFICIARIES,
      PERMISSIONS.MANAGE_ALLOCATIONS,
      PERMISSIONS.MANAGE_ASSIGNMENTS,
      PERMISSIONS.VIEW_REPORTS
    )(req, res, next);
  },
  searchQueryValidator,
  validateRequest,
  beneficiaryController.searchBeneficiaries
);
router.get(
  '/beneficiaries',
  requireAuth,
  requirePermission(
    PERMISSIONS.MANAGE_BENEFICIARIES,
    PERMISSIONS.MANAGE_ALLOCATIONS,
    PERMISSIONS.MANAGE_ASSIGNMENTS,
    PERMISSIONS.VIEW_REPORTS
  ),
  beneficiaryController.listBeneficiariesAdmin
);
router.post(
  '/beneficiaries',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  createBeneficiaryAdminValidator,
  validateRequest,
  beneficiaryController.createBeneficiaryAdmin
);
router.get(
  '/beneficiaries/:id',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES, PERMISSIONS.VIEW_REPORTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.getBeneficiaryDetailsAdmin
);
router.patch(
  '/beneficiaries/:id',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.updateBeneficiaryAdmin
);
router.patch(
  '/beneficiaries/:id/eligibility',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES, PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.reviewEligibilityAdmin
);

router.get(
  '/families',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  beneficiaryController.listFamilies
);
router.post(
  '/families/:familyId/members',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('familyId'),
  validateRequest,
  beneficiaryController.addFamilyMember
);
router.delete(
  '/family-members/:memberId',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('memberId'),
  validateRequest,
  beneficiaryController.removeFamilyMemberHistorical
);
router.get(
  '/beneficiary-cases',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_BENEFICIARIES),
  beneficiaryController.listBeneficiaryCases
);

// ─── Distributor Beneficiary Registration Requests ────────────────────────────
router.post(
  '/beneficiary-requests',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR, ROLES.ADMIN),
  uploadMiddleware.array('documents', 5),
  createBeneficiaryRequestValidator,
  validateRequest,
  beneficiaryController.submitBeneficiaryRequest
);
router.get('/beneficiary-requests/my-requests', requireAuth, beneficiaryController.listMyRequests);
router.get(
  '/beneficiary-requests/:id',
  requireAuth,
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.getMyRequestById
);
router.patch(
  '/beneficiary-requests/:id/resubmit',
  requireAuth,
  uploadMiddleware.array('documents', 5),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.resubmitRequest
);

// ─── Admin Review Queue for Beneficiary Registration Requests ─────────────────
router.get(
  '/admin/beneficiary-requests',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS, PERMISSIONS.MANAGE_BENEFICIARIES),
  beneficiaryController.listAdminRequests
);
router.get(
  '/admin/beneficiary-requests/:id',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS, PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.getAdminRequestById
);
router.patch(
  '/admin/beneficiary-requests/:id',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS, PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('id'),
  updateBeneficiaryRequestValidator,
  validateRequest,
  beneficiaryController.updateAdminRequest
);
router.patch(
  '/admin/beneficiary-requests/:id/under-review',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.markUnderReview
);
router.patch(
  '/admin/beneficiary-requests/:id/request-information',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.requestMoreInfo
);
router.patch(
  '/admin/beneficiary-requests/:id/reject',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.rejectRequest
);
router.patch(
  '/admin/beneficiary-requests/:id/approve',
  requireAuth,
  requirePermission(PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS),
  mongoIdParamValidator('id'),
  validateRequest,
  beneficiaryController.approveRequest
);

// ─── Donation Types & Donations (No Campaigns) ───────────────────────────────
router.get('/donation-types', requireAuth, financeController.listDonationTypes);
router.post(
  '/donation-types',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATION_TYPES),
  financeController.createDonationType
);
router.patch(
  '/donation-types/:id',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATION_TYPES),
  mongoIdParamValidator('id'),
  validateRequest,
  financeController.updateDonationType
);
router.delete(
  '/donation-types/:id',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATION_TYPES),
  mongoIdParamValidator('id'),
  validateRequest,
  financeController.deleteDonationType
);

router.get(
  '/donations/balances',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATIONS, PERMISSIONS.MANAGE_ALLOCATIONS, PERMISSIONS.MANAGE_ASSIGNMENTS, PERMISSIONS.VIEW_REPORTS),
  financeController.getDonationBalances
);
router.get(
  '/donations',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATIONS, PERMISSIONS.MANAGE_ALLOCATIONS, PERMISSIONS.MANAGE_ASSIGNMENTS),
  financeController.listDonations
);
router.post(
  '/donations',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DONATIONS),
  uploadMiddleware.array('documents', 3),
  donationValidator,
  validateRequest,
  financeController.createDonation
);

// ─── Allocations & Bulk Assignments (No Campaigns) ────────────────────────────
router.get(
  '/allocations',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ALLOCATIONS, PERMISSIONS.MANAGE_ASSIGNMENTS),
  financeController.listAllocations
);
router.post(
  '/allocations',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ALLOCATIONS),
  allocationValidator,
  validateRequest,
  financeController.createAllocation
);

router.get('/assignments', requireAuth, financeController.listAssignments);
router.get(
  '/assignments/:id',
  requireAuth,
  mongoIdParamValidator('id'),
  validateRequest,
  financeController.getAssignmentDetails
);
router.post(
  '/assignments',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ASSIGNMENTS),
  assignmentValidator,
  validateRequest,
  financeController.createAssignment
);
router.post(
  '/assignments/bulk',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ASSIGNMENTS),
  bulkAssignmentValidator,
  validateRequest,
  financeController.createBulkAssignment
);
router.post(
  '/assignments/:id/reassign',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_ASSIGNMENTS),
  mongoIdParamValidator('id'),
  validateRequest,
  financeController.reassignAssignmentItems
);

// ─── Financial Custody & Ledger ───────────────────────────────────────────────
router.get('/custody/reconciliation', requireAuth, financeController.getCustodyReconciliation);
router.post(
  '/custody/transfer',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_CUSTODY),
  custodyTxValidator,
  validateRequest,
  financeController.transferCustody
);
router.post(
  '/custody/return',
  requireAuth,
  (req, res, next) => {
    if (req.user.role === ROLES.DISTRIBUTOR) return next();
    return requirePermission(PERMISSIONS.MANAGE_CUSTODY, PERMISSIONS.MANAGE_RECONCILIATION)(req, res, next);
  },
  custodyTxValidator,
  validateRequest,
  financeController.returnCustody
);
router.post(
  '/custody/adjustment',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_RECONCILIATION, PERMISSIONS.MANAGE_CUSTODY),
  custodyTxValidator,
  validateRequest,
  financeController.recordAdjustment
);

router.get(
  '/financial-ledger',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_CUSTODY, PERMISSIONS.MANAGE_RECONCILIATION, PERMISSIONS.VIEW_REPORTS),
  financeController.listFinancialLedger
);

// ─── Distributions, Verification, Receipts & Attempts ─────────────────────────
router.get(
  '/disbursements/context/:beneficiaryId',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  mongoIdParamValidator('beneficiaryId'),
  validateRequest,
  distributionController.getDistributionContext
);
router.post('/disbursements/start', requireAuth, requireRole(ROLES.DISTRIBUTOR), distributionController.startDisbursement);
router.post(
  '/disbursements/:id/verify-otp',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  otpRateLimiter,
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.verifyOtp
);
router.post(
  '/disbursements/:id/resend-otp',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  otpRateLimiter,
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.resendOtp
);
router.post(
  '/disbursements/:id/verify-qr',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  otpRateLimiter,
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.verifyQr
);
router.post(
  '/disbursements/:id/confirm-handover',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  mongoIdParamValidator('id'),
  confirmHandoverValidator,
  validateRequest,
  distributionController.confirmHandover
);
router.post(
  '/disbursements/:id/review-unverified',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DISTRIBUTIONS),
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.reviewUnverified
);
router.post(
  '/disbursements/assignment-items/:assignmentItemId/fail',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  mongoIdParamValidator('assignmentItemId'),
  recordFailedAttemptValidator,
  validateRequest,
  distributionController.recordFailedAttempt
);
router.post(
  '/disbursements/:id/exception',
  requireAuth,
  requireRole(ROLES.DISTRIBUTOR),
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.requestException
);
router.post(
  '/disbursements/:id/reverse',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_DISTRIBUTIONS, PERMISSIONS.MANAGE_RECONCILIATION),
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.reverseDisbursement
);

router.get('/delivery-attempts', requireAuth, distributionController.listDeliveryAttempts);
router.get('/receipts', requireAuth, distributionController.listReceipts);
router.get('/receipts/verify/:ref', requireAuth, distributionController.getReceiptByReference);
router.get(
  '/receipts/:id/pdf',
  requireAuth,
  mongoIdParamValidator('id'),
  validateRequest,
  distributionController.downloadReceiptPdf
);

// ─── Reports & Exports (Campaign-Free) ────────────────────────────────────────
router.get('/reports/overview', requireAuth, requirePermission(PERMISSIONS.VIEW_REPORTS), reportController.getOverview);
router.get('/reports/distributors', requireAuth, requirePermission(PERMISSIONS.VIEW_REPORTS), reportController.getDistributorsSummary);
router.get(
  '/reports/distributors/:distributorId',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_REPORTS),
  mongoIdParamValidator('distributorId'),
  validateRequest,
  reportController.getSingleDistributor
);
router.get(
  '/reports/assistance-types/:type',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_REPORTS),
  reportController.getAssistanceTypeReport
);
router.get(
  '/reports/bulk-assignments',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_REPORTS, PERMISSIONS.MANAGE_ASSIGNMENTS),
  reportController.getBulkAssignments
);
router.get(
  '/reports/distributions',
  requireAuth,
  (req, res, next) => {
    if (req.user.role === ROLES.DISTRIBUTOR) return next();
    return requirePermission(PERMISSIONS.VIEW_REPORTS, PERMISSIONS.MANAGE_DISTRIBUTIONS)(req, res, next);
  },
  reportController.getDistributionsReport
);
router.get(
  '/reports/beneficiaries/:beneficiaryId/history',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_REPORTS, PERMISSIONS.MANAGE_BENEFICIARIES),
  mongoIdParamValidator('beneficiaryId'),
  validateRequest,
  reportController.getBeneficiaryHistory
);
router.get(
  '/reports/trace/:disbursementId',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_REPORTS),
  mongoIdParamValidator('disbursementId'),
  validateRequest,
  reportController.getTraceability
);
router.get('/reports/export/excel', requireAuth, requirePermission(PERMISSIONS.VIEW_REPORTS), reportController.exportExcel);
router.get('/reports/export/pdf', requireAuth, requirePermission(PERMISSIONS.VIEW_REPORTS), reportController.exportPdf);

// ─── Audit Logs, Settings & Safe File Serving ─────────────────────────────────
router.get(
  '/audit-logs',
  requireAuth,
  requirePermission(PERMISSIONS.VIEW_AUDIT_LOGS),
  authController.listAuditLogs
);
router.get('/settings', requireAuth, authController.getSettings);
router.patch(
  '/settings/verification-policy',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_SETTINGS),
  verificationSettingsValidator,
  validateRequest,
  authController.updateVerificationPolicy
);
router.patch(
  '/settings/distributor-submission-policy',
  requireAuth,
  requirePermission(PERMISSIONS.MANAGE_SETTINGS),
  authController.updateDistributorSubmissionPolicy
);

router.get('/uploads/:filename', requireAuth, (req, res, next) => {
  try {
    const filePath = resolveUploadPathSafe(req.params.filename);
    if (!fs.existsSync(filePath)) {
      throw new AppError('الملف غير موجود', 404);
    }
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
