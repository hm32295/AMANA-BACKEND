const mongoose = require('mongoose');
const { ASSIGNMENT_STATUSES, VERIFICATION_MODES, UNIT_TYPES } = require('../constants/amana');

const fundingSummarySchema = new mongoose.Schema(
  {
    donationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Donation' },
    assistanceType: { type: String, required: true },
    amount: { type: Number, default: 0, min: 0 },
    quantity: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const assignmentSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, index: true },
    distributorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyCampaignName: { type: String, trim: true },
    assistanceType: { type: String, required: true, index: true },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash', index: true },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    currency: { type: String, default: 'EGP' },
    totalBeneficiaries: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, default: 0, min: 0 },
    totalQuantity: { type: Number, default: 0, min: 0 },
    fundingSummary: { type: [fundingSummarySchema], default: [] },
    assignmentDate: { type: Date, default: Date.now, index: true },
    dueDate: { type: Date },
    verificationMethodOverride: { type: String, enum: [null, ...VERIFICATION_MODES], default: null },
    requireApprovalWhenUnverified: { type: Boolean, default: null },
    status: { type: String, enum: ASSIGNMENT_STATUSES, default: 'assigned', index: true },
    notes: { type: String, trim: true },
    idempotencyKey: { type: String, unique: true, sparse: true },
    isTestData: { type: Boolean, default: false, index: true },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

assignmentSchema.index({ distributorId: 1, status: 1, createdAt: -1 });
assignmentSchema.index({ assistanceType: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('Assignment', assignmentSchema);
