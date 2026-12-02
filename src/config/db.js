
const mongoose = require('mongoose');
const { getEnvConfig } = require('./env');

let memoryReplSet = null;
let memoryReplSetPromise = null;

let connectionPromise = null;
let activeConnectionUri = null;

async function getDatabaseUri(overrideUri) {
  const cfg = getEnvConfig();

  let uri = overrideUri || cfg.mongodbUri;

  if ((!uri || cfg.useInMemoryMongo) && !cfg.isProduction) {
    const { MongoMemoryReplSet } = require('mongodb-memory-server');

    if (!memoryReplSet) {
      if (!memoryReplSetPromise) {
        memoryReplSetPromise = MongoMemoryReplSet.create({
          replSet: {
            count: 1,
            storageEngine: 'wiredTiger',
          },
        })
          .then((instance) => {
            memoryReplSet = instance;
            return instance;
          })
          .finally(() => {
            memoryReplSetPromise = null;
          });
      }

      await memoryReplSetPromise;
    }

    uri = memoryReplSet.getUri('amana');
  }

  if (!uri) {
    throw new Error(
      'MONGODB_URI is required to connect to the AMANA database.'
    );
  }

  return uri;
}

async function connectDatabase(overrideUri) {
  const uri = await getDatabaseUri(overrideUri);

  mongoose.set('strictQuery', true);

  // Reuse an already established connection.
  if (
    mongoose.connection.readyState === 1 &&
    activeConnectionUri === uri
  ) {
    return mongoose.connection;
  }

  // Reuse only an actual pending connection attempt.
  if (
    connectionPromise &&
    activeConnectionUri === uri
  ) {
    return connectionPromise;
  }

  // If another URI is active, close the old connection first.
  if (
    mongoose.connection.readyState !== 0 &&
    activeConnectionUri !== uri
  ) {
    await mongoose.disconnect();
  }

  // A connection may have been disconnected after a previous success.
  // Do not reuse an old resolved Promise.
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  activeConnectionUri = uri;

  const pending = (async () => {
    try {
      await mongoose.connect(uri, {
        maxPoolSize: 10,
        minPoolSize: 0,
        serverSelectionTimeoutMS: 15000,
        connectTimeoutMS: 10000,
        socketTimeoutMS: 45000,
      });

      console.log('MongoDB connected successfully.');

      return mongoose.connection;
    } catch (error) {
      activeConnectionUri = null;
      throw error;
    } finally {
      if (connectionPromise === pending) {
        connectionPromise = null;
      }
    }
  })();

  connectionPromise = pending;

  return pending;
}

async function disconnectDatabase() {
  connectionPromise = null;
  activeConnectionUri = null;

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  if (memoryReplSet) {
    await memoryReplSet.stop();
    memoryReplSet = null;
  }

  memoryReplSetPromise = null;
}

module.exports = {
  connectDatabase,
  disconnectDatabase,
};
