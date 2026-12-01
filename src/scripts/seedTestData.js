const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { connectDatabase } = require('../config/db');
const { ensureInitialSeedData } = require('../services/authService');
const {
  User,
  Family,
  FamilyMember,
  Beneficiary,
  BeneficiaryCase,
  BeneficiaryRequest,
  Donation,
  Allocation,
  Assignment,
  AssignmentItem,
  CustodyTransaction,
  Disbursement,
  DeliveryAttempt,
  Receipt,
  FinancialLedger,
} = require('../models');
const {
  ROLES,
  getEconomicStatusLabelAr,
  getSocialStatusLabelAr,
  getPrimaryCaseTypeLabelAr,
} = require('../constants/amana');
const {
  hashNationalId,
  encryptSensitiveField,
  generateReference,
} = require('../utils/crypto');
const { normalizeArabicText } = require('../utils/arabicSearch');

const TEST_DISTRIBUTORS = [
  {
    seedKey: 'seed_dist_01',
    code: 'DST-TST-01',
    name: 'طارق السيد عبد الرحمن',
    email: 'dist.tariq@test.amana.local',
    phone: '01091000001',
    governorate: 'القاهرة',
  },
  {
    seedKey: 'seed_dist_02',
    code: 'DST-TST-02',
    name: 'هشام محمود حسنين',
    email: 'dist.hesham@test.amana.local',
    phone: '01191000002',
    governorate: 'الجيزة',
  },
  {
    seedKey: 'seed_dist_03',
    code: 'DST-TST-03',
    name: 'سمر عبد الفتاح إبراهيم',
    email: 'dist.samar@test.amana.local',
    phone: '01291000003',
    governorate: 'الإسكندرية',
  },
];

const LOCATION_POOL = [
  { governorate: 'القاهرة', cityDistrict: 'المطرية', village: 'عزبة النخل', street: 'شارع التروللي' },
  { governorate: 'الجيزة', cityDistrict: 'إمبابة', village: 'المنيرة', street: 'شارع الوحدة' },
  { governorate: 'الإسكندرية', cityDistrict: 'المنتزه', village: 'المندرة', street: 'شارع جمال عبد الناصر' },
  { governorate: 'الدقهلية', cityDistrict: 'المنصورة', village: 'سندوب', street: 'شارع الجمهورية' },
  { governorate: 'الشرقية', cityDistrict: 'الزقازيق', village: 'الزنكلون', street: 'شارع المحطة' },
  { governorate: 'المنوفية', cityDistrict: 'شبين الكوم', village: 'ميت خلف', street: 'شارع الجلاء' },
  { governorate: 'القليوبية', cityDistrict: 'بنها', village: 'الرملة', street: 'شارع فريد ندا' },
  { governorate: 'أسيوط', cityDistrict: 'ديروط', village: 'صنبو', street: 'شارع النيل' },
  { governorate: 'المنيا', cityDistrict: 'ملوي', village: 'دير البرشا', street: 'شارع العرفاني' },
  { governorate: 'الفيوم', cityDistrict: 'طامية', village: 'فانوس', street: 'شارع السنترال' },
];

const FIRST_NAMES = [
  'فاطمة', 'زينب', 'سعاد', 'نادية', 'هدى', 'أميرة', 'سميرة', 'عائشة', 'مريم', 'كريمة',
  'محمد', 'أحمد', 'إبراهيم', 'مصطفى', 'عبد الله', 'رمضان', 'حسن', 'سيد', 'خالد', 'يوسف',
  'صفاء', 'إيمان', 'رقية', 'حليمة', 'سلوى', 'جمال', 'محمود', 'عمر', 'سعيد', 'كمال',
];

const MIDDLE_NAMES = [
  'عبد الرحمن', 'سليمان', 'حسن', 'عطوة', 'منصور', 'عثمان', 'شعبان', 'درويش', 'زكي', 'صابر',
  'فهمي', 'مرسي', 'طه', 'نصر', 'خليل', 'رضوان', 'بركات', 'شلبي', 'عواد', 'بدوي',
];

const LAST_NAMES = [
  'النجار', 'الحداد', 'السيد', 'الغريب', 'المصري', 'الشافعي', 'العطار', 'الصعيدي', 'الدسوقي', 'المنشاوي',
];

const ECON_CYCLE = ['POOR', 'VERY_POOR', 'LOW_INCOME', 'NO_INCOME', 'UNEMPLOYED', 'LIMITED_INCOME', 'OTHER'];
const SOCIAL_CYCLE = ['WIDOWED', 'MARRIED', 'DIVORCED', 'SINGLE', 'SEPARATED', 'OTHER'];
const CASE_CYCLE = ['ORPHAN', 'CHRONIC_ILLNESS', 'DISABILITY', 'ELDERLY', 'SPECIAL_NEEDS', 'OTHER'];

function assertNotProduction() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('BLOCKED: Test data seeding is strictly forbidden when NODE_ENV=production.');
  }
}

function buildBeneficiaryBlueprint(index) {
  const f = FIRST_NAMES[index % FIRST_NAMES.length];
  const m = MIDDLE_NAMES[(index * 3 + 1) % MIDDLE_NAMES.length];
  const m2 = MIDDLE_NAMES[(index * 5 + 7) % MIDDLE_NAMES.length];
  const l = LAST_NAMES[(index * 2 + 3) % LAST_NAMES.length];
  const fullName = `${f} ${m} ${m2} ${l}`;

  const phonePrefixes = ['010', '011', '012', '015'];
  const prefix = phonePrefixes[index % phonePrefixes.length];
  const phone = `${prefix}77${String(100000 + index).slice(-6)}`;
  const nationalId = `29${String(10 + (index % 80)).padStart(2, '0')}0${(index % 9) + 1}1${String(index + 1).padStart(2, '0')}1234${String((index % 9) + 1)}`;

  const loc = LOCATION_POOL[index % LOCATION_POOL.length];
  const economicStatus = ECON_CYCLE[index % ECON_CYCLE.length];
  const socialStatus = SOCIAL_CYCLE[(index + 1) % SOCIAL_CYCLE.length];
  const primaryCaseType = CASE_CYCLE[(index + 2) % CASE_CYCLE.length];

  let eligibilityStatus = 'APPROVED';
  let beneficiaryStatus = 'active';
  if (index >= 40 && index < 46) {
    eligibilityStatus = 'PENDING_REVIEW';
  } else if (index >= 46 && index < 48) {
    eligibilityStatus = 'SUSPENDED';
    beneficiaryStatus = 'suspended';
  } else if (index >= 48) {
    eligibilityStatus = 'REQUIRES_REASSESSMENT';
  }

  return {
    index,
    seedKey: `seed_ben_${String(index + 1).padStart(3, '0')}`,
    beneficiaryCode: `BEN-TST-${String(index + 1).padStart(5, '0')}`,
    familyIndex: Math.floor(index / 2.5), // Maps 50 beneficiaries cleanly across 20 families
    isHeadOfFamily: index % 2 === 0 || index < 20,
    fullName,
    phone,
    nationalId,
    loc,
    economicStatus,
    socialStatus,
    primaryCaseType,
    eligibilityStatus,
    beneficiaryStatus,
  };
}

async function seedTestData() {
  assertNotProduction();
  await ensureInitialSeedData();

  let actorAdmin = await User.findOne({ role: ROLES.SUPER_ADMIN, status: 'active' }).lean();
  if (!actorAdmin) {
    actorAdmin = await User.findOne({ role: ROLES.ADMIN, status: 'active' }).lean();
  }
  if (!actorAdmin) {
    const hash = await bcrypt.hash('SeedAdmin@2026', 10);
    const created = await User.create({
      code: 'ADM-TST-01',
      name: 'مدير بيانات الاختبار',
      email: 'seed.admin@test.amana.local',
      phone: '01090000099',
      passwordHash: hash,
      role: ROLES.SUPER_ADMIN,
      status: 'active',
      emailVerified: true,
      emailVerifiedAt: new Date(),
      isTestData: true,
      seedKey: 'seed_admin_fallback',
    });
    actorAdmin = created.toObject();
  }

  const distHash = await bcrypt.hash('TestDist@1234', 10);
  const distributors = [];
  for (const d of TEST_DISTRIBUTORS) {
    let existing = await User.findOne({ seedKey: d.seedKey });
    if (!existing) {
      existing = await User.findOne({ email: d.email });
    }
    if (!existing) {
      existing = await User.create({
        code: d.code,
        name: d.name,
        email: d.email,
        phone: d.phone,
        governorate: d.governorate,
        passwordHash: distHash,
        role: ROLES.DISTRIBUTOR,
        status: 'active',
        emailVerified: true,
        emailVerifiedAt: new Date(),
        isTestData: true,
        seedKey: d.seedKey,
      });
    }
    distributors.push(existing);
  }

  // Create 20 realistic test families idempotently
  const families = [];
  for (let fIdx = 0; fIdx < 20; fIdx++) {
    const fSeedKey = `seed_fam_${String(fIdx + 1).padStart(3, '0')}`;
    const existingFam = await Family.findOne({ seedKey: fSeedKey });
    if (existingFam) {
      families.push(existingFam);
      continue;
    }

    const headBlueprint = buildBeneficiaryBlueprint(fIdx);
    const famNid = `28${String(20 + fIdx).padStart(2, '0')}04151234${String((fIdx % 8) + 1)}2`;
    const family = await Family.create({
      familyCode: `FAM-TST-${String(fIdx + 1).padStart(5, '0')}`,
      headName: headBlueprint.fullName,
      headNameNormalized: normalizeArabicText(headBlueprint.fullName),
      nationalIdHash: hashNationalId(famNid),
      nationalIdEncrypted: encryptSensitiveField(famNid),
      nationalIdLast4: famNid.slice(-4),
      primaryPhone: headBlueprint.phone,
      governorate: headBlueprint.loc.governorate,
      cityDistrict: headBlueprint.loc.cityDistrict,
      village: headBlueprint.loc.village,
      detailedAddress: `${headBlueprint.loc.street} - منزل رقم ${10 + fIdx}`,
      membersCount: 2 + (fIdx % 5),
      economicStatus: headBlueprint.economicStatus,
      economicSituation: getEconomicStatusLabelAr(headBlueprint.economicStatus),
      socialStatus: headBlueprint.socialStatus,
      housingInfo: fIdx % 2 === 0 ? 'سكن إيجار قديم' : 'منزل ريفي مشترك',
      isTestData: true,
      seedKey: fSeedKey,
      createdBy: actorAdmin._id,
    });

    await FamilyMember.create([
      {
        familyId: family._id,
        fullName: `${FIRST_NAMES[(fIdx + 5) % FIRST_NAMES.length]} ${headBlueprint.fullName.split(' ').slice(1).join(' ')}`,
        fullNameNormalized: normalizeArabicText(headBlueprint.fullName),
        relationship: fIdx % 2 === 0 ? 'ابن / ابنة' : 'زوج / زوجة',
        ageOrBirthDate: String(8 + (fIdx % 14)),
        gender: fIdx % 2 === 0 ? 'male' : 'female',
        assistanceInfo: 'طالب بالمرحلة الإعدادية',
        isTestData: true,
        createdBy: actorAdmin._id,
      },
    ]);

    families.push(family);
  }

  // Create 50 realistic test beneficiaries idempotently
  const testBeneficiaries = [];
  for (let i = 0; i < 50; i++) {
    const bp = buildBeneficiaryBlueprint(i);
    const existingBen = await Beneficiary.findOne({ seedKey: bp.seedKey });
    if (existingBen) {
      testBeneficiaries.push(existingBen);
      continue;
    }

    const family = families[bp.familyIndex % families.length];
    const ben = await Beneficiary.create({
      beneficiaryCode: bp.beneficiaryCode,
      familyId: family._id,
      fullName: bp.fullName,
      fullNameNormalized: normalizeArabicText(bp.fullName),
      isHeadOfFamily: bp.isHeadOfFamily,
      nationalIdHash: hashNationalId(bp.nationalId),
      nationalIdEncrypted: encryptSensitiveField(bp.nationalId),
      nationalIdLast4: bp.nationalId.slice(-4),
      phone: bp.phone,
      governorate: bp.loc.governorate,
      cityDistrict: bp.loc.cityDistrict,
      village: bp.loc.village,
      address: `${bp.loc.street} - الدور ${(i % 4) + 1} - شقة ${(i % 8) + 1}`,
      economicStatus: bp.economicStatus,
      socialStatus: bp.socialStatus,
      primaryCaseType: bp.primaryCaseType,
      economicSituation: getEconomicStatusLabelAr(bp.economicStatus),
      eligibilityStatus: bp.eligibilityStatus,
      beneficiaryStatus: bp.beneficiaryStatus,
      assessmentDate: new Date(),
      reviewDate: bp.eligibilityStatus !== 'PENDING_REVIEW' ? new Date() : undefined,
      reviewedBy: bp.eligibilityStatus !== 'PENDING_REVIEW' ? actorAdmin._id : undefined,
      decisionReason:
        bp.eligibilityStatus === 'APPROVED'
          ? 'حالة مستحقة بعد البحث الميداني'
          : bp.eligibilityStatus === 'SUSPENDED'
          ? 'موقوف مؤقتاً لحين مراجعة الأوراق'
          : bp.eligibilityStatus === 'REQUIRES_REASSESSMENT'
          ? 'يلزم إعادة تقييم سنوية'
          : '',
      isTestData: true,
      seedKey: bp.seedKey,
      createdBy: actorAdmin._id,
    });

    await BeneficiaryCase.create({
      beneficiaryId: ben._id,
      familyId: family._id,
      caseType: bp.primaryCaseType,
      description: `ملف حالة (${getPrimaryCaseTypeLabelAr(bp.primaryCaseType)}) - ${getEconomicStatusLabelAr(bp.economicStatus)}`,
      eligibilityStatus: bp.eligibilityStatus,
      reviewerId: bp.eligibilityStatus !== 'PENDING_REVIEW' ? actorAdmin._id : undefined,
      submittedBy: distributors[i % distributors.length]._id,
      isTestData: true,
    });

    testBeneficiaries.push(ben);
  }

  // Create 8 realistic pending / review / rejected BeneficiaryRequests for testing admin queue & approvals
  const REQUEST_SPECS = [
    { status: 'PENDING_REVIEW', name: 'نوال محمد عبد القادر', econ: 'VERY_POOR', soc: 'WIDOWED', cas: 'ORPHAN', gov: 'القاهرة', dist: 'عين شمس' },
    { status: 'PENDING_REVIEW', name: 'صلاح الدين عبد العزيز حسن', econ: 'NO_INCOME', soc: 'MARRIED', cas: 'CHRONIC_ILLNESS', gov: 'الجيزة', dist: 'بولاق الدكرور' },
    { status: 'PENDING_REVIEW', name: 'أماني عبد النبي فرج', econ: 'POOR', soc: 'DIVORCED', cas: 'SPECIAL_NEEDS', gov: 'الإسكندرية', dist: 'محرم بك' },
    { status: 'PENDING_REVIEW', name: 'سيد عبد المطلب رضوان', econ: 'UNEMPLOYED', soc: 'MARRIED', cas: 'DISABILITY', gov: 'الدقهلية', dist: 'طلخا' },
    { status: 'UNDER_REVIEW', name: 'بثينة عبد الحميد توفيق', econ: 'LIMITED_INCOME', soc: 'WIDOWED', cas: 'ELDERLY', gov: 'الشرقية', dist: 'بلبيس' },
    { status: 'UNDER_REVIEW', name: 'عماد الدين شوقي كامل', econ: 'LOW_INCOME', soc: 'SEPARATED', cas: 'CHRONIC_ILLNESS', gov: 'المنوفية', dist: 'أشمون' },
    { status: 'NEEDS_MORE_INFORMATION', name: 'حنان مصطفى زغلول', econ: 'POOR', soc: 'WIDOWED', cas: 'ORPHAN', gov: 'القليوبية', dist: 'شبرا الخيمة', msg: 'يرجى إرفاق صورة البطاقة وشهادة الوفاة' },
    { status: 'REJECTED', name: 'طلب اختبار مرفوض - سمير توفيق', econ: 'OTHER', soc: 'SINGLE', cas: 'OTHER', gov: 'الفيوم', dist: 'سنورس', rej: 'عدم استيفاء معايير الاستحقاق بعد البحث' },
  ];

  let seededRequestsCount = 0;
  for (let idx = 0; idx < REQUEST_SPECS.length; idx++) {
    const spec = REQUEST_SPECS[idx];
    const reqSeedKey = `seed_req_${String(idx + 1).padStart(3, '0')}`;
    const existsReq = await BeneficiaryRequest.exists({ seedKey: reqSeedKey });
    if (existsReq) continue;

    await BeneficiaryRequest.create({
      requestNumber: `REQ-TST-${String(idx + 1).padStart(4, '0')}`,
      requestType: 'ADD_NEW_BENEFICIARY',
      submittedBy: distributors[idx % distributors.length]._id,
      fullName: spec.name,
      fullNameNormalized: normalizeArabicText(spec.name),
      phone: `0108800010${idx}`,
      governorate: spec.gov,
      cityDistrict: spec.dist,
      village: 'المنطقة الرئيسية',
      detailedAddress: `شارع المحطة رقم ${idx + 12}`,
      familyHeadName: spec.name,
      familySize: 2 + (idx % 4),
      economicStatus: spec.econ,
      socialStatus: spec.soc,
      primaryCaseType: spec.cas,
      economicCondition: getEconomicStatusLabelAr(spec.econ),
      socialCondition: getSocialStatusLabelAr(spec.soc),
      caseDescription: `بيان حالة تجريبي: ${getPrimaryCaseTypeLabelAr(spec.cas)} - ${getEconomicStatusLabelAr(spec.econ)}`,
      status: spec.status,
      requestedInfoNotes: spec.msg || '',
      rejectionReason: spec.rej || '',
      reviewedBy: spec.status !== 'PENDING_REVIEW' ? actorAdmin._id : undefined,
      reviewedAt: spec.status !== 'PENDING_REVIEW' ? new Date() : undefined,
      isTestData: true,
      seedKey: reqSeedKey,
    });
    seededRequestsCount += 1;
  }

  // Create balanced test Donations, Custody Transfers & Ready-to-Deliver Assignment (idempotent)
  const existingDon = await Donation.findOne({ seedKey: 'seed_don_zakat_01' });
  if (!existingDon) {
    const don1 = await Donation.create({
      reference: 'DON-TST-ZKT-01',
      amount: 30000,
      quantity: 0,
      unitType: 'cash',
      unitLabel: 'ج.م',
      donationTypeKey: 'zakat_al_mal',
      donorName: 'مؤسسة الخير التجريبية',
      donationDate: new Date(),
      paymentMethod: 'bank_transfer',
      status: 'completed',
      description: 'تبرع زكاة مال لاختبار دورة التوزيع',
      isTestData: true,
      seedKey: 'seed_don_zakat_01',
      createdBy: actorAdmin._id,
    });

    const don2 = await Donation.create({
      reference: 'DON-TST-PKG-01',
      amount: 0,
      quantity: 60,
      unitType: 'in_kind',
      unitLabel: 'كرتونة',
      donationTypeKey: 'ramadan_food_packages',
      donorName: 'شركة البركة الغذائية التجريبية',
      donationDate: new Date(),
      paymentMethod: 'in_kind_delivery',
      status: 'completed',
      description: 'توريد 60 كرتونة غذائية للاختبار',
      isTestData: true,
      seedKey: 'seed_don_pkg_01',
      createdBy: actorAdmin._id,
    });

    await FinancialLedger.create([
      {
        reference: 'LDG-TST-DON-01',
        type: 'DONATION_RECEIVED',
        amount: 30000,
        quantity: 0,
        unitType: 'cash',
        unitLabel: 'ج.م',
        assistanceType: 'zakat_al_mal',
        donationId: don1._id,
        relatedReference: don1.reference,
        description: 'استلام تبرع زكاة المال (بيانات اختبار)',
        isTestData: true,
        createdBy: actorAdmin._id,
      },
      {
        reference: 'LDG-TST-DON-02',
        type: 'DONATION_RECEIVED',
        amount: 0,
        quantity: 60,
        unitType: 'in_kind',
        unitLabel: 'كرتونة',
        assistanceType: 'ramadan_food_packages',
        donationId: don2._id,
        relatedReference: don2.reference,
        description: 'استلام كراتين غذائية عينية (بيانات اختبار)',
        isTestData: true,
        createdBy: actorAdmin._id,
      },
    ]);

    // Transfer custody to test distributors 1 & 2
    const c1 = await CustodyTransaction.create({
      reference: 'CST-TST-TR-01',
      distributorId: distributors[0]._id,
      assistanceType: 'zakat_al_mal',
      unitType: 'cash',
      unitLabel: 'ج.م',
      type: 'CUSTODY_TRANSFER',
      amount: 12000,
      quantity: 0,
      reason: 'عهدة اختبارية للمندوب الأول',
      isTestData: true,
      createdBy: actorAdmin._id,
    });
    const c2 = await CustodyTransaction.create({
      reference: 'CST-TST-TR-02',
      distributorId: distributors[0]._id,
      assistanceType: 'ramadan_food_packages',
      unitType: 'in_kind',
      unitLabel: 'كرتونة',
      type: 'CUSTODY_TRANSFER',
      amount: 0,
      quantity: 20,
      reason: 'عهدة كراتين اختبارية للمندوب الأول',
      isTestData: true,
      createdBy: actorAdmin._id,
    });

    await FinancialLedger.create([
      {
        reference: 'LDG-TST-CST-01',
        type: 'CUSTODY_TRANSFER',
        amount: 12000,
        quantity: 0,
        unitType: 'cash',
        unitLabel: 'ج.م',
        assistanceType: 'zakat_al_mal',
        distributorId: distributors[0]._id,
        custodyTransactionId: c1._id,
        relatedReference: c1.reference,
        description: `تسليم عهدة نقدية (12000 ج.م) إلى ${distributors[0].name}`,
        isTestData: true,
        createdBy: actorAdmin._id,
      },
      {
        reference: 'LDG-TST-CST-02',
        type: 'CUSTODY_TRANSFER',
        amount: 0,
        quantity: 20,
        unitType: 'in_kind',
        unitLabel: 'كرتونة',
        assistanceType: 'ramadan_food_packages',
        distributorId: distributors[0]._id,
        custodyTransactionId: c2._id,
        relatedReference: c2.reference,
        description: `تسليم عهدة عينية (20 كرتونة) إلى ${distributors[0].name}`,
        isTestData: true,
        createdBy: actorAdmin._id,
      },
    ]);

    // Create 1 bulk cash assignment of 5 APPROVED beneficiaries for Distributor 1 (4 ready to deliver + 1 completed)
    const approvedSample = testBeneficiaries.filter((b) => b.eligibilityStatus === 'APPROVED').slice(0, 5);
    const asg = await Assignment.create({
      reference: 'ASG-TST-0001',
      distributorId: distributors[0]._id,
      assistanceType: 'zakat_al_mal',
      unitType: 'cash',
      unitLabel: 'ج.م',
      totalBeneficiaries: approvedSample.length,
      totalAmount: 5000,
      totalQuantity: 0,
      fundingSummary: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 5000, quantity: 0 }],
      status: 'partially_completed',
      notes: 'دفعة صرف زكاة اختبارية للمندوب الأول',
      isTestData: true,
      assignedBy: actorAdmin._id,
    });

    for (let i = 0; i < approvedSample.length; i++) {
      const b = approvedSample[i];
      const isFirstCompleted = i === 0;
      const alloc = await Allocation.create({
        reference: `ALC-TST-000${i + 1}`,
        assignmentId: asg._id,
        assistanceType: 'zakat_al_mal',
        unitType: 'cash',
        unitLabel: 'ج.م',
        beneficiaryId: b._id,
        familyId: b.familyId,
        allocatedAmount: 1000,
        allocatedQuantity: 0,
        distributedAmount: isFirstCompleted ? 1000 : 0,
        distributedQuantity: 0,
        status: isFirstCompleted ? 'COMPLETED' : 'ASSIGNED',
        sourceBreakdown: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 1000, quantity: 0 }],
        isTestData: true,
        createdBy: actorAdmin._id,
      });

      const asgItem = await AssignmentItem.create({
        assignmentId: asg._id,
        allocationId: alloc._id,
        distributorId: distributors[0]._id,
        beneficiaryId: b._id,
        familyId: b.familyId,
        assistanceType: 'zakat_al_mal',
        unitType: 'cash',
        unitLabel: 'ج.م',
        approvedAmount: 1000,
        approvedQuantity: 0,
        distributedAmount: isFirstCompleted ? 1000 : 0,
        distributedQuantity: 0,
        sourceBreakdown: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 1000, quantity: 0 }],
        status: isFirstCompleted ? 'completed' : 'assigned',
        isTestData: true,
      });

      await FinancialLedger.create({
        reference: generateReference('LDG-TST'),
        type: 'FUND_ALLOCATION',
        amount: 1000,
        quantity: 0,
        unitType: 'cash',
        unitLabel: 'ج.م',
        assistanceType: 'zakat_al_mal',
        allocationId: alloc._id,
        assignmentId: asg._id,
        beneficiaryId: b._id,
        distributorId: distributors[0]._id,
        sourceBreakdown: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 1000, quantity: 0 }],
        relatedReference: asg.reference,
        description: `تخصيص اختباري (1000 ج.م) للمستفيد ${b.fullName}`,
        isTestData: true,
        createdBy: actorAdmin._id,
      });

      if (isFirstCompleted) {
        const dsb = await Disbursement.create({
          reference: 'DSB-TST-0001',
          assignmentId: asg._id,
          assignmentItemId: asgItem._id,
          allocationId: alloc._id,
          beneficiaryId: b._id,
          familyId: b.familyId,
          distributorId: distributors[0]._id,
          assistanceType: 'zakat_al_mal',
          unitType: 'cash',
          unitLabel: 'ج.م',
          amount: 1000,
          quantity: 0,
          sourceBreakdown: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 1000, quantity: 0 }],
          verificationMethod: 'NONE',
          verificationPolicyReason: 'عينة مكتملة اختبارية',
          status: 'COMPLETED',
          handoverConfirmedAt: new Date(),
          isTestData: true,
        });

        await DeliveryAttempt.create({
          disbursementId: dsb._id,
          assignmentId: asg._id,
          assignmentItemId: asgItem._id,
          beneficiaryId: b._id,
          distributorId: distributors[0]._id,
          attemptNumber: 1,
          status: 'COMPLETED',
          notes: 'تسليم عينة اختبارية مكتملة',
          isTestData: true,
        });

        const rcp = await Receipt.create({
          receiptNumber: 'RCP-TST-0001',
          disbursementId: dsb._id,
          assignmentId: asg._id,
          assignmentReference: asg.reference,
          beneficiaryId: b._id,
          beneficiaryName: b.fullName,
          familyId: b.familyId,
          distributorId: distributors[0]._id,
          distributorName: distributors[0].name,
          assistanceType: 'zakat_al_mal',
          assistanceTypeLabelAr: 'زكاة المال',
          unitType: 'cash',
          unitLabel: 'ج.م',
          amount: 1000,
          quantity: 0,
          currency: 'EGP',
          verificationMethod: 'NONE',
          transactionReference: dsb.reference,
          isTestData: true,
        });
        dsb.receiptId = rcp._id;
        await dsb.save();

        const cDb = await CustodyTransaction.create({
          reference: 'CST-TST-DB-01',
          distributorId: distributors[0]._id,
          assignmentId: asg._id,
          assistanceType: 'zakat_al_mal',
          unitType: 'cash',
          unitLabel: 'ج.م',
          type: 'BENEFICIARY_DISBURSEMENT',
          amount: 1000,
          quantity: 0,
          reason: `صرف زكاة المال للمستفيد ${b.fullName}`,
          isTestData: true,
          createdBy: distributors[0]._id,
        });

        await FinancialLedger.create({
          reference: 'LDG-TST-DSB-01',
          type: 'BENEFICIARY_DISBURSEMENT',
          amount: 1000,
          quantity: 0,
          unitType: 'cash',
          unitLabel: 'ج.م',
          assistanceType: 'zakat_al_mal',
          allocationId: alloc._id,
          assignmentId: asg._id,
          beneficiaryId: b._id,
          distributorId: distributors[0]._id,
          disbursementId: dsb._id,
          custodyTransactionId: cDb._id,
          sourceBreakdown: [{ donationId: don1._id, assistanceType: 'zakat_al_mal', amount: 1000, quantity: 0 }],
          relatedReference: dsb.reference,
          description: `صرف اختباري (1000 ج.م) للمستفيد ${b.fullName}`,
          isTestData: true,
          createdBy: distributors[0]._id,
        });
      }
    }
  }

  const totalTestBeneficiaries = await Beneficiary.countDocuments({ isTestData: true });
  const totalTestFamilies = await Family.countDocuments({ isTestData: true });
  const totalTestRequests = await BeneficiaryRequest.countDocuments({ isTestData: true });
  const totalTestDistributors = await User.countDocuments({ isTestData: true, role: ROLES.DISTRIBUTOR });

  return {
    totalTestBeneficiaries,
    totalTestFamilies,
    totalTestRequests,
    totalTestDistributors,
    seededRequestsCreatedThisRun: seededRequestsCount,
    statusBreakdown: {
      APPROVED: await Beneficiary.countDocuments({ isTestData: true, eligibilityStatus: 'APPROVED' }),
      PENDING_REVIEW: await Beneficiary.countDocuments({ isTestData: true, eligibilityStatus: 'PENDING_REVIEW' }),
      SUSPENDED: await Beneficiary.countDocuments({ isTestData: true, eligibilityStatus: 'SUSPENDED' }),
      REQUIRES_REASSESSMENT: await Beneficiary.countDocuments({ isTestData: true, eligibilityStatus: 'REQUIRES_REASSESSMENT' }),
    },
  };
}

if (require.main === module) {
  (async () => {
    assertNotProduction();
    await connectDatabase();
    const summary = await seedTestData();
    console.log('AMANA Test Data Seeding Complete:', JSON.stringify(summary, null, 2));
    await mongoose.disconnect();
    process.exit(0);
  })().catch((err) => {
    console.error('Test Data Seeding Failed:', err);
    process.exit(1);
  });
}

module.exports = { seedTestData };
