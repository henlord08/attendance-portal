const { AppError } = require('./errors');

function requireOperator(identity, operator) {
    if (!operator || !identity.email || identity.email.toLowerCase() !== operator.email.toLowerCase()) {
        throw new AppError(403, 'OPERATOR_REQUIRED', 'Ask the event administrator to assign your account to this event.');
    }
    if (identity.email_verified !== true) {
        throw new AppError(403, 'EMAIL_VERIFICATION_REQUIRED', 'Verify your email address before recording attendance.');
    }
}

module.exports = { requireOperator };
