const request = require('supertest');
const ExcelJS = require('exceljs');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const { createApp } = require('../src/app');
const {
  Beneficiary,
  Family,
  User,
  Donation,
  Allocation,
  Assignment,
  AssignmentItem,
} = require('../src/models');
const { setMockSmsTestHook } = require('../src/services/smsService');
const { setTestEmailTransport } = require('../src/services/emailService');
const { migrateLegacyCampaignData } = require('../src/scripts/migrateRemoveCampaigns');
const { normalizeArabicText } = require('../src/utils/arabicSearch');
const { setTestClock, resetTestClock } = require('../src/utils/clock');

process.env.NODE_ENV = 'test';

let replSet;
let app;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri('amana_test_main');
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  app = createApp();
}, 120000);

afterAll(async () => {
  resetTestClock();
  setTestEmailTransport(null);
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (replSet) {
    await replSet.stop();
  }
});

describe('AMANA Complete Project Acceptance & Security Suite (No Campaigns, Bulk Assign, Multi-Admin, Email, In-Kind)', () => {
  let superAdminToken = '';
  let superAdminId = '';
  let financeAdminToken = '';
  let financeAdminId = '';
  let distAToken = '';
  let distAId = '';
  let distBToken = '';
  let distBId = '';

  let kaffarahDonationId = '';
  let zakatDonationId = '';
  let sadaqahDonationId = '';
  let ramadanPackagesDonationId = '';
  let kaffarahTypeId = '';

  let benReq1Id = '';
  let benReqRejectId = '';
  let approvedBen1Id = '';
  let approvedBen2Id = '';
  const extraApprovedBenIds = [];

  let allocation1Id = '';
  let allocation2Id = '';
  let asg1ItemId = '';
  let asg2ItemId = '';
  let bulkCashAsgId = '';
  let bulkCashItemIds = [];
  let bulkPackagesAsgId = '';
  let dsb1Id = '';
  let lastMockOtp = '';
  const capturedEmails = [];

  beforeEach(() => {
    setTestEmailTransport(async (mail) => {
      capturedEmails.push(mail);
      return { ok: true, messageId: `mock-${capturedEmails.length}` };
    });
  });

  test('1. Super Admin bootstrap, legacy campaign removal & idempotent historical migration', async () => {
    const statusRes = await request(app).get('/api/auth/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.needsAdminBootstrap).toBe(true);

    const bootRes = await request(app).post('/api/auth/bootstrap-admin').send({
      name: 'أحمد المدير العام',
      email: 'superadmin@amana.test',
      phone: '01012345678',
      password: 'AdminStrongPassword123',
    });
    expect(bootRes.status).toBe(201);
    superAdminToken = bootRes.body.data.token;
    superAdminId = bootRes.body.data.user.id;
    expect(bootRes.body.data.user.role).toBe('super_admin');

    // Duplicate bootstrap blocked
    const dupBoot = await request(app).post('/api/auth/bootstrap-admin').send({
      name: 'مهاجم',
      email: 'hacker@amana.test',
      phone: '01099999999',
      password: 'Password12345',
    });
    expect(dupBoot.status).toBe(409);

    // Campaign APIs completely removed
    const campGet = await request(app)
      .get('/api/campaigns')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(campGet.status).toBe(404);

    // Seed mock legacy campaign & donation doc with restrictedCampaignId to test idempotent historical preservation
    const db = mongoose.connection.db;
    const legacyCampId = new mongoose.Types.ObjectId();
    await db.collection('campaigns').insertOne({
      _id: legacyCampId,
      name: 'حملة تاريخية قديمة 2025',
      assistanceType: 'general_sadaqah',
    });
    const legacyDonationId = new mongoose.Types.ObjectId();
    await db.collection('donations').insertOne({
      _id: legacyDonationId,
      reference: 'DON-LEGACY-01',
      amount: 1500,
      quantity: 0,
      unitType: 'cash',
      unitLabel: 'ج.م',
      donationTypeKey: 'general_sadaqah',
      donorName: 'متبرع قديم',
      paymentMethod: 'cash',
      status: 'completed',
      restrictedCampaignId: legacyCampId,
      createdBy: new mongoose.Types.ObjectId(superAdminId),
    });

    const mig1 = await migrateLegacyCampaignData();
    expect(mig1.stats.donationsMigrated).toBeGreaterThanOrEqual(1);
    const mig2 = await migrateLegacyCampaignData(); // Idempotent second run
    expect(mig2.stats.donationsMigrated).toBe(0);

    const preserved = await Donation.findById(legacyDonationId).lean();
    expect(String(preserved.legacyCampaignId)).toBe(String(legacyCampId));
    expect(preserved.legacyCampaignName).toBe('حملة تاريخية قديمة 2025');
    expect(preserved.amount).toBe(1500);
    // Clean up legacy test donation & collection so report math matches exact test donations below
    await Donation.deleteOne({ _id: legacyDonationId });
    await db.collection('campaigns').deleteOne({ _id: legacyCampId });
  });

  test('2. Multi-Admin RBAC, Email Verification, SMTP failure handling, Permissions & Password Reset', async () => {
    // Test SMTP failure does not falsely claim success or leave broken pending account
    setTestEmailTransport(async () => ({ ok: false, error: 'SMTP Relay Timeout' }));
    const failedInvite = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'مدير لن يكتمل',
        email: 'failmail@amana.test',
        phone: '01033334444',
        password: 'Password1234',
        permissions: ['MANAGE_DONATIONS'],
      });
    expect(failedInvite.status).toBe(502);
    const existsAfterFail = await User.exists({ email: 'failmail@amana.test' });
    expect(existsAfterFail).toBeFalsy();

    // Restore mock SMTP hook
    setTestEmailTransport(async (mail) => {
      capturedEmails.push(mail);
      return { ok: true, messageId: `mock-${capturedEmails.length}` };
    });

    // Invite Finance Admin with subset of permissions
    const inviteRes = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'مدير المالية',
        email: 'finance@amana.test',
        phone: '01022223333',
        password: 'FinancePass123',
        permissions: ['MANAGE_DONATIONS', 'MANAGE_ALLOCATIONS', 'MANAGE_ASSIGNMENTS', 'VIEW_REPORTS'],
      });
    expect(inviteRes.status).toBe(201);
    expect(inviteRes.body.data.status).toBe('pending_verification');
    expect(inviteRes.body.data.emailVerified).toBe(false);
    financeAdminId = inviteRes.body.data.id;

    // Cannot login before verification + activation
    const preVerifyLogin = await request(app).post('/api/auth/login').send({
      email: 'finance@amana.test',
      password: 'FinancePass123',
    });
    expect(preVerifyLogin.status).toBe(403);

    // Cannot activate BEFORE email verification
    const prematureAct = await request(app)
      .patch(`/api/admins/${financeAdminId}/activate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(prematureAct.status).toBe(400);

    // Grab verification token sent via SMTP
    const verMail = capturedEmails.find((m) => m.to === 'finance@amana.test' && m.emailType === 'EMAIL_VERIFICATION');
    expect(verMail).toBeTruthy();
    expect(verMail.token).toBeTruthy();

    // Verify email
    const verRes = await request(app).post('/api/auth/verify-email').send({
      email: 'finance@amana.test',
      token: verMail.token,
    });
    expect(verRes.status).toBe(200);
    expect(verRes.body.data.verified).toBe(true);

    // Replay same verification token blocked
    const replayVer = await request(app).post('/api/auth/verify-email').send({
      email: 'finance@amana.test',
      token: verMail.token,
    });
    expect(replayVer.status).toBe(400);

    // Super Admin activates Finance Admin after verification
    const actRes = await request(app)
      .patch(`/api/admins/${financeAdminId}/activate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(actRes.status).toBe(200);
    expect(actRes.body.data.status).toBe('active');

    // Finance Admin logs in
    const finLogin = await request(app).post('/api/auth/login').send({
      email: 'finance@amana.test',
      password: 'FinancePass123',
    });
    expect(finLogin.status).toBe(200);
    financeAdminToken = finLogin.body.data.token;

    // Allowed action (view reports) succeeds, unauthorized actions (manage admins / settings) return 403
    const allowedRep = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(allowedRep.status).toBe(200);

    const forbiddenAdminMgmt = await request(app)
      .get('/api/admins')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(forbiddenAdminMgmt.status).toBe(403);

    // Finance Admin cannot deactivate Super Admin even if granted MANAGE_ADMINS
    await request(app)
      .patch(`/api/admins/${financeAdminId}/permissions`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        permissions: ['MANAGE_DONATIONS', 'MANAGE_ALLOCATIONS', 'MANAGE_ASSIGNMENTS', 'VIEW_REPORTS', 'MANAGE_ADMINS'],
      });
    // Effect is immediate on next request!
    const nowAllowedAdmins = await request(app)
      .get('/api/admins')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(nowAllowedAdmins.status).toBe(200);

    const tryDeactivateSuper = await request(app)
      .patch(`/api/admins/${superAdminId}/deactivate`)
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(tryDeactivateSuper.status).toBe(403);

    // Super Admin cannot deactivate the LAST active Super Admin
    const tryDeactivateSelf = await request(app)
      .patch(`/api/admins/${superAdminId}/deactivate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(tryDeactivateSelf.status).toBe(400);

    // Anti-enumeration Forgot Password check (identical response for missing & existing emails)
    const fpMissing = await request(app)
      .post('/api/auth/request-password-reset')
      .send({ email: 'nonexistent@amana.test' });
    const fpExisting = await request(app)
      .post('/api/auth/request-password-reset')
      .send({ email: 'finance@amana.test' });
    expect(fpMissing.status).toBe(200);
    expect(fpExisting.status).toBe(200);
    expect(fpMissing.body.message).toBe(fpExisting.body.message);

    const resetMail = capturedEmails.find((m) => m.to === 'finance@amana.test' && m.emailType === 'PASSWORD_RESET');
    expect(resetMail).toBeTruthy();

    const doReset = await request(app).post('/api/auth/reset-password').send({
      email: 'finance@amana.test',
      resetToken: resetMail.token,
      newPassword: 'FinanceNewPass999',
    });
    expect(doReset.status).toBe(200);

    // Old active token immediately rejected after password reset
    const oldTokCheck = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(oldTokCheck.status).toBe(401);

    // Single-use reset token replay fails
    const replayReset = await request(app).post('/api/auth/reset-password').send({
      email: 'finance@amana.test',
      resetToken: resetMail.token,
      newPassword: 'AnotherPassword999',
    });
    expect(replayReset.status).toBe(400);

    // Login with new password works
    const newFinLogin = await request(app).post('/api/auth/login').send({
      email: 'finance@amana.test',
      password: 'FinanceNewPass999',
    });
    expect(newFinLogin.status).toBe(200);
    financeAdminToken = newFinLogin.body.data.token;

    // Create 2 Distributors
    const distARes = await request(app)
      .post('/api/distributors')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'أحمد المندوب',
        email: 'dista@amana.test',
        phone: '01112345678',
        password: 'DistPassword123',
        governorate: 'القاهرة',
      });
    expect(distARes.status).toBe(201);
    distAId = distARes.body.data.id;

    const distBRes = await request(app)
      .post('/api/distributors')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'خالد المندوب',
        email: 'distb@amana.test',
        phone: '01212345678',
        password: 'DistPassword123',
        governorate: 'الجيزة',
      });
    expect(distBRes.status).toBe(201);
    distBId = distBRes.body.data.id;

    const loginA = await request(app).post('/api/auth/login').send({
      email: 'dista@amana.test',
      password: 'DistPassword123',
    });
    distAToken = loginA.body.data.token;

    const loginB = await request(app).post('/api/auth/login').send({
      email: 'distb@amana.test',
      password: 'DistPassword123',
    });
    distBToken = loginB.body.data.token;
  });

  test('3. Cash & In-Kind Donations, Authoritative Balances & Delete Protection (No Campaigns)', async () => {
    const typesRes = await request(app)
      .get('/api/donation-types')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(typesRes.status).toBe(200);
    const kaffarahType = typesRes.body.data.find((t) => t.key === 'kaffarah');
    const ramadanPkgType = typesRes.body.data.find((t) => t.key === 'ramadan_food_packages');
    expect(kaffarahType).toBeTruthy();
    expect(ramadanPkgType).toBeTruthy();
    expect(ramadanPkgType.unitType).toBe('in_kind');
    kaffarahTypeId = kaffarahType._id;

    // 20,000 EGP Kaffarah donation (directly without campaign)
    const d1 = await request(app)
      .post('/api/donations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        amount: 20000,
        donationTypeKey: 'kaffarah',
        donorName: 'الحاج محمود',
        paymentMethod: 'bank_transfer',
        description: 'تبرع كفارة يمين مباشر',
      });
    expect(d1.status).toBe(201);
    kaffarahDonationId = d1.body.data._id;

    // 10,000 EGP Zakat Al-Mal donation
    const d2 = await request(app)
      .post('/api/donations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        amount: 10000,
        donationTypeKey: 'zakat_al_mal',
        donorName: 'فاعل خير',
        paymentMethod: 'cash',
      });
    expect(d2.status).toBe(201);
    zakatDonationId = d2.body.data._id;

    // 5,000 EGP General Sadaqah donation (unrestricted)
    const d3 = await request(app)
      .post('/api/donations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        amount: 5000,
        donationTypeKey: 'general_sadaqah',
        donorName: 'صدقة جارية',
        paymentMethod: 'instapay',
      });
    expect(d3.status).toBe(201);
    sadaqahDonationId = d3.body.data._id;

    // 150 In-Kind Ramadan Food Packages
    const d4 = await request(app)
      .post('/api/donations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        quantity: 150,
        donationTypeKey: 'ramadan_food_packages',
        donorName: 'شركة الخير الغذائية',
        paymentMethod: 'in_kind_delivery',
        description: 'توريد 150 كرتونة رمضان',
      });
    expect(d4.status).toBe(201);
    expect(d4.body.data.unitType).toBe('in_kind');
    expect(d4.body.data.quantity).toBe(150);
    ramadanPackagesDonationId = d4.body.data._id;

    // Cannot delete used donation type
    const delType = await request(app)
      .delete(`/api/donation-types/${kaffarahTypeId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(delType.status).toBe(409);

    // Check authoritative balances endpoint
    const balRes = await request(app)
      .get('/api/donations/balances')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(balRes.status).toBe(200);
    const kaffBal = balRes.body.data.find((t) => t.assistanceType === 'kaffarah');
    const pkgBal = balRes.body.data.find((t) => t.assistanceType === 'ramadan_food_packages');
    expect(kaffBal.totalReceived).toBe(20000);
    expect(kaffBal.availableToAllocate).toBe(20000);
    expect(pkgBal.totalReceivedQty).toBe(150);
    expect(pkgBal.availableToAllocateQty).toBe(150);
  });

  test('4. Distributor beneficiary registration, duplicate detection, approval & 120 approved beneficiaries setup', async () => {
    const sub1 = await request(app)
      .post('/api/beneficiary-requests')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({
        requestType: 'ADD_NEW_BENEFICIARY',
        fullName: 'محمد أحمد عطوة',
        phone: '01055551111',
        nationalId: '29001011234567',
        governorate: 'القاهرة',
        cityDistrict: 'المطرية',
        detailedAddress: 'شارع التروللي',
        familySize: 4,
        socialCondition: 'أسرة متعففة',
        economicCondition: 'دخل محدود',
        conditions: ['poor', 'orphan'],
        caseDescription: 'يعول أطفالاً أيتاماً',
      });
    expect(sub1.status).toBe(201);
    benReq1Id = sub1.body.data.id;

    // Info request + resubmit + approve
    await request(app)
      .patch(`/api/admin/beneficiary-requests/${benReq1Id}/request-information`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ requestedInfoNotes: 'تأكيد العنوان' });

    await request(app)
      .patch(`/api/beneficiary-requests/${benReq1Id}/resubmit`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ detailedAddress: 'شارع التروللي - عمارة 12' });

    const appRes = await request(app)
      .patch(`/api/admin/beneficiary-requests/${benReq1Id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ reviewNotes: 'مستحق ومعتمد' });
    expect(appRes.status).toBe(200);
    approvedBen1Id = appRes.body.data.beneficiary.id;

    // Duplicate detection & rejection
    const dupSub = await request(app)
      .post('/api/beneficiary-requests')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({
        requestType: 'ADD_NEW_BENEFICIARY',
        fullName: 'محمد أحمد عطوة المكرر',
        phone: '01055551111',
        nationalId: '29001011234567',
        governorate: 'القاهرة',
        cityDistrict: 'المطرية',
        detailedAddress: 'شارع آخر',
        conditions: ['poor'],
      });
    benReqRejectId = dupSub.body.data.id;
    const rejRes = await request(app)
      .patch(`/api/admin/beneficiary-requests/${benReqRejectId}/reject`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ rejectionReason: 'طلب مكرر' });
    expect(rejRes.status).toBe(200);

    // Create Ben2 as PENDING_REVIEW -> direct allocation blocked before approval
    const ben2Pending = await request(app)
      .post('/api/beneficiaries')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        fullName: 'محمود عطوة حسن',
        primaryPhone: '01066662222',
        nationalId: '29102021234568',
        governorate: 'الجيزة',
        cityDistrict: 'إمبابة',
        detailedAddress: 'شارع الوحدة',
        conditions: ['widow', 'low_income'],
        eligibilityStatus: 'PENDING_REVIEW',
      });
    approvedBen2Id = ben2Pending.body.data.id;

    const blockedAlloc = await request(app)
      .post('/api/allocations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        beneficiaryId: approvedBen2Id,
        assistanceType: 'kaffarah',
        allocatedAmount: 3000,
      });
    expect(blockedAlloc.status).toBe(400);

    await request(app)
      .patch(`/api/beneficiaries/${approvedBen2Id}/eligibility`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ eligibilityStatus: 'APPROVED', decisionReason: 'استحقاق مؤكد' });

    // Seed 1,050 beneficiaries (with 120 approved for 100-beneficiary bulk test + 1,050 manual search scale)
    const sampleFam = await Family.findOne().lean();
    const bulkDocs = [];
    for (let i = 0; i < 1050; i++) {
      const name = `مستفيد إضافي رقم ${i}`;
      bulkDocs.push({
        beneficiaryCode: `BEN-BULK-${String(i).padStart(5, '0')}`,
        familyId: sampleFam._id,
        fullName: name,
        fullNameNormalized: normalizeArabicText(name),
        phone: `010${String(10000000 + i).slice(0, 8)}`,
        governorate: 'القاهرة',
        cityDistrict: 'عين شمس',
        address: 'عنوان اختبار',
        economicSituation: 'دخل محدود',
        socialStatus: 'متزوج',
        conditions: ['poor'],
        eligibilityStatus: 'APPROVED',
        beneficiaryStatus: 'active',
        createdBy: superAdminId,
      });
    }
    const inserted = await Beneficiary.insertMany(bulkDocs);
    for (let i = 0; i < 120; i++) {
      extraApprovedBenIds.push(String(inserted[i]._id));
    }
  });

  test('5. Direct Bulk Assignments (1, 20 @ 250 EGP, 100 @ 1 In-Kind Package, Multi-Source, Restricted Guard, Concurrency Lock, Reassignment)', async () => {
    // 5a. Standalone allocations + legacy-style assignment for ben1 (4000 Kaffarah) & ben2 (3000 Kaffarah)
    const al1 = await request(app)
      .post('/api/allocations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        beneficiaryId: approvedBen1Id,
        assistanceType: 'kaffarah',
        allocatedAmount: 4000,
      });
    expect(al1.status).toBe(201);
    allocation1Id = al1.body.data._id;

    const al2 = await request(app)
      .post('/api/allocations')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        beneficiaryId: approvedBen2Id,
        assistanceType: 'kaffarah',
        allocatedAmount: 3000,
      });
    expect(al2.status).toBe(201);
    allocation2Id = al2.body.data._id;

    const asg1 = await request(app)
      .post('/api/assignments')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        distributorId: distAId,
        items: [{ allocationId: allocation1Id, approvedAmount: 4000 }],
      });
    expect(asg1.status).toBe(201);
    asg1ItemId = asg1.body.data.items[0]._id;

    const asg2 = await request(app)
      .post('/api/assignments')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        distributorId: distBId,
        items: [{ allocationId: allocation2Id, approvedAmount: 3000 }],
      });
    expect(asg2.status).toBe(201);
    asg2ItemId = asg2.body.data.items[0]._id;

    // 5b. Duplicate beneficiary inside same bulk assignment rejected
    const dupBulk = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        assistanceType: 'general_sadaqah',
        distributorId: distAId,
        commonAmount: 250,
        items: [
          { beneficiaryId: extraApprovedBenIds[0], amount: 250 },
          { beneficiaryId: extraApprovedBenIds[0], amount: 250 },
        ],
      });
    expect(dupBulk.status).toBe(400);

    // 5c. Restricted source violation blocked (cannot use Zakat Al-Mal to fund Kaffarah)
    const restrictedMixFail = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        assistanceType: 'kaffarah',
        distributorId: distAId,
        items: [{ beneficiaryId: extraApprovedBenIds[0], amount: 500 }],
        fundingSources: [{ assistanceType: 'zakat_al_mal', amount: 500 }],
      });
    expect(restrictedMixFail.status).toBe(400);

    // 5d. Direct Bulk Assignment: 20 beneficiaries @ 250 EGP each = 5,000 EGP (using General Sadaqah + Kaffarah breakdown -> wait: Kaffarah cannot co-fund general_sadaqah, but General Sadaqah CAN co-fund Kaffarah!)
    // Use 4,000 EGP Kaffarah + 1,000 EGP General Sadaqah to fund 20 Kaffarah items @ 250 EGP = 5,000 EGP!
    const items20 = extraApprovedBenIds.slice(0, 20).map((id) => ({
      beneficiaryId: id,
      amount: 250,
    }));
    const bulk20Res = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        assistanceType: 'kaffarah',
        distributorId: distAId,
        commonAmount: 250,
        items: items20,
        fundingSources: [
          { assistanceType: 'kaffarah', amount: 4000 },
          { assistanceType: 'general_sadaqah', amount: 1000 },
        ],
        notes: 'صرف جماعي لعدد 20 أسرة',
      });
    expect(bulk20Res.status).toBe(201);
    expect(bulk20Res.body.data.assignment.totalBeneficiaries).toBe(20);
    expect(bulk20Res.body.data.assignment.totalAmount).toBe(5000);
    expect(bulk20Res.body.data.items.length).toBe(20);
    bulkCashAsgId = bulk20Res.body.data.assignment._id;
    bulkCashItemIds = bulk20Res.body.data.items.map((it) => it._id);

    // 5e. Direct Bulk Assignment: 100 beneficiaries @ 1 Ramadan Food Package = 100 cartons (in_kind)
    const items100 = extraApprovedBenIds.slice(20, 120).map((id) => ({
      beneficiaryId: id,
      quantity: 1,
    }));
    const bulk100Res = await request(app)
      .post('/api/assignments/bulk')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        assistanceType: 'ramadan_food_packages',
        distributorId: distBId,
        commonQuantity: 1,
        items: items100,
        notes: 'توزيع 100 كرتونة رمضان دفعة واحدة',
      });
    expect(bulk100Res.status).toBe(201);
    expect(bulk100Res.body.data.assignment.unitType).toBe('in_kind');
    expect(bulk100Res.body.data.assignment.totalBeneficiaries).toBe(100);
    expect(bulk100Res.body.data.assignment.totalQuantity).toBe(100);
    expect(bulk100Res.body.data.items.length).toBe(100);
    bulkPackagesAsgId = bulk100Res.body.data.assignment._id;

    // Check remaining Ramadan Packages balance is 50 (150 - 100)
    const balAfter100 = await request(app)
      .get('/api/donations/balances?assistanceType=ramadan_food_packages')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(balAfter100.body.data[0].availableToAllocateQty).toBe(50);

    // 5f. Concurrent over-balance protection test: remaining Ramadan packages = 50, fire two 40-package bulk assignments concurrently -> only 1 succeeds!
    const [conc1, conc2] = await Promise.all([
      request(app)
        .post('/api/assignments/bulk')
        .set('Authorization', `Bearer ${financeAdminToken}`)
        .send({
          assistanceType: 'ramadan_food_packages',
          items: extraApprovedBenIds.slice(0, 40).map((id) => ({ beneficiaryId: id, quantity: 1 })),
        }),
      request(app)
        .post('/api/assignments/bulk')
        .set('Authorization', `Bearer ${financeAdminToken}`)
        .send({
          assistanceType: 'ramadan_food_packages',
          items: extraApprovedBenIds.slice(40, 80).map((id) => ({ beneficiaryId: id, quantity: 1 })),
        }),
    ]);
    const concStatuses = [conc1.status, conc2.status].sort();
    expect(concStatuses).toEqual([201, 400]);

    // 5g. Reassign 2 incomplete items from bulkCashAsgId to distB
    const reassignRes = await request(app)
      .post(`/api/assignments/${bulkCashAsgId}/reassign`)
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .send({
        newDistributorId: distBId,
        itemIds: bulkCashItemIds.slice(0, 2),
        instructions: 'متابعة الصرف في الجيزة',
      });
    expect(reassignRes.status).toBe(200);
    expect(reassignRes.body.data.reassignedCount).toBe(2);

    const detailsRes = await request(app)
      .get(`/api/assignments/${bulkCashAsgId}`)
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(detailsRes.status).toBe(200);
    expect(detailsRes.body.data.items.filter((i) => i.distributorId === distBId).length).toBe(2);
    expect(detailsRes.body.data.items.filter((i) => i.distributorId === distAId).length).toBe(18);
  });

  test('6. Custody transfers (cash & in-kind), manual minimal search, OTP/NONE disbursement, receipts & reports', async () => {
    // Custody cash & in-kind transfers (campaign-free)
    const trA = await request(app)
      .post('/api/custody/transfer')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        distributorId: distAId,
        assistanceType: 'kaffarah',
        amount: 6000,
      });
    expect(trA.status).toBe(201);

    const trB = await request(app)
      .post('/api/custody/transfer')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        distributorId: distBId,
        assistanceType: 'kaffarah',
        amount: 5000,
      });
    expect(trB.status).toBe(201);

    // Manual minimal search isolation check across 1,050+ records
    const emptySearch = await request(app)
      .get('/api/beneficiaries/search?q=&page=1&limit=20')
      .set('Authorization', `Bearer ${distAToken}`);
    expect(emptySearch.status).toBe(200);
    expect(emptySearch.body.data.length).toBe(0);

    const distSearch = await request(app)
      .get(`/api/beneficiaries/search?q=${encodeURIComponent('محمد أحمد')}&page=1&limit=20`)
      .set('Authorization', `Bearer ${distAToken}`);
    expect(distSearch.status).toBe(200);
    expect(distSearch.body.data[0].id).toBe(approvedBen1Id);
    expect(distSearch.body.data[0].phone).toBeUndefined();

    // Super Admin search works cleanly (regression check for isAdminRole)
    const superAdminScaleSearch = await request(app)
      .get(`/api/beneficiaries/search?q=${encodeURIComponent('مستفيد إضافي')}&page=2&limit=20`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(superAdminScaleSearch.status).toBe(200);
    expect(superAdminScaleSearch.body.data.length).toBe(20);
    expect(superAdminScaleSearch.body.pagination.total).toBe(1050);

    // Disburse ben1 via OTP
    setMockSmsTestHook(({ code }) => {
      lastMockOtp = code;
    });

    const startRes = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ assignmentItemId: asg1ItemId });
    expect(startRes.status).toBe(201);
    dsb1Id = startRes.body.data.disbursement.id;

    await request(app)
      .post(`/api/disbursements/${dsb1Id}/verify-otp`)
      .set('Authorization', `Bearer ${distAToken}`)
      .send({ code: lastMockOtp });

    const [h1, h2] = await Promise.all([
      request(app)
        .post(`/api/disbursements/${dsb1Id}/confirm-handover`)
        .set('Authorization', `Bearer ${distAToken}`)
        .send({ physicalHandoverConfirmed: true }),
      request(app)
        .post(`/api/disbursements/${dsb1Id}/confirm-handover`)
        .set('Authorization', `Bearer ${distAToken}`)
        .send({ physicalHandoverConfirmed: true }),
    ]);
    expect([h1.status, h2.status].sort()).toEqual([200, 409]);

    // Switch verification policy to NONE & disburse ben2 via distB
    await request(app)
      .patch('/api/settings/verification-policy')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ defaultVerificationMethod: 'NONE', requireAdminApprovalForUnverified: false });

    const start2 = await request(app)
      .post('/api/disbursements/start')
      .set('Authorization', `Bearer ${distBToken}`)
      .send({ assignmentItemId: asg2ItemId });
    const handover2 = await request(app)
      .post(`/api/disbursements/${start2.body.data.disbursement.id}/confirm-handover`)
      .set('Authorization', `Bearer ${distBToken}`)
      .send({ physicalHandoverConfirmed: true });
    expect(handover2.status).toBe(200);

    // Overview report & bulk assignment report & traceability (No Campaigns!)
    const overview = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(overview.status).toBe(200);
    expect(overview.body.data.financialSummary.totalDonations).toBe(35000);
    expect(overview.body.data.financialSummary.netDistributed).toBe(7000);
    expect(overview.body.data.financialSummary.heldByDistributors).toBe(4000);
    expect(overview.body.data.financialSummary.reconciliationBalanced).toBe(true);
    expect(Array.isArray(overview.body.data.donationBalancesByType)).toBe(true);

    const bulkRep = await request(app)
      .get('/api/reports/bulk-assignments')
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(bulkRep.status).toBe(200);
    expect(bulkRep.body.data.length).toBeGreaterThanOrEqual(4);

    const trace = await request(app)
      .get(`/api/reports/trace/${dsb1Id}`)
      .set('Authorization', `Bearer ${financeAdminToken}`);
    expect(trace.status).toBe(200);
    expect(trace.body.data.originalDonations[0].donation.donorName).toBe('الحاج محمود');

    // Excel RTL export
    const excelRes = await request(app)
      .get('/api/reports/export/excel?reportType=overview')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const data = [];
        res.on('data', (chunk) => data.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(data)));
      });
    expect(excelRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(excelRes.body);
    expect(wb.worksheets[0].views[0].rightToLeft).toBe(true);

    // PDF export
    const pdfRes = await request(app)
      .get('/api/reports/export/pdf')
      .set('Authorization', `Bearer ${financeAdminToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const data = [];
        res.on('data', (chunk) => data.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(data)));
      });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.body.slice(0, 4).toString()).toBe('%PDF');
  });
});
