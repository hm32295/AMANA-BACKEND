const mongoose = require('mongoose');
const { connectDatabase } = require('../config/db');
const {
  User,
  Family,
  FamilyMember,
  Beneficiary,
  BeneficiaryCase,
  BeneficiaryRequest,
  Donation,
  Allocation,
  Assignment,
  AssignmentItem,
  CustodyTransaction,
  Disbursement,
  DeliveryAttempt,
  Receipt,
  FinancialLedger,
} = require('../models');

function assertNotProduction() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('BLOCKED: Test data cleanup is strictly forbidden when NODE_ENV=production.');
  }
}

async function cleanupTestData() {
  assertNotProduction();

  const models = [
    ['Receipt', Receipt],
    ['DeliveryAttempt', DeliveryAttempt],
    ['Disbursement', Disbursement],
    ['FinancialLedger', FinancialLedger],
    ['CustodyTransaction', CustodyTransaction],
    ['AssignmentItem', AssignmentItem],
    ['Assignment', Assignment],
    ['Allocation', Allocation],
    ['Donation', Donation],
    ['BeneficiaryRequest', BeneficiaryRequest],
    ['BeneficiaryCase', BeneficiaryCase],
    ['Beneficiary', Beneficiary],
    ['FamilyMember', FamilyMember],
    ['Family', Family],
    ['User', User],
  ];

  const deletedCounts = {};
  for (const [label, Model] of models) {
    const res = await Model.deleteMany({ isTestData: true });
    deletedCounts[label] = res.deletedCount || 0;
  }

  return deletedCounts;
}

if (require.main === module) {
  (async () => {
    assertNotProduction();
    await connectDatabase();
    const deleted = await cleanupTestData();
    console.log('AMANA Test Data Cleanup Complete:', JSON.stringify(deleted, null, 2));
    await mongoose.disconnect();
    process.exit(0);
  })().catch((err) => {
    console.error('Test Data Cleanup Failed:', err);
    process.exit(1);
  });
}

module.exports = { cleanupTestData };
