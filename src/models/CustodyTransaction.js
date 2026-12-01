const mongoose = require('mongoose');
const { CUSTODY_TX_TYPES, UNIT_TYPES } = require('../constants/amana');

const custodyTransactionSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, index: true },
    distributorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyCampaignName: { type: String, trim: true },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Assignment', default: null },
    assistanceType: { type: String, required: true, index: true },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash' },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    type: { type: String, enum: CUSTODY_TX_TYPES, required: true, index: true },
    amount: { type: Number, default: 0, min: 0 },
    quantity: { type: Number, default: 0, min: 0 },
    reason: { type: String, trim: true },
    reconciliationRef: { type: String, trim: true },
    idempotencyKey: { type: String, unique: true, sparse: true },
    supportingDocument: { type: String },
    isTestData: { type: Boolean, default: false, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

custodyTransactionSchema.index({ distributorId: 1, assistanceType: 1, unitType: 1, type: 1 });

module.exports = mongoose.model('CustodyTransaction', custodyTransactionSchema);
