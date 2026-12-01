const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { User, Session, DonationType, SystemSetting, AuditLog } = require('../models');
const { getEnvConfig } = require('../config/env');
const {
  INITIAL_DONATION_TYPES,
  ROLES,
  PERMISSIONS,
  ALL_PERMISSION_KEYS,
  DEFAULT_ADMIN_PERMISSIONS,
  isAdminRole,
} = require('../constants/amana');
const { normalizeEgyptianPhone, isValidEgyptianPhone } = require('../utils/crypto');
const { getNow, getNowUnixSeconds } = require('../utils/clock');
const { AppError } = require('../utils/errors');
const { recordAuditLog } = require('./auditService');
const emailService = require('./emailService');

const REFRESH_COOKIE_NAME = 'amana_rt';
const SESSION_EXPIRED_MSG = 'انتهت صلاحية جلسة تسجيل الدخول، من فضلك سجل الدخول مرة أخرى.';

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function constantTimeHexMatch(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function getRefreshCookieOptions(expiresAt) {
  const cfg = getEnvConfig();
  const nowMs = getNow().getTime();
  const remainingMs = expiresAt ? Math.max(0, new Date(expiresAt).getTime() - nowMs) : cfg.sessionMaxAgeDays * 24 * 60 * 60 * 1000;
  return {
    httpOnly: true,
    secure: cfg.isProduction,
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: remainingMs,
  };
}

function getClearRefreshCookieOptions() {
  const cfg = getEnvConfig();
  return {
    httpOnly: true,
    secure: cfg.isProduction,
    sameSite: 'lax',
    path: '/api/auth',
  };
}

async function generateNextUserCode(role) {
  const prefix = isAdminRole(role) ? 'ADM' : 'DST';
  const filter = isAdminRole(role) ? { role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] } } : { role };
  const count = await User.countDocuments(filter);
  let seq = count + 1;
  while (seq < count + 500) {
    const candidate = `${prefix}-${String(seq).padStart(4, '0')}`;
    const exists = await User.exists({ code: candidate });
    if (!exists) return candidate;
    seq += 1;
  }
  return `${prefix}-${Date.now()}`;
}

async function ensureInitialSeedData() {
  for (const dt of INITIAL_DONATION_TYPES) {
    await DonationType.updateOne(
      { key: dt.key },
      { $setOnInsert: { ...dt, isActive: true } },
      { upsert: true }
    );
  }

  const defaults = [
    {
      key: 'verification_policy',
      value: {
        defaultVerificationMethod: 'OTP',
        requireAdminApprovalForUnverified: false,
      },
    },
    {
      key: 'distributor_submission_policy',
      value: {
        allowDistributorSupportingDocs: true,
        requireNationalIdInDistributorSubmission: false,
      },
    },
    {
      key: 'privacy_and_retention',
      value: {
        dataRetentionMonths: 60,
        maskNationalIdForDistributors: true,
        hideMedicalDetailsOnReceipts: true,
      },
    },
  ];

  for (const setting of defaults) {
    await SystemSetting.updateOne(
      { key: setting.key },
      { $setOnInsert: { key: setting.key, value: setting.value } },
      { upsert: true }
    );
  }
}

function parseDurationSeconds(val, fallbackSeconds = 900) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const s = String(val || '').trim().toLowerCase();
  const m = s.match(/^(\d+)(s|m|h|d)?$/);
  if (!m) return fallbackSeconds;
  const n = Number(m[1]);
  const unit = m[2] || 's';
  const mult = unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  return n * mult;
}

function issueAccessTokenForUser(user, sessionId) {
  const cfg = getEnvConfig();
  const nowSec = getNowUnixSeconds();
  const ttlSec = parseDurationSeconds(cfg.accessTokenExpiresIn, 900);
  return jwt.sign(
    {
      type: 'access',
      sub: String(user._id),
      sid: sessionId ? String(sessionId) : undefined,
      tv: Number(user.tokenVersion || 0),
      role: user.role,
      code: user.code,
      name: user.name,
      iat: nowSec,
      exp: nowSec + ttlSec,
    },
    cfg.jwtSecret
  );
}

function serializeUserPublic(user) {
  return {
    id: String(user._id),
    code: user.code,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    permissions:
      user.role === ROLES.SUPER_ADMIN
        ? ALL_PERMISSION_KEYS
        : Array.isArray(user.permissions)
          ? user.permissions
          : [],
    status: user.status,
    emailVerified: Boolean(user.emailVerified),
    emailVerifiedAt: user.emailVerifiedAt || null,
    governorate: user.governorate || '',
    lastLoginAt: user.lastLoginAt || null,
    createdAt: user.createdAt,
  };
}

async function createSessionForUser(user, meta = {}) {
  const cfg = getEnvConfig();
  const now = getNow();
  const sessionMaxMs = cfg.sessionMaxAgeDays * 24 * 60 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + sessionMaxMs);
  const sessionId = new mongoose.Types.ObjectId();
  const secret = crypto.randomBytes(48).toString('hex');
  const rawRefreshToken = `${String(sessionId)}.${secret}`;
  const refreshTokenHash = sha256Hex(rawRefreshToken);

  const session = await Session.create({
    _id: sessionId,
    userId: user._id,
    refreshTokenHash,
    tokenFamilyId: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
    rotationCounter: 0,
    expiresAt,
    revokedAt: null,
    lastUsedAt: now,
    userAgent: String(meta.userAgent || '').slice(0, 300),
    ipAddress: String(meta.ipAddress || '').slice(0, 100),
  });

  const accessToken = issueAccessTokenForUser(user, session._id);
  return {
    session,
    rawRefreshToken,
    accessToken,
    cookieOptions: getRefreshCookieOptions(expiresAt),
  };
}

async function getAuthStatus() {
  const adminCount = await User.countDocuments({
    role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] },
  });
  return {
    needsAdminBootstrap: adminCount === 0,
  };
}

async function bootstrapFirstAdmin({ name, email, phone, password }, meta = {}) {
  const adminCount = await User.countDocuments({
    role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] },
  });
  if (adminCount > 0) {
    throw new AppError('تم تفعيل حساب المدير مسبقاً ولا يمكن إنشاء مدير عام آخر عبر هذه الواجهة', 409);
  }

  const cleanPhone = normalizeEgyptianPhone(phone);
  if (!isValidEgyptianPhone(cleanPhone)) {
    throw new AppError('يرجى إدخال رقم هاتف مصري صحيح مكون من 11 رقماً يبدأ بـ 01', 400);
  }

  const now = getNow();
  const passwordHash = await bcrypt.hash(password, 12);
  const code = await generateNextUserCode(ROLES.SUPER_ADMIN);
  const admin = await User.create({
    code,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    phone: cleanPhone,
    passwordHash,
    role: ROLES.SUPER_ADMIN,
    permissions: ALL_PERMISSION_KEYS,
    status: 'active',
    emailVerified: true,
    emailVerifiedAt: now,
    activatedAt: now,
    lastLoginAt: now,
  });

  await ensureInitialSeedData();

  await recordAuditLog({
    userId: admin._id,
    userRole: ROLES.SUPER_ADMIN,
    action: 'ADMIN_BOOTSTRAPPED',
    entityType: 'User',
    entityId: admin._id,
    newValues: { code, email: admin.email, role: admin.role },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  const sessionBundle = await createSessionForUser(admin, meta);
  return {
    token: sessionBundle.accessToken,
    rawRefreshToken: sessionBundle.rawRefreshToken,
    cookieOptions: sessionBundle.cookieOptions,
    sessionId: String(sessionBundle.session._id),
    expiresAt: sessionBundle.session.expiresAt,
    user: serializeUserPublic(admin),
  };
}

async function login({ email, password }, meta = {}) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const user = await User.findOne({ email: normalizedEmail }).select('+passwordHash');

  if (!user) {
    await recordAuditLog({
      action: 'LOGIN_FAILED',
      entityType: 'User',
      newValues: { email: normalizedEmail, reason: 'USER_NOT_FOUND' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    throw new AppError('بيانات الدخول غير صحيحة', 401);
  }

  if (isAdminRole(user.role) && !user.emailVerified) {
    throw new AppError('يجب تأكيد البريد الإلكتروني وتفعيل الحساب من مدير النظام قبل تسجيل الدخول', 403);
  }

  if (user.status !== 'active') {
    await recordAuditLog({
      userId: user._id,
      userRole: user.role,
      action: 'LOGIN_BLOCKED_INACTIVE',
      entityType: 'User',
      entityId: user._id,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    throw new AppError('هذا الحساب غير مفعل أو موقوف حالياً. تواصل مع الإدارة.', 403);
  }

  const isMatch = await bcrypt.compare(String(password), user.passwordHash);
  if (!isMatch) {
    await recordAuditLog({
      userId: user._id,
      userRole: user.role,
      action: 'LOGIN_FAILED',
      entityType: 'User',
      entityId: user._id,
      newValues: { reason: 'INVALID_PASSWORD' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    throw new AppError('بيانات الدخول غير صحيحة', 401);
  }

  user.lastLoginAt = getNow();
  await user.save();

  await ensureInitialSeedData();

  await recordAuditLog({
    userId: user._id,
    userRole: user.role,
    action: 'LOGIN_SUCCESS',
    entityType: 'User',
    entityId: user._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  const sessionBundle = await createSessionForUser(user, meta);
  return {
    token: sessionBundle.accessToken,
    rawRefreshToken: sessionBundle.rawRefreshToken,
    cookieOptions: sessionBundle.cookieOptions,
    sessionId: String(sessionBundle.session._id),
    expiresAt: sessionBundle.session.expiresAt,
    user: serializeUserPublic(user),
  };
}

async function refreshSession(rawRefreshToken, meta = {}) {
  if (!rawRefreshToken || typeof rawRefreshToken !== 'string' || !rawRefreshToken.includes('.')) {
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }
  const [sessionIdPart] = rawRefreshToken.split('.');
  if (!mongoose.Types.ObjectId.isValid(sessionIdPart)) {
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const presentedHash = sha256Hex(rawRefreshToken);
  const existing = await Session.findById(sessionIdPart).select('+refreshTokenHash +previousRefreshTokenHash');
  if (!existing) {
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const now = getNow();
  if (existing.revokedAt || existing.expiresAt.getTime() <= now.getTime()) {
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const matchesCurrent = constantTimeHexMatch(presentedHash, existing.refreshTokenHash);
  if (!matchesCurrent) {
    // Check if an old rotated token was replayed
    if (existing.previousRefreshTokenHash && constantTimeHexMatch(presentedHash, existing.previousRefreshTokenHash)) {
      const msSinceLastUse = existing.lastUsedAt ? now.getTime() - existing.lastUsedAt.getTime() : 999999;
      // If replay occurs well after any millisecond concurrency window, revoke token family as a security measure
      if (msSinceLastUse > 2000) {
        await Session.updateMany(
          { tokenFamilyId: existing.tokenFamilyId, revokedAt: null },
          { $set: { revokedAt: now, revokedReason: 'REFRESH_TOKEN_REPLAY_DETECTED' } }
        );
      }
    }
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const user = await User.findById(existing.userId).lean();
  if (!user || user.status !== 'active') {
    await Session.updateOne(
      { _id: existing._id },
      { $set: { revokedAt: now, revokedReason: 'ACCOUNT_INACTIVE' } }
    );
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const newSecret = crypto.randomBytes(48).toString('hex');
  const nextRawRefreshToken = `${String(existing._id)}.${newSecret}`;
  const nextHash = sha256Hex(nextRawRefreshToken);

  const rotated = await Session.findOneAndUpdate(
    {
      _id: existing._id,
      refreshTokenHash: presentedHash,
      revokedAt: null,
      expiresAt: { $gt: now },
    },
    {
      $set: {
        refreshTokenHash: nextHash,
        previousRefreshTokenHash: presentedHash,
        lastUsedAt: now,
        userAgent: String(meta.userAgent || existing.userAgent || '').slice(0, 300),
        ipAddress: String(meta.ipAddress || existing.ipAddress || '').slice(0, 100),
      },
      $inc: { rotationCounter: 1 },
    },
    { new: true }
  );

  if (!rotated) {
    throw new AppError(SESSION_EXPIRED_MSG, 401);
  }

  const accessToken = issueAccessTokenForUser(user, rotated._id);
  return {
    token: accessToken,
    rawRefreshToken: nextRawRefreshToken,
    cookieOptions: getRefreshCookieOptions(rotated.expiresAt),
    sessionId: String(rotated._id),
    expiresAt: rotated.expiresAt,
    user: serializeUserPublic(user),
  };
}

async function logoutSingleSession(rawRefreshToken, currentSessionId, actorUser = null, meta = {}) {
  const now = getNow();
  let targetId = currentSessionId || null;

  if (!targetId && rawRefreshToken && typeof rawRefreshToken === 'string' && rawRefreshToken.includes('.')) {
    const [sid] = rawRefreshToken.split('.');
    if (mongoose.Types.ObjectId.isValid(sid)) targetId = sid;
  }

  if (targetId) {
    await Session.updateOne(
      { _id: targetId, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: 'USER_LOGOUT' } }
    );
    if (actorUser) {
      await recordAuditLog({
        userId: actorUser.id,
        userRole: actorUser.role,
        action: 'SESSION_LOGGED_OUT',
        entityType: 'Session',
        entityId: targetId,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
    }
  }
  return { loggedOut: true };
}

async function revokeAllUserSessions(userId, reason = 'USER_LOGOUT_ALL', excludeSessionId = null) {
  const now = getNow();
  const filter = { userId, revokedAt: null };
  if (excludeSessionId) {
    filter._id = { $ne: excludeSessionId };
  }
  const res = await Session.updateMany(filter, {
    $set: { revokedAt: now, revokedReason: reason },
  });
  return res.modifiedCount || 0;
}

async function listUserSessions(userId, currentSessionId = null) {
  const now = getNow();
  const sessions = await Session.find({
    userId,
    revokedAt: null,
    expiresAt: { $gt: now },
  })
    .sort({ lastUsedAt: -1, createdAt: -1 })
    .lean();

  return sessions.map((s) => ({
    id: String(s._id),
    isCurrent: Boolean(currentSessionId && String(s._id) === String(currentSessionId)),
    userAgent: s.userAgent || '',
    ipAddress: s.ipAddress || '',
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    expiresAt: s.expiresAt,
  }));
}

async function revokeSpecificSession(sessionId, actorUser, meta = {}) {
  const session = await Session.findById(sessionId);
  if (!session) throw new AppError('الجلسة غير موجودة', 404);

  const isOwner = String(session.userId) === String(actorUser.id);
  const isSuperOrAdminManager =
    actorUser.role === ROLES.SUPER_ADMIN ||
    (actorUser.role === ROLES.ADMIN && Array.isArray(actorUser.permissions) && actorUser.permissions.includes(PERMISSIONS.MANAGE_ADMINS));

  if (!isOwner && !isSuperOrAdminManager) {
    throw new AppError('ليس لديك صلاحية إنهاء هذه الجلسة', 403);
  }

  if (!session.revokedAt) {
    session.revokedAt = getNow();
    session.revokedReason = isOwner ? 'REVOKED_BY_USER' : 'REVOKED_BY_ADMIN';
    await session.save();
  }

  await recordAuditLog({
    userId: actorUser.id,
    userRole: actorUser.role,
    action: 'SESSION_REVOKED',
    entityType: 'Session',
    entityId: session._id,
    newValues: { targetUserId: String(session.userId), reason: session.revokedReason },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { revoked: true };
}

async function changeOwnPassword(userId, { currentPassword, newPassword }, meta = {}, currentSessionId = null) {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) throw new AppError('المستخدم غير موجود', 404);

  const ok = await bcrypt.compare(String(currentPassword), user.passwordHash);
  if (!ok) throw new AppError('كلمة المرور الحالية غير صحيحة', 400);

  if (String(newPassword).length < 8) {
    throw new AppError('كلمة المرور الجديدة يجب أن لا تقل عن 8 أحرف', 400);
  }

  user.passwordHash = await bcrypt.hash(String(newPassword), 12);
  await user.save();

  // Revoke all other active sessions on other devices
  await revokeAllUserSessions(user._id, 'PASSWORD_CHANGED_OTHER_SESSIONS', currentSessionId);

  await recordAuditLog({
    userId: user._id,
    userRole: user.role,
    action: 'PASSWORD_CHANGED',
    entityType: 'User',
    entityId: user._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });
  return { changed: true };
}

async function createPasswordResetToken(email, meta = {}) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const user = await User.findOne({ email: normalizedEmail });
  if (!user) {
    // Anti-enumeration: identical generic success response
    return { requested: true };
  }

  const cfg = getEnvConfig();
  const rawToken = crypto.randomBytes(32).toString('hex');
  user.passwordResetTokenHash = sha256Hex(rawToken);
  user.passwordResetExpiresAt = new Date(getNow().getTime() + cfg.passwordResetExpiresMinutes * 60 * 1000);
  await user.save();

  await emailService.sendPasswordResetEmail({
    email: user.email,
    name: user.name,
    token: rawToken,
    expiresMinutes: cfg.passwordResetExpiresMinutes,
  });

  await recordAuditLog({
    userId: user._id,
    userRole: user.role,
    action: 'PASSWORD_RESET_REQUESTED',
    entityType: 'User',
    entityId: user._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { requested: true };
}

async function resetPasswordWithToken({ email, resetToken, newPassword }, meta = {}) {
  const tokenHash = sha256Hex(String(resetToken || ''));
  const now = getNow();
  const user = await User.findOne({
    email: String(email || '').trim().toLowerCase(),
    passwordResetTokenHash: tokenHash,
    passwordResetExpiresAt: { $gt: now },
  }).select('+passwordHash +passwordResetTokenHash +passwordResetExpiresAt');

  if (!user) {
    throw new AppError('رابط إعادة التعيين غير صالح أو منتهي الصلاحية', 400);
  }
  if (String(newPassword || '').length < 8) {
    throw new AppError('كلمة المرور الجديدة يجب ألا تقل عن 8 أحرف', 400);
  }

  user.passwordHash = await bcrypt.hash(String(newPassword), 12);
  user.passwordResetTokenHash = undefined;
  user.passwordResetExpiresAt = undefined;
  user.tokenVersion = Number(user.tokenVersion || 0) + 1;
  await user.save();

  // Revoke ALL active sessions and require re-login
  await revokeAllUserSessions(user._id, 'PASSWORD_RESET');

  // Best effort security notification email (never roll back password reset if notification fails, or log warning)
  await emailService
    .sendPasswordChangedEmail({
      email: user.email,
      name: user.name,
    })
    .catch(() => {});

  await recordAuditLog({
    userId: user._id,
    userRole: user.role,
    action: 'PASSWORD_RESET_COMPLETED',
    entityType: 'User',
    entityId: user._id,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { reset: true };
}

// ─── Multi-Admin & Email Verification Management ──────────────────────────────

async function listAdmins() {
  const admins = await User.find({ role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] } })
    .populate('invitedBy', 'name code')
    .sort({ createdAt: -1 })
    .lean();
  return admins.map((u) => ({
    ...serializeUserPublic(u),
    invitedBy: u.invitedBy ? { id: String(u.invitedBy._id), name: u.invitedBy.name, code: u.invitedBy.code } : null,
    activatedAt: u.activatedAt || null,
    deactivatedAt: u.deactivatedAt || null,
  }));
}

async function createOrInviteAdmin(payload, actorUser, meta = {}) {
  const cleanEmail = String(payload.email || '').trim().toLowerCase();
  const cleanPhone = normalizeEgyptianPhone(payload.phone);
  if (!isValidEgyptianPhone(cleanPhone)) {
    throw new AppError('يرجى إدخال رقم هاتف مصري صحيح مكون من 11 رقماً يبدأ بـ 01', 400);
  }

  const exists = await User.exists({ email: cleanEmail });
  if (exists) {
    throw new AppError('يوجد مستخدم مسجل بنفس البريد الإلكتروني مسبقاً', 409);
  }

  const targetRole = payload.role === ROLES.SUPER_ADMIN ? ROLES.SUPER_ADMIN : ROLES.ADMIN;
  if (targetRole === ROLES.SUPER_ADMIN && actorUser.role !== ROLES.SUPER_ADMIN) {
    throw new AppError('فقط المدير العام الأعلى (SUPER_ADMIN) يمكنه إنشاء حساب مدير عام أعلى آخر', 403);
  }

  let assignedPermissions = [];
  if (targetRole === ROLES.SUPER_ADMIN) {
    assignedPermissions = ALL_PERMISSION_KEYS;
  } else {
    const requested = Array.isArray(payload.permissions) && payload.permissions.length > 0
      ? payload.permissions.filter((p) => ALL_PERMISSION_KEYS.includes(p))
      : DEFAULT_ADMIN_PERMISSIONS;

    // Prevent privilege escalation: non-super admin cannot assign permissions they don't hold
    if (actorUser.role !== ROLES.SUPER_ADMIN) {
      const unauthorizedPerms = requested.filter((p) => !(actorUser.permissions || []).includes(p));
      if (unauthorizedPerms.length > 0) {
        throw new AppError('لا يمكنك منح صلاحيات لا تمتلكها لحساب مدير جديد', 403);
      }
    }
    assignedPermissions = [...new Set(requested)];
  }

  const passwordRaw = String(payload.password || crypto.randomBytes(12).toString('hex'));
  if (passwordRaw.length < 8) {
    throw new AppError('كلمة المرور يجب ألا تقل عن 8 أحرف', 400);
  }

  const cfg = getEnvConfig();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const now = getNow();
  const passwordHash = await bcrypt.hash(passwordRaw, 12);
  const code = await generateNextUserCode(targetRole);

  const created = await User.create({
    code,
    name: payload.name.trim(),
    email: cleanEmail,
    phone: cleanPhone,
    passwordHash,
    role: targetRole,
    permissions: assignedPermissions,
    status: 'pending_verification',
    emailVerified: false,
    emailVerificationTokenHash: sha256Hex(rawToken),
    emailVerificationExpiresAt: new Date(now.getTime() + cfg.emailVerificationExpiresMinutes * 60 * 1000),
    invitedBy: actorUser.id,
    invitedAt: now,
    createdBy: actorUser.id,
    notes: (payload.notes || '').trim(),
  });

  try {
    await emailService.sendVerificationEmail({
      email: created.email,
      name: created.name,
      token: rawToken,
      expiresMinutes: cfg.emailVerificationExpiresMinutes,
      invitedByName: actorUser.name,
    });
  } catch (emailErr) {
    // Do not pretend email succeeded or leave broken orphan if SMTP delivery fails
    await User.deleteOne({ _id: created._id }).catch(() => {});
    throw emailErr;
  }

  await recordAuditLog({
    userId: actorUser.id,
    userRole: actorUser.role,
    action: 'ADMIN_INVITED',
    entityType: 'User',
    entityId: created._id,
    newValues: {
      code: created.code,
      email: created.email,
      role: created.role,
      permissions: created.permissions,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return serializeUserPublic(created);
}

async function verifyAdminEmail({ email, token }, meta = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const tokenHash = sha256Hex(String(token || ''));
  const now = getNow();

  const user = await User.findOne({
    email: cleanEmail,
    emailVerificationTokenHash: tokenHash,
    emailVerificationExpiresAt: { $gt: now },
  }).select('+emailVerificationTokenHash +emailVerificationExpiresAt');

  if (!user) {
    throw new AppError('رابط تأكيد البريد الإلكتروني غير صالح أو منتهي الصلاحية', 400);
  }

  user.emailVerified = true;
  user.emailVerifiedAt = now;
  user.emailVerificationTokenHash = undefined;
  user.emailVerificationExpiresAt = undefined;
  await user.save();

  await recordAuditLog({
    userId: user._id,
    userRole: user.role,
    action: 'ADMIN_EMAIL_VERIFIED',
    entityType: 'User',
    entityId: user._id,
    newValues: { email: user.email, emailVerified: true },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return {
    verified: true,
    status: user.status,
    requiresAdminActivation: user.status !== 'active',
  };
}

async function resendVerificationEmail({ email, userId }, actorUser = null, meta = {}) {
  const filter = userId ? { _id: userId } : { email: String(email || '').trim().toLowerCase() };
  const user = await User.findOne(filter);
  if (!user) {
    throw new AppError('الحساب غير موجود', 404);
  }
  if (user.emailVerified) {
    throw new AppError('البريد الإلكتروني مؤكد مسبقاً', 400);
  }

  const cfg = getEnvConfig();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const now = getNow();
  user.emailVerificationTokenHash = sha256Hex(rawToken);
  user.emailVerificationExpiresAt = new Date(now.getTime() + cfg.emailVerificationExpiresMinutes * 60 * 1000);
  await user.save();

  await emailService.sendVerificationEmail({
    email: user.email,
    name: user.name,
    token: rawToken,
    expiresMinutes: cfg.emailVerificationExpiresMinutes,
    invitedByName: actorUser?.name,
  });

  await recordAuditLog({
    userId: actorUser?.id || user._id,
    userRole: actorUser?.role || user.role,
    action: 'ADMIN_VERIFICATION_RESENT',
    entityType: 'User',
    entityId: user._id,
    newValues: { email: user.email },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return { sent: true };
}

async function activateAdmin(targetAdminId, actorUser, meta = {}) {
  const target = await User.findOne({
    _id: targetAdminId,
    role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] },
  });
  if (!target) throw new AppError('حساب المدير غير موجود', 404);

  if (target.role === ROLES.SUPER_ADMIN && actorUser.role !== ROLES.SUPER_ADMIN) {
    throw new AppError('لا يملك المدير العادي صلاحية تعديل حساب المدير العام الأعلى', 403);
  }
  if (!target.emailVerified) {
    throw new AppError('لا يمكن تفعيل حساب المدير قبل تأكيد البريد الإلكتروني أولاً', 400);
  }

  target.status = 'active';
  target.activatedAt = getNow();
  target.deactivatedAt = undefined;
  await target.save();

  await recordAuditLog({
    userId: actorUser.id,
    userRole: actorUser.role,
    action: 'ADMIN_ACTIVATED',
    entityType: 'User',
    entityId: target._id,
    newValues: { status: 'active', email: target.email },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return serializeUserPublic(target);
}

async function deactivateAdmin(targetAdminId, actorUser, meta = {}) {
  const target = await User.findOne({
    _id: targetAdminId,
    role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] },
  });
  if (!target) throw new AppError('حساب المدير غير موجود', 404);

  if (String(target._id) === String(actorUser.id)) {
    throw new AppError('لا يمكنك تعطيل حسابك الشخصي أثناء تسجيل الدخول', 400);
  }
  if (target.role === ROLES.SUPER_ADMIN && actorUser.role !== ROLES.SUPER_ADMIN) {
    throw new AppError('لا يملك المدير صلاحية تعطيل المدير العام الأعلى (SUPER_ADMIN)', 403);
  }

  if (target.role === ROLES.SUPER_ADMIN && target.status === 'active') {
    const activeSuperAdmins = await User.countDocuments({
      role: ROLES.SUPER_ADMIN,
      status: 'active',
    });
    if (activeSuperAdmins <= 1) {
      throw new AppError('لا يمكن تعطيل آخر مدير عام أعلى نشط في النظام', 409);
    }
  }

  const prevStatus = target.status;
  target.status = 'inactive';
  target.deactivatedAt = getNow();
  target.tokenVersion = Number(target.tokenVersion || 0) + 1;
  await target.save();

  await revokeAllUserSessions(target._id, 'ACCOUNT_DEACTIVATED');

  await recordAuditLog({
    userId: actorUser.id,
    userRole: actorUser.role,
    action: 'ADMIN_DEACTIVATED',
    entityType: 'User',
    entityId: target._id,
    previousValues: { status: prevStatus },
    newValues: { status: 'inactive' },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return serializeUserPublic(target);
}

async function updateAdminPermissions(targetAdminId, { role, permissions, name, phone }, actorUser, meta = {}) {
  const target = await User.findOne({
    _id: targetAdminId,
    role: { $in: [ROLES.SUPER_ADMIN, ROLES.ADMIN] },
  });
  if (!target) throw new AppError('حساب المدير غير موجود', 404);

  if (target.role === ROLES.SUPER_ADMIN && actorUser.role !== ROLES.SUPER_ADMIN) {
    throw new AppError('لا يملك المدير صلاحية تعديل المدير العام الأعلى', 403);
  }

  const prev = {
    role: target.role,
    permissions: [...(target.permissions || [])],
    name: target.name,
  };

  if (role && [ROLES.SUPER_ADMIN, ROLES.ADMIN].includes(role)) {
    if (role !== target.role && actorUser.role !== ROLES.SUPER_ADMIN) {
      throw new AppError('فقط المدير العام الأعلى يمكنه ترقية أو تغيير دور المدير', 403);
    }
    if (target.role === ROLES.SUPER_ADMIN && role !== ROLES.SUPER_ADMIN) {
      const activeSuperAdmins = await User.countDocuments({ role: ROLES.SUPER_ADMIN, status: 'active' });
      if (activeSuperAdmins <= 1) {
        throw new AppError('لا يمكن خفض صلاحيات آخر مدير عام أعلى نشط في النظام', 409);
      }
    }
    target.role = role;
  }

  if (target.role === ROLES.SUPER_ADMIN) {
    target.permissions = ALL_PERMISSION_KEYS;
  } else if (Array.isArray(permissions)) {
    const cleanPerms = [...new Set(permissions.filter((p) => ALL_PERMISSION_KEYS.includes(p)))];
    if (actorUser.role !== ROLES.SUPER_ADMIN) {
      const unauthorized = cleanPerms.filter((p) => !(actorUser.permissions || []).includes(p));
      if (unauthorized.length > 0) {
        throw new AppError('لا يمكنك منح صلاحيات لا تمتلكها', 403);
      }
    }
    target.permissions = cleanPerms;
  }

  if (name) target.name = String(name).trim();
  if (phone) {
    const cleanPhone = normalizeEgyptianPhone(phone);
    if (!isValidEgyptianPhone(cleanPhone)) throw new AppError('رقم الهاتف المصري غير صالح', 400);
    target.phone = cleanPhone;
  }

  await target.save();

  await recordAuditLog({
    userId: actorUser.id,
    userRole: actorUser.role,
    action: 'ADMIN_PERMISSIONS_UPDATED',
    entityType: 'User',
    entityId: target._id,
    previousValues: prev,
    newValues: { role: target.role, permissions: target.permissions, name: target.name },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  return serializeUserPublic(target);
}

async function getAdminActivityLogs(targetAdminId, queryParams = {}) {
  const limit = Math.min(100, Math.max(1, Number(queryParams.limit || 40)));
  return AuditLog.find({ userId: targetAdminId }).sort({ createdAt: -1 }).limit(limit).lean();
}

module.exports = {
  REFRESH_COOKIE_NAME,
  SESSION_EXPIRED_MSG,
  getRefreshCookieOptions,
  getClearRefreshCookieOptions,
  generateNextUserCode,
  ensureInitialSeedData,
  serializeUserPublic,
  getAuthStatus,
  bootstrapFirstAdmin,
  login,
  refreshSession,
  logoutSingleSession,
  revokeAllUserSessions,
  listUserSessions,
  revokeSpecificSession,
  changeOwnPassword,
  createPasswordResetToken,
  resetPasswordWithToken,
  listAdmins,
  createOrInviteAdmin,
  verifyAdminEmail,
  resendVerificationEmail,
  activateAdmin,
  deactivateAdmin,
  updateAdminPermissions,
  getAdminActivityLogs,
};
