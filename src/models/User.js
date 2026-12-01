const mongoose = require('mongoose');
const { ROLES, USER_STATUSES, ALL_PERMISSION_KEYS } = require('../constants/amana');

const userSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, sparse: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true, index: true },
    passwordHash: { type: String, required: true, select: false },
    role: {
      type: String,
      enum: [ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.DISTRIBUTOR],
      required: true,
      index: true,
    },
    permissions: {
      type: [String],
      enum: ALL_PERMISSION_KEYS,
      default: [],
    },
    status: { type: String, enum: USER_STATUSES, default: 'active', index: true },
    emailVerified: { type: Boolean, default: false, index: true },
    emailVerifiedAt: { type: Date },
    emailVerificationTokenHash: { type: String, select: false },
    emailVerificationExpiresAt: { type: Date, select: false },
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpiresAt: { type: Date, select: false },
    tokenVersion: { type: Number, default: 0 },
    governorate: { type: String, trim: true },
    address: { type: String, trim: true },
    notes: { type: String, trim: true },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    invitedAt: { type: Date },
    activatedAt: { type: Date },
    deactivatedAt: { type: Date },
    lastLoginAt: { type: Date },
    isTestData: { type: Boolean, default: false, index: true },
    seedKey: { type: String, sparse: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

userSchema.index({ role: 1, status: 1 });

module.exports = mongoose.model('User', userSchema);
