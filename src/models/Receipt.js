const mongoose = require('mongoose');
const { VERIFICATION_MODES, UNIT_TYPES } = require('../constants/amana');

const receiptSchema = new mongoose.Schema(
  {
    receiptNumber: { type: String, required: true, unique: true, index: true },
    disbursementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Disbursement', required: true, unique: true },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Assignment' },
    assignmentReference: { type: String },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyCampaignName: { type: String, trim: true },
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, index: true },
    beneficiaryName: { type: String, required: true },
    familyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Family', required: true },
    distributorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    distributorName: { type: String, required: true },
    assistanceType: { type: String, required: true },
    assistanceTypeLabelAr: { type: String, required: true },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash' },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    amount: { type: Number, default: 0 },
    quantity: { type: Number, default: 0 },
    currency: { type: String, default: 'EGP' },
    verificationMethod: { type: String, enum: VERIFICATION_MODES, required: true },
    transactionReference: { type: String, required: true, index: true },
    notes: { type: String, trim: true },
    issuedAt: { type: Date, default: Date.now, index: true },
    isTestData: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Receipt', receiptSchema);
