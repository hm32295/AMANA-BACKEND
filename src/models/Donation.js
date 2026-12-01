const mongoose = require('mongoose');
const { UNIT_TYPES } = require('../constants/amana');

const donationSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, index: true },
    amount: { type: Number, default: 0, min: 0 },
    quantity: { type: Number, default: 0, min: 0 },
    unitType: { type: String, enum: UNIT_TYPES, default: 'cash', index: true },
    unitLabel: { type: String, default: 'ج.م', trim: true },
    currency: { type: String, default: 'EGP' },
    donationTypeKey: { type: String, required: true, index: true },
    donationTypeId: { type: mongoose.Schema.Types.ObjectId, ref: 'DonationType' },
    donorName: { type: String, default: 'فاعل خير', trim: true },
    donorPhone: { type: String, trim: true },
    donationDate: { type: Date, required: true, index: true },
    paymentMethod: { type: String, required: true, trim: true },
    legacyCampaignId: { type: mongoose.Schema.Types.ObjectId, default: null },
    legacyCampaignName: { type: String, trim: true },
    restrictionsNote: { type: String, trim: true },
    description: { type: String, trim: true },
    supportingDocuments: {
      type: [
        {
          filename: String,
          originalName: String,
          mimeType: String,
          size: Number,
        },
      ],
      default: [],
    },
    status: { type: String, enum: ['completed', 'reversed'], default: 'completed', index: true },
    balanceVersion: { type: Number, default: 0 },
    isTestData: { type: Boolean, default: false, index: true },
    seedKey: { type: String, sparse: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

donationSchema.index({ donationTypeKey: 1, donationDate: -1 });

module.exports = mongoose.model('Donation', donationSchema);
