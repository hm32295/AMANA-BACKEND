const { body, param, query } = require('express-validator');
const {
  CONDITION_KEYS,
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_KEYS,
  VERIFICATION_MODES,
  ROLES,
  ALL_PERMISSION_KEYS,
} = require('../constants/amana');

const loginValidator = [
  body('email').isEmail().withMessage('يرجى إدخال بريد إلكتروني صحيح'),
  body('password').isString().isLength({ min: 6 }).withMessage('كلمة المرور مطلوبة'),
];

const bootstrapAdminValidator = [
  body('name').trim().isLength({ min: 2 }).withMessage('الاسم مطلوب'),
  body('email').isEmail().withMessage('بريد إلكتروني غير صالح'),
  body('phone').trim().isLength({ min: 10 }).withMessage('رقم الهاتف غير صالح'),
  body('password').isString().isLength({ min: 8 }).withMessage('كلمة المرور لا تقل عن 8 أحرف'),
];

const inviteAdminValidator = [
  body('name').trim().isLength({ min: 2 }).withMessage('اسم المدير مطلوب'),
  body('email').isEmail().withMessage('البريد الإلكتروني غير صالح'),
  body('phone').trim().isLength({ min: 10 }).withMessage('رقم الهاتف المصري مطلوب'),
  body('role').optional().isIn([ROLES.SUPER_ADMIN, ROLES.ADMIN]).withMessage('الدور الإداري غير صالح'),
  body('permissions')
    .optional()
    .isArray()
    .custom((arr) => {
      if (arr.some((p) => !ALL_PERMISSION_KEYS.includes(p))) {
        throw new Error('توجد صلاحية غير معروفة في القائمة');
      }
      return true;
    }),
  body('password').optional().isString().isLength({ min: 8 }).withMessage('كلمة المرور لا تقل عن 8 أحرف'),
];

const updateAdminPermissionsValidator = [
  body('role').optional().isIn([ROLES.SUPER_ADMIN, ROLES.ADMIN]).withMessage('الدور غير صالح'),
  body('permissions')
    .optional()
    .isArray()
    .custom((arr) => {
      if (arr.some((p) => !ALL_PERMISSION_KEYS.includes(p))) {
        throw new Error('توجد صلاحية غير معروفة');
      }
      return true;
    }),
];

const verifyEmailValidator = [
  body('email').isEmail().withMessage('البريد الإلكتروني غير صالح'),
  body('token').trim().isLength({ min: 10 }).withMessage('رمز التحقق غير صالح'),
];

const passwordResetRequestValidator = [
  body('email').isEmail().withMessage('يرجى إدخال بريد إلكتروني صحيح'),
];

const passwordResetConfirmValidator = [
  body('email').isEmail().withMessage('البريد الإلكتروني غير صالح'),
  body('resetToken').trim().isLength({ min: 10 }).withMessage('رمز إعادة التعيين غير صالح'),
  body('newPassword').isString().isLength({ min: 8 }).withMessage('كلمة المرور الجديدة لا تقل عن 8 أحرف'),
];

const createDistributorValidator = [
  body('name').trim().isLength({ min: 2 }).withMessage('اسم المندوب مطلوب'),
  body('email').isEmail().withMessage('البريد الإلكتروني غير صالح'),
  body('phone').trim().isLength({ min: 10 }).withMessage('رقم الهاتف المصري مطلوب'),
  body('password').isString().isLength({ min: 8 }).withMessage('كلمة المرور لا تقل عن 8 أحرف'),
];

function parseConditionsValidatorInput(val) {
  let arr = val;
  if (typeof val === 'string') {
    try {
      arr = JSON.parse(val);
    } catch (_e) {
      arr = val.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => (typeof item === 'object' && item !== null ? item.key || item.value : item))
    .filter(Boolean);
}

const createBeneficiaryRequestValidator = [
  body('requestType')
    .isIn(['ADD_NEW_BENEFICIARY', 'ADD_CASE_FOR_EXISTING'])
    .withMessage('نوع الطلب غير صالح'),
  body('fullName').optional({ values: 'falsy' }).trim().isLength({ min: 2 }).withMessage('الاسم الكامل مطلوب'),
  body('phone').optional({ values: 'falsy' }).trim().isLength({ min: 10 }).withMessage('رقم الهاتف غير صالح'),
  body('governorate').optional({ values: 'falsy' }).trim().notEmpty().withMessage('المحافظة مطلوبة'),
  body('cityDistrict').optional({ values: 'falsy' }).trim().notEmpty().withMessage('المركز / الحي مطلوب'),
  body('detailedAddress').optional({ values: 'falsy' }).trim().notEmpty().withMessage('العنوان التفصيلي مطلوب'),
  body('economicStatus')
    .optional({ values: 'falsy' })
    .isIn(ECONOMIC_STATUS_KEYS)
    .withMessage('قيمة الوضع الاقتصادي غير صالحة'),
  body('socialStatus')
    .optional({ values: 'falsy' })
    .isIn(SOCIAL_STATUS_KEYS)
    .withMessage('قيمة الحالة الاجتماعية غير صالحة'),
  body('primaryCaseType')
    .optional({ values: 'falsy' })
    .isIn(PRIMARY_CASE_TYPE_KEYS)
    .withMessage('قيمة تصنيف الحالة غير صالحة'),
  body('conditions')
    .optional({ values: 'falsy' })
    .custom((val) => {
      const arr = parseConditionsValidatorInput(val);
      if (arr.some((k) => !CONDITION_KEYS.includes(k))) {
        throw new Error('توجد حالة غير معروفة ضمن القائمة المختارة');
      }
      return true;
    }),
  body().custom((val) => {
    const hasCanonical = Boolean(val?.economicStatus && val?.socialStatus && val?.primaryCaseType);
    const legacyConds = parseConditionsValidatorInput(val?.conditions);
    if (!hasCanonical && legacyConds.length === 0) {
      throw new Error('يرجى تحديد الوضع الاقتصادي والحالة الاجتماعية ونوع الحالة الرئيسي');
    }
    return true;
  }),
];

const updateBeneficiaryRequestValidator = [
  body('fullName').optional({ values: 'falsy' }).trim().isLength({ min: 2 }).withMessage('الاسم الكامل يجب ألا يقل عن حرفين'),
  body('phone').optional({ values: 'falsy' }).trim().isLength({ min: 10 }).withMessage('رقم الهاتف غير صالح'),
  body('familySize').optional({ values: 'falsy' }).isInt({ min: 1 }).withMessage('عدد أفراد الأسرة يجب أن يكون 1 على الأقل'),
  body('economicStatus')
    .optional({ values: 'falsy' })
    .isIn(ECONOMIC_STATUS_KEYS)
    .withMessage('قيمة الوضع الاقتصادي غير صالحة'),
  body('socialStatus')
    .optional({ values: 'falsy' })
    .isIn(SOCIAL_STATUS_KEYS)
    .withMessage('قيمة الحالة الاجتماعية غير صالحة'),
  body('primaryCaseType')
    .optional({ values: 'falsy' })
    .isIn(PRIMARY_CASE_TYPE_KEYS)
    .withMessage('قيمة تصنيف الحالة غير صالحة'),
];

const createBeneficiaryAdminValidator = [
  body('fullName').trim().isLength({ min: 2 }).withMessage('الاسم الكامل مطلوب'),
  body('governorate').trim().notEmpty().withMessage('المحافظة مطلوبة'),
  body('cityDistrict').trim().notEmpty().withMessage('المركز / الحي مطلوب'),
  body('economicStatus')
    .optional({ values: 'falsy' })
    .isIn(ECONOMIC_STATUS_KEYS)
    .withMessage('قيمة الوضع الاقتصادي غير صالحة'),
  body('socialStatus')
    .optional({ values: 'falsy' })
    .isIn(SOCIAL_STATUS_KEYS)
    .withMessage('قيمة الحالة الاجتماعية غير صالحة'),
  body('primaryCaseType')
    .optional({ values: 'falsy' })
    .isIn(PRIMARY_CASE_TYPE_KEYS)
    .withMessage('قيمة تصنيف الحالة غير صالحة'),
];

const confirmHandoverValidator = [
  body('physicalHandoverConfirmed')
    .custom((val) => val === true)
    .withMessage('يجب تأكيد تسليم المساعدة فعلياً يداً بيد لإتمام العملية'),
  body('idempotencyKey').optional({ values: 'falsy' }).isString().isLength({ max: 120 }),
  body('notes').optional({ values: 'falsy' }).isString().isLength({ max: 500 }),
];

const recordFailedAttemptValidator = [
  body().custom((val) => {
    const reason = val?.failureReason || val?.reason;
    if (!reason || !String(reason).trim()) {
      throw new Error('سبب تعذر التسليم مطلوب');
    }
    return true;
  }),
];

const donationValidator = [
  body('donationTypeKey').trim().notEmpty().withMessage('نوع التبرع مطلوب'),
  body('amount').optional({ values: 'falsy' }).isFloat({ min: 0 }).withMessage('قيمة التبرع غير صالحة'),
  body('quantity').optional({ values: 'falsy' }).isFloat({ gt: 0 }).withMessage('الكمية العينية يجب أن تكون أكبر من صفر'),
  body().custom((val) => {
    const amt = Number(val?.amount || 0);
    const qty = Number(val?.quantity || 0);
    if (amt <= 0 && qty <= 0) {
      throw new Error('يجب إدخال مبلغ أو كمية التبرع أكبر من صفر');
    }
    return true;
  }),
];

const allocationValidator = [
  body('beneficiaryId').isMongoId().withMessage('معرّف المستفيد غير صالح'),
  body('assistanceType').trim().notEmpty().withMessage('نوع المساعدة مطلوب'),
];

const assignmentValidator = [
  body('distributorId').optional({ values: 'null' }).isMongoId().withMessage('معرّف المندوب غير صالح'),
  body('items').isArray({ min: 1 }).withMessage('يجب تحديد مستفيد واحد على الأقل للتكليف'),
];

const bulkAssignmentValidator = [
  body('assistanceType').trim().notEmpty().withMessage('نوع المساعدة مطلوب'),
  body('distributorId').optional({ values: 'null' }).isMongoId().withMessage('معرّف المندوب غير صالح'),
  body('items').isArray({ min: 1 }).withMessage('يجب تحديد مستفيد واحد على الأقل للتكليف الجماعي'),
];

const custodyTxValidator = [
  body('distributorId').optional({ values: 'falsy' }).isMongoId().withMessage('معرّف المندوب غير صالح'),
  body('assistanceType').trim().notEmpty().withMessage('نوع المساعدة مطلوب'),
  body().custom((val) => {
    const amt = Number(val?.amount || 0);
    const qty = Number(val?.quantity || 0);
    if (amt <= 0 && qty <= 0) {
      throw new Error('المبلغ أو الكمية يجب أن يكون أكبر من صفر');
    }
    return true;
  }),
];

const verificationSettingsValidator = [
  body('defaultVerificationMethod').isIn(VERIFICATION_MODES).withMessage('وضع التحقق غير صالح'),
  body('requireAdminApprovalForUnverified').isBoolean().withMessage('قيمة شرط موافقة الإدارة غير صالحة'),
];

const searchQueryValidator = [
  query('q').optional().isString().isLength({ max: 120 }).withMessage('نص البحث طويل جداً'),
  query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة غير صالح'),
  query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('حد النتائج يجب أن يكون بين 1 و 50'),
];

const mongoIdParamValidator = (name = 'id') => [
  param(name).isMongoId().withMessage(`معرّف (${name}) غير صالح`),
];

module.exports = {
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
};
