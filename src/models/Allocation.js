const mongoose = require('mongoose');
const { ALLOCATION_STATUSES, UNIT_TYPES } = require('../constants/amana');

const sourceBreakdownSchema = new mongoose.Schema(
  {
    donationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Donation', required: true },
    assistanceType: { type: String, required: true },
    amount: { type: Number, default: 0, min: 0 },
    quantity: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const allocationSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, index: true },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Assignment', default: null, index: true },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyCampaignName: { type: String, trim: true },
    assistanceType: { type: String, required: true, index: true },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash', index: true },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, index: true },
    familyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Family', required: true, index: true },
    allocatedAmount: { type: Number, default: 0, min: 0 },
    allocatedQuantity: { type: Number, default: 0, min: 0 },
    distributedAmount: { type: Number, default: 0, min: 0 },
    distributedQuantity: { type: Number, default: 0, min: 0 },
    allocationDate: { type: Date, default: Date.now },
    expirationDate: { type: Date },
    status: { type: String, enum: ALLOCATION_STATUSES, default: 'APPROVED', index: true },
    sourceBreakdown: { type: [sourceBreakdownSchema], default: [] },
    notes: { type: String, trim: true },
    isTestData: { type: Boolean, default: false, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

allocationSchema.index({ assistanceType: 1, status: 1, createdAt: -1 });
allocationSchema.index({ 'sourceBreakdown.donationId': 1 });
allocationSchema.index({ 'sourceBreakdown.assistanceType': 1 });

module.exports = mongoose.model('Allocation', allocationSchema);
