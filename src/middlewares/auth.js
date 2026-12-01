const jwt = require('jsonwebtoken');
const { User, Session } = require('../models');
const { getEnvConfig } = require('../config/env');
const { ROLES, isAdminRole } = require('../constants/amana');
const { getNow, getNowUnixSeconds } = require('../utils/clock');
const { AppError } = require('../utils/errors');

const SESSION_EXPIRED_MSG = 'انتهت صلاحية جلسة تسجيل الدخول، من فضلك سجل الدخول مرة أخرى.';

async function requireAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      throw new AppError('يرجى تسجيل الدخول للمتابعة', 401);
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new AppError('رمز الجلسة غير صالح', 401);
    }

    const { jwtSecret } = getEnvConfig();
    let payload;
    try {
      payload = jwt.verify(token, jwtSecret, {
        clockTimestamp: getNowUnixSeconds(),
      });
    } catch (_err) {
      throw new AppError(SESSION_EXPIRED_MSG, 401);
    }

    const user = await User.findById(payload.sub).lean();
    if (!user) {
      throw new AppError(SESSION_EXPIRED_MSG, 401);
    }
    if (user.status !== 'active') {
      throw new AppError('الحساب غير مفعل أو موقوف حالياً', 403);
    }
    if (Number(payload.tv || 0) !== Number(user.tokenVersion || 0)) {
      throw new AppError(SESSION_EXPIRED_MSG, 401);
    }

    if (payload.sid) {
      const session = await Session.findById(payload.sid).lean();
      const now = getNow();
      if (!session || session.revokedAt || session.expiresAt.getTime() <= now.getTime()) {
        throw new AppError(SESSION_EXPIRED_MSG, 401);
      }
      if (String(session.userId) !== String(user._id)) {
        throw new AppError(SESSION_EXPIRED_MSG, 401);
      }
    }

    req.user = {
      id: String(user._id),
      sessionId: payload.sid ? String(payload.sid) : null,
      code: user.code,
      name: user.name,
      email: user.email,
      role: user.role,
      permissions: Array.isArray(user.permissions) ? user.permissions : [],
      status: user.status,
      emailVerified: Boolean(user.emailVerified),
    };
    next();
  } catch (err) {
    next(err);
  }
}

function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('غير مصرح بالوصول', 401));
    }
    const effectiveMatch = allowedRoles.some((r) => {
      if (r === ROLES.ADMIN) {
        return isAdminRole(req.user.role);
      }
      return req.user.role === r;
    });
    if (!effectiveMatch) {
      return next(new AppError('ليس لديك صلاحية تنفيذ هذا الإجراء', 403));
    }
    return next();
  };
}

function hasPermission(user, permission) {
  if (!user) return false;
  if (user.role === ROLES.SUPER_ADMIN) return true;
  if (user.role !== ROLES.ADMIN) return false;
  return Array.isArray(user.permissions) && user.permissions.includes(permission);
}

function requirePermission(...requiredPermissions) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError('غير مصرح بالوصول', 401));
    }
    if (req.user.role === ROLES.SUPER_ADMIN) {
      return next();
    }
    if (req.user.role !== ROLES.ADMIN) {
      return next(new AppError('ليس لديك صلاحية تنفيذ هذا الإجراء', 403));
    }
    const allowed = requiredPermissions.some((p) => hasPermission(req.user, p));
    if (!allowed) {
      return next(new AppError('ليس لديك الصلاحية المطلوبة لتنفيذ هذا الإجراء', 403));
    }
    return next();
  };
}

module.exports = {
  SESSION_EXPIRED_MSG,
  requireAuth,
  requireRole,
  requirePermission,
  hasPermission,
};
