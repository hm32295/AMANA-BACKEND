class AppError extends Error {
  constructor(message, statusCode = 400, codeOrDetails = 'OPERATION_FAILED', maybeDetails = null) {
    super(message);
    this.statusCode = statusCode;
    if (typeof codeOrDetails === 'string' && codeOrDetails.trim()) {
      this.code = codeOrDetails.trim();
      this.details = maybeDetails;
    } else {
      this.code = statusCode === 400 ? 'VALIDATION_ERROR' : 'OPERATION_FAILED';
      this.details = codeOrDetails || maybeDetails || null;
    }
    this.isOperational = true;
  }
}

module.exports = { AppError };
