const mongoose = require('mongoose');
const { ECONOMIC_STATUS_KEYS } = require('../constants/amana');

const familySchema = new mongoose.Schema(
  {
    familyCode: { type: String, required: true, unique: true, index: true },
    headName: { type: String, required: true, trim: true, index: true },
    headNameNormalized: { type: String, required: true, index: true },
    nationalIdHash: { type: String, unique: true, sparse: true, index: true },
    nationalIdEncrypted: { type: String, select: false },
    nationalIdLast4: { type: String },
    primaryPhone: { type: String, required: true, trim: true, index: true },
    alternativePhone: { type: String, trim: true, index: true },
    governorate: { type: String, required: true, trim: true, index: true },
    cityDistrict: { type: String, required: true, trim: true },
    village: { type: String, trim: true },
    detailedAddress: { type: String, required: true, trim: true },
    membersCount: { type: Number, default: 1, min: 1 },
    economicStatus: { type: String, enum: ECONOMIC_STATUS_KEYS, default: 'POOR', index: true },
    economicSituation: { type: String, trim: true, default: '' },
    socialStatus: { type: String, trim: true, default: 'OTHER' },
    housingInfo: { type: String, trim: true },
    fileStatus: { type: String, enum: ['active', 'archived', 'suspended'], default: 'active', index: true },
    internalNotes: { type: String, select: false },
    privacyConsentGiven: { type: Boolean, default: true },
    registrationDate: { type: Date, default: Date.now },
    isTestData: { type: Boolean, default: false, index: true },
    seedKey: { type: String, sparse: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

familySchema.index({ headNameNormalized: 1, primaryPhone: 1 });

module.exports = mongoose.model('Family', familySchema);
