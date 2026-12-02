
const { connectDatabase } = require('./src/config/db');
const { getEnvConfig } = require('./src/config/env');

const app = require('./src/app');

const {
  ensureInitialSeedData,
} = require('./src/services/authService');

const {
  migrateLegacyCampaignData,
} = require('./src/scripts/migrateRemoveCampaigns');

const {
  migrateBeneficiaryClassifications,
} = require('./src/scripts/migrateBeneficiaryClassifications');

const {
  startVerificationCleanupJob,
} = require('./src/jobs/expireVerifications');

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function connectWithRetry(maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(
        `Connecting to MongoDB... Attempt ${attempt}/${maxAttempts}`
      );

      await connectDatabase();

      console.log('MongoDB connection is ready.');

      return;
    } catch (error) {
      console.error(
        `MongoDB connection attempt ${attempt} failed:`,
        error.message
      );

      if (attempt === maxAttempts) {
        throw error;
      }

      const delay = Math.min(2000 * (2 ** (attempt - 1)), 30000);

      console.log(`Retrying MongoDB connection in ${delay / 1000} seconds...`);

      await sleep(delay);
    }
  }
}

async function start() {
  const cfg = getEnvConfig();

  try {
    await connectWithRetry();

    await ensureInitialSeedData();

    await migrateLegacyCampaignData();

    await migrateBeneficiaryClassifications();

    startVerificationCleanupJob();

    app.listen(cfg.port, '0.0.0.0', () => {
      console.log(
        `AMANA Backend API listening on http://0.0.0.0:${cfg.port}`
      );
    });
  } catch (error) {
    console.error('Failed to start AMANA backend:', error);

    process.exit(1);
  }
}

start();
