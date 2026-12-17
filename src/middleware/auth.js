const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const User = require('../models/User');

// Same wording as the login response, so a suspended user sees one consistent message.
const ACCOUNT_SUSPENDED_MESSAGE = 'Your account has been suspended. Please contact support@aquatalentz.com.';

// A valid JWT only proves the user WAS logged in. This checks the account itself on every
// request, so an admin deactivation takes effect on the very next call and reactivation
// restores the same token. Outcomes: ok | invalid | missing | mismatch | suspended.
const resolveAccount = async (decoded) => {
  if (!decoded || !mongoose.Types.ObjectId.isValid(decoded.userId)) {
    return { outcome: 'invalid' };
  }

  // Hydrated (not lean) on purpose: users created before isActive existed have no such field,
  // and only hydration applies the schema default (true). Only an explicit false suspends.
  const user = await User.findById(decoded.userId).select('userType isActive');

  if (!user) {
    return { outcome: 'missing' };
  }

  if (user.userType !== decoded.userType) {
    return { outcome: 'mismatch' };
  }

  if (user.isActive === false) {
    return { outcome: 'suspended' };
  }

  return { outcome: 'ok', user };
};

const requireAuth = async (req, res, next) => {
  let decoded;

  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const token = authHeader.split(' ')[1];

    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired' });
    }

    return res.status(401).json({ error: 'Invalid token' });
  }

  let account;

  try {
    account = await resolveAccount(decoded);
  } catch (error) {
    // Fail closed: if the account cannot be checked, access is not granted.
    console.error(JSON.stringify({ event: 'auth_account_lookup_failed', error: error && error.name }));
    return res.status(500).json({ error: 'Server error' });
  }

  if (account.outcome === 'missing') {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (account.outcome === 'invalid' || account.outcome === 'mismatch') {
    return res.status(401).json({ error: 'Invalid token' });
  }

  if (account.outcome === 'suspended') {
    return res.status(403).json({
      success: false,
      error: ACCOUNT_SUSPENDED_MESSAGE,
      message: ACCOUNT_SUSPENDED_MESSAGE,
      code: 'ACCOUNT_SUSPENDED'
    });
  }

  req.user = {
    userId: decoded.userId,
    userType: account.user.userType
  };

  next();
};

const requireUserType = (...types) => {
  return (req, res, next) => {
    if (!req.user || !types.includes(req.user.userType)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
};

// Anything that is not a currently valid, active account is treated as anonymous, so a suspended
// or deleted user's old token cannot reach protected media or personalised data, while public
// pages keep working.
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const account = await resolveAccount(decoded);

      if (account.outcome === 'ok') {
        req.user = {
          userId: decoded.userId,
          userType: account.user.userType
        };
      }
    }
  } catch (error) {
    // Invalid token or a failed lookup: continue as anonymous.
  }

  next();
};

module.exports = { requireAuth, requireUserType, optionalAuth, ACCOUNT_SUSPENDED_MESSAGE };
