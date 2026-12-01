let testNowProvider = null;

function getNow() {
  if (process.env.NODE_ENV === 'test' && typeof testNowProvider === 'function') {
    const val = testNowProvider();
    return val instanceof Date ? val : new Date(val);
  }
  return new Date();
}

function getNowUnixSeconds() {
  return Math.floor(getNow().getTime() / 1000);
}

function setTestClock(providerOrDate) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setTestClock can only be used in test environment');
  }
  if (!providerOrDate) {
    testNowProvider = null;
    return;
  }
  if (typeof providerOrDate === 'function') {
    testNowProvider = providerOrDate;
  } else {
    const fixed = new Date(providerOrDate);
    testNowProvider = () => new Date(fixed.getTime());
  }
}

function resetTestClock() {
  testNowProvider = null;
}

module.exports = {
  getNow,
  getNowUnixSeconds,
  setTestClock,
  resetTestClock,
};
