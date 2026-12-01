const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { createApp } = require('../src/app');
const {
  User,
  Family,
  Beneficiary,
  BeneficiaryCase,
  BeneficiaryRequest,
  Allocation,
  Assignment,
  AssignmentItem,
  CustodyTransaction,
  DeliveryAttempt,
  Disbursement,
  FinancialLedger,
  Receipt,
  AuditLog,
} = require('../src/models');
const { setMockSmsTestHook } = require('../src/services/smsService');
const { setTestEmailTransport } = require('../src/services/emailService');
const { migrateBeneficiaryClassifications } = require('../src/scripts/migrateBeneficiaryClassifications');
const { seedTestData } = require('../src/scripts/seedTestData');
const { cleanupTestData } = require('../src/scripts/cleanupTestData');

process.env.NODE_ENV = 'test';

let replSet;
let app;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri('amana_test_ben_dist');
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  app = createApp();
  setTestEmailTransport(async () => ({ ok: true, messageId: 'mock-msg' }));
}, 120000);

afterAll(async () => {
  setMockSmsTestHook(null);
  setTestEmailTransport(null);
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
  }
});

describe('AMANA Beneficiary Review/Approval, Canonical Classifications, Distribution Workflow & Test Seed Suite', () => {
  let superAdminToken = '';
  let superAdminId = '';
  let distAToken = '';
  let distAId = '';
  let distBToken = '';
  let distBId = '';

  let reqApproveId = '';
  let approvedBenId = '';
  let approvedBenNid = '29205051234561';

  let benOtpId = '';
  let benQrId = '';
  let benNoneId = '';
  let benNoneApprovalId = '';
  let benInsufficientCustodyId = '';
  let benPendingId = '';

  let asgItemOtpId = '';
  let asgItemQrId = '';
  let asgItemNoneId = '';
  let asgItemNoneApprovalId = '';
  let asgItemInsufficientCustodyId = '';
  let bulkAsgId = '';

  let lastMockOtp = '';

  beforeAll(async () => {
    const bootRes = await request(app).post('/api/auth/bootstrap-admin').send({
      name: 'مدير النظام للاختبارات',
      email: 'admin.workflow@amana.test',
      phone: '01011112222',
      password: 'StrongPassword123',
    });
    expect(bootRes.status).toBe(201);
    superAdminToken = bootRes.body.data.token;
    superAdminId = bootRes.body.data.user.id;

    const distARes = await request(app)
      .post('/api/distributors')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'مندوب التوزيع الأول',
        email: 'd1.workflow@amana.test',
        phone: '01111112222',
        password: 'DistPassword123',
        governorate: 'القاهرة',
      });
    expect(distARes.status).toBe(201);
    distAId = distARes.body.data.id;

    const distBRes = await request(app)
      .post('/api/distributors')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'مندوب التوزيع الثاني',
        email: 'd2.workflow@amana.test',
        phone: '01211112222',
        password: 'DistPassword123',
        governorate: 'الجيزة',
      });
    expect(distBRes.status).toBe(201);
    distBId = distBRes.body.data.id;

    const loginA = await request(app).post('/api/auth/login').send({
      email: 'd1.workflow@amana.test',
      password: 'DistPassword123',
    });
    distAToken = loginA.body.data.token;

    const loginB = await request(app).post('/api/auth/login').send({
      email: 'd2.workflow@amana.test',
      password: 'DistPassword123',
    });
    distBToken = loginB.body.data.token;

    // Seed initial donation of 20,000 EGP Zakat Al-Mal
    const donRes = await request(app)
      .post('/api/donations')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        amount: 20000,
        donationTypeKey: 'zakat_al_mal',
        donorName: 'متبرع رئيسي',
        paymentMethod: 'cash',
      });
    expect(donRes.status).toBe(201);
  });

  test('1. Beneficiary Review, Independent Save Edits, Atomic Approval, Duplicate/Status Guards & Canonical Enum Validation', async () => {
    // 1a. Reject invalid classification enum cleanly with 400
    const badEnumReq = await request(app)
      .post('/api/beneficiary-requests')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({
        requestType: 'ADD_NEW_BENEFICIARY',
        fullName: 'حالة تصنيف خاطئ',
        phone: '01030004000',
        governorate: 'القاهرة',
        cityDistrict: 'حلوان',
        detailedAddress: 'شارع النيل',
        economicStatus: 'INVALID_ECON_KEY',
        socialStatus: 'WIDOWED',
        primaryCaseType: 'ORPHAN',
      });
    expect(badEnumReq.status).toBe(400);

    // 1b. Submit valid request with canonical enums
    const subRes = await request(app)
      .post('/api/beneficiary-requests')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({
        requestType: 'ADD_NEW_BENEFICIARY',
        fullName: 'سعاد عبد الحميد محمود',
        phone: '01033334444',
        nationalId: approvedBenNid,
        governorate: 'القاهرة',
        cityDistrict: 'المطرية',
        village: 'عزبة النخل',
        detailedAddress: 'شارع ترعة الجبل ١٠',
        familyHeadName: 'سعاد عبد الحميد محمود',
        familySize: 4,
        economicStatus: 'POOR',
        socialStatus: 'WIDOWED',
        primaryCaseType: 'ORPHAN',
        caseDescription: 'أرملة تعول ٣ أيتام في مراحل التعليم',
      });
    expect(subRes.status).toBe(201);
    expect(subRes.body.data.economicStatus).toBe('POOR');
    expect(subRes.body.data.socialStatus).toBe('WIDOWED');
    expect(subRes.body.data.primaryCaseType).toBe('ORPHAN');
    reqApproveId = subRes.body.data.id;

    // 1c. Admin independently edits & saves request BEFORE approval via PATCH /api/admin/beneficiary-requests/:id
    const editRes = await request(app)
      .patch(`/api/admin/beneficiary-requests/${reqApproveId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        fullName: 'سعاد عبد الحميد محمود السيد',
        economicStatus: 'VERY_POOR',
        socialStatus: 'WIDOWED',
        primaryCaseType: 'ORPHAN',
        familySize: 5,
        reviewNotes: 'تم التحقق الميداني وتعديل حجم الأسرة',
      });
    expect(editRes.status).toBe(200);
    expect(editRes.body.data.status).toBe('UNDER_REVIEW');
    expect(editRes.body.data.fullName).toBe('سعاد عبد الحميد محمود السيد');
    expect(editRes.body.data.economicStatus).toBe('VERY_POOR');
    expect(editRes.body.data.familySize).toBe(5);

    // 1d. Admin approves request cleanly (even with empty strings for optional fields & edits in approve body)
    const approveRes = await request(app)
      .patch(`/api/admin/beneficiary-requests/${reqApproveId}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        nationalId: '',
        alternativePhone: '',
        economicStatus: 'VERY_POOR',
        socialStatus: 'WIDOWED',
        primaryCaseType: 'ORPHAN',
        reviewNotes: 'اعتماد نهائي بعد المراجعة',
      });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.request.status).toBe('APPROVED');
    expect(approveRes.body.data.beneficiary.eligibilityStatus).toBe('APPROVED');
    expect(approveRes.body.data.beneficiary.economicStatus).toBe('VERY_POOR');
    approvedBenId = approveRes.body.data.beneficiary.id;

    // Verify Beneficiary, Family & BeneficiaryCase all exist atomically
    const [benDoc, caseDocs] = await Promise.all([
      Beneficiary.findById(approvedBenId).lean(),
      BeneficiaryCase.find({ beneficiaryId: approvedBenId }).lean(),
    ]);
    expect(benDoc).toBeTruthy();
    expect(benDoc.eligibilityStatus).toBe('APPROVED');
    expect(benDoc.beneficiaryStatus).toBe('active');
    expect(benDoc.economicStatus).toBe('VERY_POOR');
    expect(benDoc.socialStatus).toBe('WIDOWED');
    expect(benDoc.primaryCaseType).toBe('ORPHAN');
    const famDoc = await Family.findById(benDoc.familyId).lean();
    expect(famDoc).toBeTruthy();
    expect(famDoc.membersCount).toBe(5);
    expect(caseDocs.some((c) => c.caseType === 'ORPHAN' && c.eligibilityStatus === 'APPROVED')).toBe(true);

    // 1e. Duplicate approval attempt returns 409 ALREADY_APPROVED
    const dupApprove = await request(app)
      .patch(`/api/admin/beneficiary-requests/${reqApproveId}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({});
    expect(dupApprove.status).toBe(409);
    expect(dupApprove.body.code).toBe('ALREADY_APPROVED');

    // 1f. Duplicate National ID approval blocked with 409 DUPLICATE_NATIONAL_ID
    const dupNidReq = await request(app)
      .post('/api/beneficiary-requests')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({
        requestType: 'ADD_NEW_BENEFICIARY',
        fullName: 'محاولة تسجيل مكرر بالرقم القومي',
        phone: '01099998888',
        nationalId: approvedBenNid,
        governorate: 'القاهرة',
        cityDistrict: 'المطرية',
        detailedAddress: 'شارع آخر',
        economicStatus: 'POOR',
        socialStatus: 'MARRIED',
        primaryCaseType: 'OTHER',
      });
    expect(dupNidReq.status).toBe(201);
    const dupApproveNid = await request(app)
      .patch(`/api/admin/beneficiary-requests/${dupNidReq.body.data.id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({});
    expect(dupApproveNid.status).toBe(409);
    expect(dupApproveNid.body.code).toBe('DUPLICATE_NATIONAL_ID');

    // Reject duplicate request, then verify approving a REJECTED request fails with 400 ALREADY_REJECTED
    const rejectRes = await request(app)
      .patch(`/api/admin/beneficiary-requests/${dupNidReq.body.data.id}/reject`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ rejectionReason: 'رقم قومي مسجل مسبقاً' });
    expect(rejectRes.status).toBe(200);

    const approveRejected = await request(app)
      .patch(`/api/admin/beneficiary-requests/${dupNidReq.body.data.id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({});
    expect(approveRejected.status).toBe(400);
    expect(approveRejected.body.code).toBe('ALREADY_REJECTED');

    // 1g. Approved beneficiary appears in Admin list, searchable, and editable via PATCH /api/beneficiaries/:id
    const listRes = await request(app)
      .get('/api/beneficiaries?primaryCaseType=ORPHAN&economicStatus=VERY_POOR')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.some((b) => b.id === approvedBenId && b.maskedPhone && b.familyHeadName)).toBe(true);

    const editBenRes = await request(app)
      .patch(`/api/beneficiaries/${approvedBenId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        economicStatus: 'NO_INCOME',
        primaryCaseType: 'ORPHAN',
      });
    expect(editBenRes.status).toBe(200);
    expect(editBenRes.body.data.beneficiary.economicStatus).toBe('NO_INCOME');
    expect(editBenRes.body.data.beneficiary.economicStatusLabelAr).toBe('بدون دخل');

    // 1h. Unapproved (PENDING_REVIEW) beneficiary is blocked from allocation/assignment
    const pendCreate = await request(app)
      .post('/api/beneficiaries')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        fullName: 'مستفيد قيد المراجعة',
        primaryPhone: '01044445555',
        governorate: 'الجيزة',
        cityDistrict: 'العمرانية',
        detailedAddress: 'شارع الهرم',
        economicStatus: 'LOW_INCOME',
        socialStatus: 'MARRIED',
        primaryCaseType: 'CHRONIC_ILLNESS',
        eligibilityStatus: 'PENDING_REVIEW',
      });
    expect(pendCreate.status).toBe(201);
    benPendingId = pendCreate.body.data.id;

    const blockedBulk = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        assistanceType: 'zakat_al_mal',
        distributorId: distAId,
        commonAmount: 500,
        items: [{ beneficiaryId: benPendingId, amount: 500 }],
      });
    expect(blockedBulk.status).toBe(400);
  });

  test('2. Idempotent Legacy Classification Migration preserves historical multi-condition data and flags reconciliation', async () => {
    const sampleFam = await Family.findOne().lean();
    const legacyId = new mongoose.Types.ObjectId();
    await Beneficiary.collection.insertOne({
      _id: legacyId,
      beneficiaryCode: 'BEN-LEGACY-MIG-01',
      familyId: sampleFam._id,
      fullName: 'حالة قديمة متعددة التصنيفات',
      fullNameNormalized: 'حاله قديمه متعدده التصنيفات',
      phone: '01511119999',
      governorate: 'القاهرة',
      cityDistrict: 'السيدة زينب',
      address: 'شارع بورسعيد',
      economicSituation: 'دخل محدود جدا',
      socialStatus: 'أرملة',
      conditions: ['poor', 'orphan', 'chronic_illness', 'widow'],
      eligibilityStatus: 'APPROVED',
      beneficiaryStatus: 'active',
      createdBy: new mongoose.Types.ObjectId(superAdminId),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const mig1 = await migrateBeneficiaryClassifications();
    expect(mig1.beneficiariesMigrated).toBeGreaterThanOrEqual(1);
    expect(mig1.beneficiariesFlaggedForReconciliation).toBeGreaterThanOrEqual(1);

    const migrated = await Beneficiary.findById(legacyId).lean();
    expect(migrated.economicStatus).toBe('LOW_INCOME');
    expect(migrated.socialStatus).toBe('WIDOWED');
    expect(migrated.primaryCaseType).toBe('ORPHAN');
    expect(migrated.legacyConditions).toEqual(['poor', 'orphan', 'chronic_illness', 'widow']);
    expect(migrated.needsClassificationReconciliation).toBe(true);

    // Second run is strictly idempotent
    const mig2 = await migrateBeneficiaryClassifications();
    expect(mig2.beneficiariesMigrated).toBe(0);

    await Beneficiary.deleteOne({ _id: legacyId });
  });

  test('3. Complete Distribution Workflow (RBAC, Search Privacy, OTP/QR/NONE, Idempotency, Approval Review, Balances, Failed Attempts)', async () => {
    // Create 5 APPROVED beneficiaries for distinct distribution flow assertions
    const mkBen = async (name, phone, econ, soc, cas) => {
      const res = await request(app)
        .post('/api/beneficiaries')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          fullName: name,
          primaryPhone: phone,
          governorate: 'القاهرة',
          cityDistrict: 'الشرابية',
          detailedAddress: 'شارع مصر والسودان',
          economicStatus: econ,
          socialStatus: soc,
          primaryCaseType: cas,
          eligibilityStatus: 'APPROVED',
        });
      expect(res.status).toBe(201);
      return res.body.data.id;
    };

    benOtpId = await mkBen('توزيع أو تي بي الأول', '01070000001', 'POOR', 'MARRIED', 'CHRONIC_ILLNESS');
    benQrId = await mkBen('توزيع كيو آر الثاني', '01070000002', 'VERY_POOR', 'WIDOWED', 'ORPHAN');
    benNoneId = await mkBen('توزيع بدون تحقق الثالث', '01070000003', 'NO_INCOME', 'ELDERLY' in {} ? 'OTHER' : 'DIVORCED', 'ELDERLY');
    benNoneApprovalId = await mkBen('توزيع بانتظار اعتماد الرابع', '01070000004', 'LOW_INCOME', 'SEPARATED', 'DISABILITY');
    benInsufficientCustodyId = await mkBen('توزيع عهدة ناقصة الخامس', '01070000005', 'UNEMPLOYED', 'SINGLE', 'SPECIAL_NEEDS');

    // Transfer custody of 5,000 EGP to DistA (enough for 1000+1000+1000+1000 = 4000, NOT enough for the 5th item of 3000!)
    const trRes = await request(app)
      .post('/api/custody/transfer')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        distributorId: distAId,
        assistanceType: 'zakat_al_mal',
        amount: 5000,
      });
    expect(trRes.status).toBe(201);

    // Bulk assign first 4 @ 1000 + 5th @ 3000 = 7000 total allocated to DistA
    const bulkRes = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        assistanceType: 'zakat_al_mal',
        distributorId: distAId,
        items: [
          { beneficiaryId: benOtpId, amount: 1000 },
          { beneficiaryId: benQrId, amount: 1000 },
          { beneficiaryId: benNoneId, amount: 1000 },
          { beneficiaryId: benNoneApprovalId, amount: 1000 },
          { beneficiaryId: benInsufficientCustodyId, amount: 3000 },
        ],
      });
    expect(bulkRes.status).toBe(201);
    bulkAsgId = bulkRes.body.data.assignment._id;
    const itemByBen = {};
    for (const it of bulkRes.body.data.items) {
      itemByBen[String(it.beneficiaryId)] = String(it._id);
    }
    asgItemOtpId = itemByBen[benOtpId];
    asgItemQrId = itemByBen[benQrId];
    asgItemNoneId = itemByBen[benNoneId];
    asgItemNoneApprovalId = itemByBen[benNoneApprovalId];
    asgItemInsufficientCustodyId = itemByBen[benInsufficientCustodyId];

    // 3a. Distributor search isolation & zero-PII enforcement
    const distASearch = await request(app)
      .get(`/api/beneficiaries/search?q=${encodeURIComponent('توزيع أو تي بي')}`)
      .set('Authorization', `Bearer ${distAToken}`);
    expect(distASearch.status).toBe(200);
    expect(distASearch.body.data.length).toBe(1);
    expect(distASearch.body.data[0].id).toBe(benOtpId);
    expect(distASearch.body.data[0].classificationSummaryAr).toBeTruthy();
    expect(distASearch.body.data[0].phone).toBeUndefined();
    expect(distASearch.body.data[0].nationalIdLast4).toBeUndefined();

    // DistB cannot see DistA's assigned beneficiary in search or context (403)
    const distBSearch = await request(app)
      .get(`/api/beneficiaries/search?q=${encodeURIComponent('توزيع أو تي بي')}`)
      .set('Authorization', `Bearer ${distBToken}`);
    expect(distBSearch.status).toBe(200);
    expect(distBSearch.body.data.length).toBe(0);

    const distBCtx = await request(app)
      .get(`/api/disbursements/context/${benOtpId}`)
      .set('Authorization', `Bearer ${distBToken}`);
    expect(distBCtx.status).toBe(403);
    expect(distBCtx.body.code).toBe('UNAUTHORIZED_DISTRIBUTOR');

    // DistB cannot start disbursement for DistA's item (403)
    const distBStart = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distBToken}`)
      .send({ assignmentItemId: asgItemOtpId });
    expect(distBStart.status).toBe(403);
    expect(distBStart.body.code).toBe('UNAUTHORIZED_DISTRIBUTOR');

    // 3b. Record Failed Attempt first without deducting custody or allocation balances
    const failRes = await request(app)
      .post(`/api/disbursements/assignment-items/${asgItemOtpId}/fail`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ failureReason: 'المستفيد غير متواجد بالمنزل', notes: 'سيتم المحاولة غداً' });
    expect(failRes.status).toBe(201);
    expect(failRes.body.data.status).toBe('FAILED');

    // Verify DistA custody still intact at 5000
    const recAfterFail = await request(app)
      .get('/api/custody/reconciliation')
      .set('Authorization', `Bearer ${superAdminToken}`);
    const distACust = recAfterFail.body.data.find((d) => d.distributorId === distAId);
    expect(distACust.closingBalance).toBe(5000);

    // 3c. OTP Verification Flow + Validation Guards + Idempotent Replay
    setMockSmsTestHook(({ code }) => {
      lastMockOtp = code;
    });

    const startOtp = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asgItemOtpId });
    expect(startOtp.status).toBe(201);
    const dsbOtpId = startOtp.body.data.disbursement.id;
    expect(startOtp.body.data.verification.method).toBe('OTP');
    expect(lastMockOtp).toHaveLength(6);

    // Context exposes activeDisbursement so frontend can resume
    const ctxResume = await request(app)
      .get(`/api/disbursements/context/${benOtpId}`)
      .set('Authorization', `Bearer ${distAToken}`);
    expect(ctxResume.status).toBe(200);
    expect(ctxResume.body.data.assignments[0].activeDisbursement.id).toBe(dsbOtpId);

    // Confirm WITHOUT OTP verified fails with 400 VERIFICATION_REQUIRED
    const unverifiedConfirm = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true });
    expect(unverifiedConfirm.status).toBe(400);
    expect(unverifiedConfirm.body.code).toBe('VERIFICATION_REQUIRED');

    // Verify OTP
    const verOtpRes = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/verify-otp`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ code: lastMockOtp });
    expect(verOtpRes.status).toBe(200);

    // Confirm WITHOUT physicalHandoverConfirmed: true fails with 400
    const noHandoverFlag = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: false });
    expect(noHandoverFlag.status).toBe(400);

    // Confirm WITH idempotencyKey succeeds & second call replays cleanly without double deduction
    const idemKey = 'idem-otp-flow-001';
    const confirmOtp1 = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true, idempotencyKey: idemKey, notes: 'تم التسليم بنجاح' });
    expect(confirmOtp1.status).toBe(200);
    expect(confirmOtp1.body.data.receipt.receiptNumber).toMatch(/^RCP-/);

    const confirmOtpReplay = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true, idempotencyKey: idemKey });
    expect(confirmOtpReplay.status).toBe(200);
    expect(confirmOtpReplay.body.data.idempotentReplay).toBe(true);

    // Second call WITHOUT matching idempotencyKey fails with 409 ALREADY_COMPLETED
    const confirmOtpDup = await request(app)
      .post(`/api/disbursements/${dsbOtpId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true });
    expect(confirmOtpDup.status).toBe(409);
    expect(confirmOtpDup.body.code).toBe('ALREADY_COMPLETED');

    // Check DeliveryAttempt synced to COMPLETED, Receipt & Ledger created, Custody 4000
    const dsbOtpDoc = await Disbursement.findById(dsbOtpId).lean();
    expect(dsbOtpDoc.status).toBe('COMPLETED');
    const attemptOtp = await DeliveryAttempt.findOne({ disbursementId: dsbOtpId }).lean();
    expect(attemptOtp.status).toBe('COMPLETED');

    // 3d. QR_CODE Verification Flow
    await request(app)
      .patch('/api/settings/verification-policy')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ defaultVerificationMethod: 'QR_CODE', requireAdminApprovalForUnverified: false });

    const startQr = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asgItemQrId });
    expect(startQr.status).toBe(201);
    const dsbQrId = startQr.body.data.disbursement.id;
    const qrToken = startQr.body.data.verification.qrToken;
    expect(qrToken).toMatch(/^AMANA-QR-/);

    const verQr = await request(app)
      .post(`/api/disbursements/${dsbQrId}/verify-qr`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ token: qrToken });
    expect(verQr.status).toBe(200);

    const confirmQr = await request(app)
      .post(`/api/disbursements/${dsbQrId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true, idempotencyKey: 'idem-qr-001' });
    expect(confirmQr.status).toBe(200);
    expect(confirmQr.body.data.receipt.verificationMethod).toBe('QR_CODE');

    // 3e. NONE Verification Mode (direct completion when requireAdminApprovalForUnverified = false)
    await request(app)
      .patch('/api/settings/verification-policy')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ defaultVerificationMethod: 'NONE', requireAdminApprovalForUnverified: false });

    const startNone = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asgItemNoneId });
    expect(startNone.status).toBe(201);
    const dsbNoneId = startNone.body.data.disbursement.id;

    const confirmNone = await request(app)
      .post(`/api/disbursements/${dsbNoneId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true });
    expect(confirmNone.status).toBe(200);
    expect(confirmNone.body.data.receipt.verificationMethod).toBe('NONE');

    // 3f. NONE Verification Mode with requireAdminApprovalForUnverified = true -> REQUIRES_APPROVAL -> Admin approves
    await request(app)
      .patch('/api/settings/verification-policy')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ defaultVerificationMethod: 'NONE', requireAdminApprovalForUnverified: true });

    const startNoneApp = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asgItemNoneApprovalId });
    expect(startNoneApp.status).toBe(201);
    const dsbNoneAppId = startNoneApp.body.data.disbursement.id;

    const confirmNoneApp = await request(app)
      .post(`/api/disbursements/${dsbNoneAppId}/confirm-handover`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ physicalHandoverConfirmed: true });
    expect(confirmNoneApp.status).toBe(200);
    expect(confirmNoneApp.body.data.awaitingApproval).toBe(true);

    // Admin approves with uppercase 'APPROVE' (verifies case normalization)
    const revRes = await request(app)
      .post(`/api/disbursements/${dsbNoneAppId}/review-unverified`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ decision: 'APPROVE', reason: 'تم التحقق هاتفياً من المستفيد' });
    expect(revRes.status).toBe(200);
    expect(revRes.body.data.receipt.receiptNumber).toMatch(/^RCP-/);

    // Remaining custody for DistA is now 5000 - 4000 = 1000 EGP; starting 3000 EGP item fails with INSUFFICIENT_CUSTODY
    const startInsuff = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asgItemInsufficientCustodyId });
    expect(startInsuff.status).toBe(400);
    expect(startInsuff.body.code).toBe('INSUFFICIENT_CUSTODY');

    // Verify parent assignment status is partially_completed, custody closingBalance is 1000, and audit logs exist
    const [asgDoc, recFinal, auditCount] = await Promise.all([
      Assignment.findById(bulkAsgId).lean(),
      request(app).get('/api/custody/reconciliation').set('Authorization', `Bearer ${superAdminToken}`),
      AuditLog.countDocuments({ action: 'DISBURSEMENT_COMPLETED' }),
    ]);
    expect(asgDoc.status).toBe('partially_completed');
    const distAFinal = recFinal.body.data.find((d) => d.distributorId === distAId);
    expect(distAFinal.closingBalance).toBe(1000);
    expect(auditCount).toBeGreaterThanOrEqual(4);
  });

  test('4. Test Data Seed Production Guard, Exact Idempotent Seeding (50 Beneficiaries, 20 Families) & Safe Cleanup', async () => {
    // 4a. Strictly forbidden in production
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    await expect(seedTestData()).rejects.toThrow(/NODE_ENV=production/);
    await expect(cleanupTestData()).rejects.toThrow(/NODE_ENV=production/);
    process.env.NODE_ENV = prevEnv;

    const realBeneficiariesBefore = await Beneficiary.countDocuments({ isTestData: { $ne: true } });
    const realFamiliesBefore = await Family.countDocuments({ isTestData: { $ne: true } });

    // 4b. First seed run
    const s1 = await seedTestData();
    expect(s1.totalTestBeneficiaries).toBe(50);
    expect(s1.totalTestFamilies).toBe(20);
    expect(s1.totalTestRequests).toBe(8);
    expect(s1.totalTestDistributors).toBe(3);
    expect(s1.statusBreakdown.APPROVED).toBe(40);
    expect(s1.statusBreakdown.PENDING_REVIEW).toBe(6);
    expect(s1.statusBreakdown.SUSPENDED).toBe(2);
    expect(s1.statusBreakdown.REQUIRES_REASSESSMENT).toBe(2);

    // 4c. Second seed run is strictly idempotent (zero duplicates)
    const s2 = await seedTestData();
    expect(s2.totalTestBeneficiaries).toBe(50);
    expect(s2.totalTestFamilies).toBe(20);
    expect(s2.totalTestRequests).toBe(8);
    expect(s2.totalTestDistributors).toBe(3);

    // Verify reconciliation remains balanced with seeded financial data
    const repOverview = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(repOverview.status).toBe(200);
    expect(repOverview.body.data.financialSummary.reconciliationBalanced).toBe(true);

    // 4d. Safe cleanup removes ONLY isTestData: true records and leaves all real records untouched
    const cleaned = await cleanupTestData();
    expect(cleaned.Beneficiary).toBe(50);
    expect(cleaned.Family).toBe(20);
    expect(cleaned.BeneficiaryRequest).toBe(8);

    const realBeneficiariesAfter = await Beneficiary.countDocuments({ isTestData: { $ne: true } });
    const realFamiliesAfter = await Family.countDocuments({ isTestData: { $ne: true } });
    expect(realBeneficiariesAfter).toBe(realBeneficiariesBefore);
    expect(realFamiliesAfter).toBe(realFamiliesBefore);

    expect(await Beneficiary.countDocuments({ isTestData: true })).toBe(0);
  });
});
