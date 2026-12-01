const { AppError } = require('../utils/errors');

function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || 'OPERATION_FAILED',
      message: err.message,
      details: err.details || null,
      ...(Array.isArray(err.details) ? { errors: err.details } : {}),
    });
  }

  if (err && err.name === 'ValidationError') {
    const errors = Object.values(err.errors || {}).map((e) => ({
      field: e.path,
      message: e.message,
    }));
    console.warn('Mongoose ValidationError:', {
      path: req?.originalUrl,
      errors,
    });
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: errors[0]?.message || 'توجد بيانات ناقصة أو غير صالحة، يرجى مراجعة الحقول المطلوبة.',
      details: errors,
      errors,
    });
  }

  if (err && err.code === 11000) {
    const dupFields = Object.keys(err.keyPattern || {});
    console.warn('MongoDB Duplicate Key:', {
      path: req?.originalUrl,
      dupFields,
    });
    const fieldMsgMap = {
      nationalIdHash: 'يوجد مستفيد أو سجل مسجل مسبقاً بنفس الرقم القومي.',
      email: 'البريد الإلكتروني مسجل مسبقاً في النظام.',
      beneficiaryCode: 'حدث تعارض في كود المستفيد، يرجى إعادة المحاولة.',
      familyCode: 'حدث تعارض في كود الأسرة، يرجى إعادة المحاولة.',
      idempotencyKey: 'تم تنفيذ هذه العملية مسبقاً ولا يمكن تكرارها.',
      requestNumber: 'حدث تعارض في رقم الطلب، يرجى إعادة المحاولة.',
    };
    const firstField = dupFields[0];
    return res.status(409).json({
      success: false,
      code: 'DUPLICATE_RECORD',
      message: fieldMsgMap[firstField] || 'السجل أو القيمة مسجلة مسبقاً في النظام.',
      details: null,
    });
  }

  if (err && err.name === 'CastError') {
    console.warn('Mongoose CastError:', { path: req?.originalUrl, field: err.path });
    return res.status(400).json({
      success: false,
      code: 'INVALID_IDENTIFIER',
      message: 'معرّف السجل أو صيغة البيانات غير صالحة.',
      details: null,
    });
  }

  if (err && (err.code === 112 || err.errorLabels?.includes?.('TransientTransactionError'))) {
    console.error('MongoDB Transaction Conflict:', { path: req?.originalUrl, message: err.message });
    return res.status(409).json({
      success: false,
      code: 'CONCURRENT_MODIFICATION',
      message: 'تعارض مؤقت بسبب عملية متزامنة، يرجى إعادة المحاولة.',
      details: null,
    });
  }

  if (err && err.message && err.message.includes('نوع الملف غير مدعوم')) {
    return res.status(400).json({
      success: false,
      code: 'UNSUPPORTED_FILE_TYPE',
      message: err.message,
      details: null,
    });
  }

  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      success: false,
      code: 'FILE_TOO_LARGE',
      message: 'حجم الملف يتجاوز الحد الأقصى المسموح به.',
      details: null,
    });
  }

  console.error('Unhandled API Error:', {
    path: req?.originalUrl,
    method: req?.method,
    error: err,
  });
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'حدث خطأ غير متوقع في الخادم، يرجى المحاولة مرة أخرى أو مراجعة الإدارة.',
    details: null,
  });
}

function notFoundHandler(_req, res) {
  return res.status(404).json({
    success: false,
    code: 'ROUTE_NOT_FOUND',
    message: 'المسار المطلوب غير موجود.',
    details: null,
  });
}

module.exports = { errorHandler, notFoundHandler };
