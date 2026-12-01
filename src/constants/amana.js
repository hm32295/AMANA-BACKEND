const ROLES = {
  SUPER_ADMIN: 'super_admin',
  ADMIN: 'admin',
  DISTRIBUTOR: 'distributor',
};

const ADMIN_ROLES = [ROLES.SUPER_ADMIN, ROLES.ADMIN];

const PERMISSIONS = {
  MANAGE_DONATION_TYPES: 'MANAGE_DONATION_TYPES',
  MANAGE_DONATIONS: 'MANAGE_DONATIONS',
  MANAGE_BENEFICIARIES: 'MANAGE_BENEFICIARIES',
  APPROVE_BENEFICIARY_REQUESTS: 'APPROVE_BENEFICIARY_REQUESTS',
  MANAGE_DISTRIBUTORS: 'MANAGE_DISTRIBUTORS',
  MANAGE_ALLOCATIONS: 'MANAGE_ALLOCATIONS',
  MANAGE_ASSIGNMENTS: 'MANAGE_ASSIGNMENTS',
  MANAGE_CUSTODY: 'MANAGE_CUSTODY',
  MANAGE_DISTRIBUTIONS: 'MANAGE_DISTRIBUTIONS',
  MANAGE_RECONCILIATION: 'MANAGE_RECONCILIATION',
  VIEW_REPORTS: 'VIEW_REPORTS',
  MANAGE_SETTINGS: 'MANAGE_SETTINGS',
  VIEW_AUDIT_LOGS: 'VIEW_AUDIT_LOGS',
  MANAGE_ADMINS: 'MANAGE_ADMINS',
};

const ALL_PERMISSION_KEYS = Object.values(PERMISSIONS);

const DEFAULT_ADMIN_PERMISSIONS = [
  PERMISSIONS.MANAGE_DONATION_TYPES,
  PERMISSIONS.MANAGE_DONATIONS,
  PERMISSIONS.MANAGE_BENEFICIARIES,
  PERMISSIONS.APPROVE_BENEFICIARY_REQUESTS,
  PERMISSIONS.MANAGE_DISTRIBUTORS,
  PERMISSIONS.MANAGE_ALLOCATIONS,
  PERMISSIONS.MANAGE_ASSIGNMENTS,
  PERMISSIONS.MANAGE_CUSTODY,
  PERMISSIONS.MANAGE_DISTRIBUTIONS,
  PERMISSIONS.MANAGE_RECONCILIATION,
  PERMISSIONS.VIEW_REPORTS,
];

const USER_STATUSES = ['pending_verification', 'active', 'inactive', 'suspended'];

const ECONOMIC_STATUS_OPTIONS = [
  { key: 'POOR', labelAr: 'فقير', labelEn: 'Poor' },
  { key: 'VERY_POOR', labelAr: 'معدم / شديد الفقر', labelEn: 'Very Poor / Destitute' },
  { key: 'LOW_INCOME', labelAr: 'دخل محدود', labelEn: 'Low Income' },
  { key: 'NO_INCOME', labelAr: 'بدون دخل', labelEn: 'No Income' },
  { key: 'UNEMPLOYED', labelAr: 'عاطل عن العمل', labelEn: 'Unemployed' },
  { key: 'LIMITED_INCOME', labelAr: 'دخل موسمي / متقطع', labelEn: 'Limited / Seasonal Income' },
  { key: 'OTHER', labelAr: 'أخرى', labelEn: 'Other' },
];
const ECONOMIC_STATUS_KEYS = ECONOMIC_STATUS_OPTIONS.map((o) => o.key);

const SOCIAL_STATUS_OPTIONS = [
  { key: 'SINGLE', labelAr: 'أعزب / غير متزوج', labelEn: 'Single' },
  { key: 'MARRIED', labelAr: 'متزوج / متزوجة', labelEn: 'Married' },
  { key: 'DIVORCED', labelAr: 'مطلق / مطلقة', labelEn: 'Divorced' },
  { key: 'WIDOWED', labelAr: 'أرمل / أرملة', labelEn: 'Widowed' },
  { key: 'SEPARATED', labelAr: 'منفصل / منفصلة', labelEn: 'Separated' },
  { key: 'OTHER', labelAr: 'أخرى', labelEn: 'Other' },
];
const SOCIAL_STATUS_KEYS = SOCIAL_STATUS_OPTIONS.map((o) => o.key);

const PRIMARY_CASE_TYPE_OPTIONS = [
  { key: 'ORPHAN', labelAr: 'يتيم', labelEn: 'Orphan' },
  { key: 'CHRONIC_ILLNESS', labelAr: 'مرض مزمن', labelEn: 'Chronic Illness' },
  { key: 'DISABILITY', labelAr: 'إعاقة', labelEn: 'Disability' },
  { key: 'ELDERLY', labelAr: 'مسن / كبار السن', labelEn: 'Elderly' },
  { key: 'SPECIAL_NEEDS', labelAr: 'احتياجات خاصة', labelEn: 'Special Needs' },
  { key: 'OTHER', labelAr: 'أخرى', labelEn: 'Other' },
];
const PRIMARY_CASE_TYPE_KEYS = PRIMARY_CASE_TYPE_OPTIONS.map((o) => o.key);

const BENEFICIARY_CONDITIONS = [
  { key: 'poor', labelAr: 'فقير', labelEn: 'Poor' },
  { key: 'low_income', labelAr: 'دخل محدود', labelEn: 'Low Income' },
  { key: 'orphan', labelAr: 'يتيم', labelEn: 'Orphan' },
  { key: 'widow', labelAr: 'أرملة', labelEn: 'Widow' },
  { key: 'divorced_vulnerable', labelAr: 'مطلقة / أولى بالرعاية', labelEn: 'Divorced / Socially Vulnerable' },
  { key: 'chronic_illness', labelAr: 'مرض مزمن', labelEn: 'Chronic Illness' },
  { key: 'disability', labelAr: 'إعاقة', labelEn: 'Disability' },
  { key: 'medical_treatment', labelAr: 'علاج طبي', labelEn: 'Medical Treatment' },
  { key: 'emergency', labelAr: 'ظروف طارئة', labelEn: 'Emergency Circumstances' },
  { key: 'other', labelAr: 'أخرى', labelEn: 'Other' },
];

const CONDITION_KEYS = BENEFICIARY_CONDITIONS.map((c) => c.key);

const ELIGIBILITY_STATUSES = [
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'SUSPENDED',
  'REQUIRES_REASSESSMENT',
];

const BENEFICIARY_REQUEST_STATUSES = [
  'PENDING_REVIEW',
  'UNDER_REVIEW',
  'APPROVED',
  'REJECTED',
  'NEEDS_MORE_INFORMATION',
];

const UNIT_TYPES = ['cash', 'in_kind'];

const INITIAL_DONATION_TYPES = [
  {
    key: 'zakat_al_mal',
    nameAr: 'زكاة المال',
    nameEn: 'Zakat Al-Mal',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 1,
  },
  {
    key: 'zakat_al_fitr',
    nameAr: 'زكاة الفطر',
    nameEn: 'Zakat Al-Fitr',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 2,
  },
  {
    key: 'kaffarah',
    nameAr: 'كفارة',
    nameEn: 'Kaffarah',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 3,
  },
  {
    key: 'general_sadaqah',
    nameAr: 'صدقة عامة',
    nameEn: 'General Sadaqah',
    restrictedByDefault: false,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 4,
  },
  {
    key: 'ramadan_assistance',
    nameAr: 'مساعدات رمضان النقدية',
    nameEn: 'Ramadan Cash Assistance',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 5,
  },
  {
    key: 'ramadan_food_packages',
    nameAr: 'كرتونة رمضان (مساعدة عينية)',
    nameEn: 'Ramadan Food Packages',
    restrictedByDefault: true,
    unitType: 'in_kind',
    unitLabelAr: 'كرتونة',
    unitLabelEn: 'Package',
    sortOrder: 6,
  },
  {
    key: 'medical_assistance',
    nameAr: 'مساعدات علاجية',
    nameEn: 'Medical Assistance',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 7,
  },
  {
    key: 'orphan_assistance',
    nameAr: 'كفالة الأيتام',
    nameEn: 'Orphan Assistance',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 8,
  },
  {
    key: 'emergency_assistance',
    nameAr: 'إغاثة وطوارئ',
    nameEn: 'Emergency Assistance',
    restrictedByDefault: true,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 9,
  },
  {
    key: 'other_donations',
    nameAr: 'تبرعات أخرى',
    nameEn: 'Other Donations',
    restrictedByDefault: false,
    unitType: 'cash',
    unitLabelAr: 'ج.م',
    unitLabelEn: 'EGP',
    sortOrder: 10,
  },
];

const PAYMENT_METHODS = [
  { key: 'cash', labelAr: 'نقدي' },
  { key: 'bank_transfer', labelAr: 'تحويل بنكي' },
  { key: 'instapay', labelAr: 'إنستاباي' },
  { key: 'vodafone_cash', labelAr: 'محفظة إلكترونية' },
  { key: 'check', labelAr: 'شيك' },
  { key: 'in_kind_delivery', labelAr: 'توريد عيني' },
];

const ALLOCATION_STATUSES = [
  'DRAFT',
  'APPROVED',
  'ASSIGNED',
  'PARTIALLY_DISTRIBUTED',
  'COMPLETED',
  'CANCELLED',
];

const ASSIGNMENT_STATUSES = [
  'assigned',
  'in_progress',
  'partially_completed',
  'completed',
  'failed',
  'requires_approval',
  'reassigned',
  'cancelled',
];

const DISBURSEMENT_STATUSES = [
  'PENDING',
  'IN_PROGRESS',
  'COMPLETED',
  'FAILED',
  'REQUIRES_APPROVAL',
  'REJECTED',
  'CANCELLED',
  'REVERSED',
];

const VERIFICATION_MODES = ['NONE', 'OTP', 'QR_CODE'];

const LEDGER_TYPES = [
  'DONATION_RECEIVED',
  'CAMPAIGN_FUNDING', // Legacy historical records preserved safely
  'FUND_ALLOCATION',
  'CUSTODY_TRANSFER',
  'BENEFICIARY_DISBURSEMENT',
  'CUSTODY_RETURN',
  'TRANSACTION_REVERSAL',
  'APPROVED_ADJUSTMENT',
];

const CUSTODY_TX_TYPES = [
  'CUSTODY_TRANSFER',
  'BENEFICIARY_DISBURSEMENT',
  'CUSTODY_RETURN',
  'APPROVED_ADJUSTMENT',
  'TRANSACTION_REVERSAL',
];

const EGYPT_GOVERNORATES = [
  'القاهرة',
  'الجيزة',
  'الإسكندرية',
  'الدقهلية',
  'الشرقية',
  'المنوفية',
  'القليوبية',
  'البحيرة',
  'الغربية',
  'بور سعيد',
  'دمياط',
  'الإسماعيلية',
  'السويس',
  'كفر الشيخ',
  'الفيوم',
  'بني سويف',
  'المنيا',
  'أسيوط',
  'سوهاج',
  'قنا',
  'الأقصر',
  'أسوان',
  'البحر الأحمر',
  'الوادي الجديد',
  'مطروح',
  'شمال سيناء',
  'جنوب سيناء',
];

function isAdminRole(role) {
  return role === ROLES.SUPER_ADMIN || role === ROLES.ADMIN;
}

function getEconomicStatusLabelAr(key) {
  const found = ECONOMIC_STATUS_OPTIONS.find((o) => o.key === key);
  return found ? found.labelAr : key || 'غير محدد';
}

function getSocialStatusLabelAr(key) {
  const found = SOCIAL_STATUS_OPTIONS.find((o) => o.key === key);
  return found ? found.labelAr : key || 'غير محدد';
}

function getPrimaryCaseTypeLabelAr(key) {
  const found = PRIMARY_CASE_TYPE_OPTIONS.find((o) => o.key === key);
  if (found) return found.labelAr;
  const legacy = BENEFICIARY_CONDITIONS.find((c) => c.key === key);
  return legacy ? legacy.labelAr : key || 'غير محدد';
}

function getConditionLabelAr(key) {
  const k = typeof key === 'object' && key !== null ? key.key || key.value : key;
  const found =
    BENEFICIARY_CONDITIONS.find((c) => c.key === k) ||
    PRIMARY_CASE_TYPE_OPTIONS.find((c) => c.key === k) ||
    ECONOMIC_STATUS_OPTIONS.find((c) => c.key === k) ||
    SOCIAL_STATUS_OPTIONS.find((c) => c.key === k);
  return found ? found.labelAr : String(k || 'غير محدد');
}

function normalizeEconomicStatus(input, fallbackConditions = []) {
  const raw = String(input || '').trim();
  const upper = raw.toUpperCase();
  if (ECONOMIC_STATUS_KEYS.includes(upper)) return upper;

  const lower = raw.toLowerCase();
  if (lower.includes('شديد الفقر') || lower.includes('معدم') || lower === 'very_poor') return 'VERY_POOR';
  if (lower.includes('بدون دخل') || lower === 'no_income') return 'NO_INCOME';
  if (lower.includes('عاطل') || lower === 'unemployed') return 'UNEMPLOYED';
  if (lower.includes('موسم') || lower.includes('متقطع') || lower === 'limited_income') return 'LIMITED_INCOME';
  if (lower.includes('محدود') || lower.includes('ضعيف') || lower === 'low_income') return 'LOW_INCOME';
  if (lower.includes('فقير') || lower === 'poor') return 'POOR';

  const conds = Array.isArray(fallbackConditions) ? fallbackConditions : [];
  if (conds.includes('poor')) return 'POOR';
  if (conds.includes('low_income')) return 'LOW_INCOME';
  return raw ? 'OTHER' : null;
}

function normalizeSocialStatus(input, fallbackConditions = []) {
  const raw = String(input || '').trim();
  const upper = raw.toUpperCase();
  if (SOCIAL_STATUS_KEYS.includes(upper)) return upper;

  const lower = raw.toLowerCase();
  if (lower.includes('أرمل') || lower.includes('ارمل') || lower === 'widow' || lower === 'widowed') return 'WIDOWED';
  if (lower.includes('مطلق') || lower === 'divorced' || lower === 'divorced_vulnerable') return 'DIVORCED';
  if (lower.includes('منفصل') || lower === 'separated') return 'SEPARATED';
  if (lower.includes('متزوج') || lower === 'married') return 'MARRIED';
  if (lower.includes('أعزب') || lower.includes('اعزب') || lower.includes('غير متزوج') || lower === 'single') return 'SINGLE';

  const conds = Array.isArray(fallbackConditions) ? fallbackConditions : [];
  if (conds.includes('widow')) return 'WIDOWED';
  if (conds.includes('divorced_vulnerable')) return 'DIVORCED';
  return raw && raw !== 'غير محدد' && raw !== 'يحتاج دراسة' ? 'OTHER' : null;
}

function normalizePrimaryCaseType(input, fallbackConditions = []) {
  const raw = String(input || '').trim();
  const upper = raw.toUpperCase();
  if (PRIMARY_CASE_TYPE_KEYS.includes(upper)) return upper;

  const lower = raw.toLowerCase();
  const mapLower = {
    orphan: 'ORPHAN',
    chronic_illness: 'CHRONIC_ILLNESS',
    medical_treatment: 'CHRONIC_ILLNESS',
    disability: 'DISABILITY',
    elderly: 'ELDERLY',
    special_needs: 'SPECIAL_NEEDS',
    emergency: 'OTHER',
    other: 'OTHER',
    poor: 'OTHER',
    low_income: 'OTHER',
    widow: 'OTHER',
    divorced_vulnerable: 'OTHER',
  };
  if (mapLower[lower]) return mapLower[lower];
  if (lower.includes('يتيم')) return 'ORPHAN';
  if (lower.includes('مزمن') || lower.includes('مرض') || lower.includes('علاج')) return 'CHRONIC_ILLNESS';
  if (lower.includes('إعاق') || lower.includes('اعاق')) return 'DISABILITY';
  if (lower.includes('مسن') || lower.includes('كبار')) return 'ELDERLY';
  if (lower.includes('احتياج')) return 'SPECIAL_NEEDS';

  const conds = (Array.isArray(fallbackConditions) ? fallbackConditions : [])
    .map((c) => (typeof c === 'object' && c !== null ? c.key : c))
    .filter(Boolean);
  const priority = ['orphan', 'chronic_illness', 'disability', 'medical_treatment', 'emergency', 'other'];
  for (const p of priority) {
    if (conds.includes(p)) return mapLower[p] || 'OTHER';
  }
  return conds.length > 0 ? 'OTHER' : null;
}

function getDonationTypeFallbackLabelAr(key) {
  const found = INITIAL_DONATION_TYPES.find((d) => d.key === key);
  return found ? found.nameAr : key;
}

function formatEGP(amount) {
  const num = Number(amount || 0);
  return `${num.toLocaleString('ar-EG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
}

module.exports = {
  ROLES,
  ADMIN_ROLES,
  PERMISSIONS,
  ALL_PERMISSION_KEYS,
  DEFAULT_ADMIN_PERMISSIONS,
  USER_STATUSES,
  ECONOMIC_STATUS_OPTIONS,
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_OPTIONS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_OPTIONS,
  PRIMARY_CASE_TYPE_KEYS,
  BENEFICIARY_CONDITIONS,
  CONDITION_KEYS,
  ELIGIBILITY_STATUSES,
  BENEFICIARY_REQUEST_STATUSES,
  UNIT_TYPES,
  INITIAL_DONATION_TYPES,
  PAYMENT_METHODS,
  ALLOCATION_STATUSES,
  ASSIGNMENT_STATUSES,
  DISBURSEMENT_STATUSES,
  VERIFICATION_MODES,
  LEDGER_TYPES,
  CUSTODY_TX_TYPES,
  EGYPT_GOVERNORATES,
  isAdminRole,
  getEconomicStatusLabelAr,
  getSocialStatusLabelAr,
  getPrimaryCaseTypeLabelAr,
  getConditionLabelAr,
  normalizeEconomicStatus,
  normalizeSocialStatus,
  normalizePrimaryCaseType,
  getDonationTypeFallbackLabelAr,
  formatEGP,
};
