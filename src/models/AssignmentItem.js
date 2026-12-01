const mongoose = require('mongoose');
const { ASSIGNMENT_STATUSES, UNIT_TYPES } = require('../constants/amana');

const itemSourceBreakdownSchema = new mongoose.Schema(
  {
    donationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Donation', required: true },
    assistanceType: { type: String, required: true },
    amount: { type: Number, default: 0, min: 0 },
    quantity: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const assignmentItemSchema = new mongoose.Schema(
  {
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Assignment', required: true, index: true },
    allocationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Allocation', required: true, index: true },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    distributorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    beneficiaryId: { type: mongoose.Schema.Types.ObjectId, ref: 'Beneficiary', required: true, index: true },
    familyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Family', required: true },
    assistanceType: { type: String, required: true, index: true },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash' },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    approvedAmount: { type: Number, default: 0, min: 0 },
    approvedQuantity: { type: Number, default: 0, min: 0 },
    distributedAmount: { type: Number, default: 0, min: 0 },
    distributedQuantity: { type: Number, default: 0, min: 0 },
    sourceBreakdown: { type: [itemSourceBreakdownSchema], default: [] },
    status: { type: String, enum: ASSIGNMENT_STATUSES, default: 'assigned', index: true },
    instructions: { type: String, trim: true },
    reassignedFromDistributorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reassignedAt: { type: Date },
    isTestData: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

assignmentItemSchema.index({ distributorId: 1, beneficiaryId: 1, status: 1 });
assignmentItemSchema.index({ allocationId: 1, status: 1 });
assignmentItemSchema.index({ assignmentId: 1, status: 1 });

module.exports = mongoose.model('AssignmentItem', assignmentItemSchema);
