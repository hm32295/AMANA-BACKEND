const mongoose = require('mongoose');
const {
  CONDITION_KEYS,
  ECONOMIC_STATUS_KEYS,
  SOCIAL_STATUS_KEYS,
  PRIMARY_CASE_TYPE_KEYS,
  BENEFICIARY_REQUEST_STATUSES,
} = require('../constants/amana');

const beneficiaryRequestSchema = new mongoose.Schema(
  {
    requestNumber: { type: String, required: true, unique: true, index: true },
    requestType: {
      type: String,
      enum: ['ADD_NEW_BENEFICIARY', 'ADD_CASE_FOR_EXISTING'],
      required: true,
    },
    targetBeneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', default: null },
    targetFamilyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Family', default: null },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    fullName: { type: String, required: true, trim: true },
    fullNameNormalized: { type: String, required: true, index: true },
    phone: { type: String, required: true, trim: true, index: true },
    alternativePhone: { type: String, trim: true },
    nationalIdHash: { type: String, index: true },
    nationalIdEncrypted: { type: String, select: false },
    nationalIdLast4: { type: String },
    governorate: { type: String, required: true, trim: true },
    cityDistrict: { type: String, required: true, trim: true },
    village: { type: String, trim: true },
    detailedAddress: { type: String, required: true, trim: true },
    familyHeadName: { type: String, trim: true },
    familySize: { type: Number, default: 1, min: 1 },
    familyMembers: {
      type: [
        {
          fullName: { type: String, required: true, trim: true },
          relationship: { type: String, required: true, trim: true },
          ageOrBirthDate: { type: String, required: true, trim: true },
          notes: { type: String, trim: true },
        },
      ],
      default: [],
    },

    // Canonical single-choice classification fields
    economicStatus: {
      type: String,
      enum: ECONOMIC_STATUS_KEYS,
      default: 'POOR',
      index: true,
    },
    socialStatus: {
      type: String,
      enum: SOCIAL_STATUS_KEYS,
      default: 'OTHER',
      index: true,
    },
    primaryCaseType: {
      type: String,
      enum: PRIMARY_CASE_TYPE_KEYS,
      default: 'OTHER',
      index: true,
    },

    // Legacy fields preserved cleanly for backward compatibility & migration
    socialCondition: { type: String, trim: true, default: '' },
    economicCondition: { type: String, trim: true, default: '' },
    legacyConditions: { type: [String], default: [] },
    conditions: {
      type: [{ type: String, enum: CONDITION_KEYS }],
      default: [],
    },

    caseDescription: { type: String, trim: true },
    notes: { type: String, trim: true },
    supportingDocuments: {
      type: [
        {
          filename: String,
          originalName: String,
          mimeType: String,
          size: Number,
          uploadedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: BENEFICIARY_REQUEST_STATUSES,
      default: 'PENDING_REVIEW',
      index: true,
    },
    possibleDuplicates: {
      type: [
        {
          beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary' },
          beneficiaryCode: String,
          fullName: String,
          matchReason: String,
        },
      ],
      default: [],
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    reviewNotes: { type: String, trim: true },
    rejectionReason: { type: String, trim: true },
    requestedInfoNotes: { type: String, trim: true },
    approvedBeneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary' },
    resubmissionHistory: {
      type: [
        {
          resubmittedAt: { type: Date, default: Date.now },
          distributorNote: String,
          updatedFields: [String],
        },
      ],
      default: [],
    },
    isTestData: { type: Boolean, default: false, index: true },
    seedKey: { type: String, sparse: true, index: true },
  },
  { timestamps: true }
);

beneficiaryRequestSchema.index({ submittedBy: 1, status: 1, createdAt: -1 });
beneficiaryRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('BeneficiaryRequest', beneficiaryRequestSchema);
