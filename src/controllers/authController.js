const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

const User = require('../models/User');
const Company = require('../models/Company');
const Student = require('../models/Student');
const AvailableService = require('../models/AvailableService');
const ActiveSubscription = require('../models/ActiveSubscription');
const PasswordResetToken = require('../models/PasswordResetToken');
const {
  companyRegisterSchema,
  studentRegistrationSchema,
  forgotPasswordSchema,
  verifyResetTokenSchema,
  resetPasswordSchema
} = require('../utils/validation');
const { sendPasswordResetEmail } = require('../services/emailService');
const notificationService = require('../services/notificationService');

const trimTrailingSlash = (value = '') => value.replace(/\/$/, '');
const getFrontendBaseUrl = () => {
  const configuredBase = process.env.FRONTEND_URL || process.env.FRONTEND_BASE_URL || process.env.APP_BASE_URL || 'http://localhost:3000';
  return trimTrailingSlash(String(configuredBase).trim());
};

// Helper to check if email is already taken across all user types
const isEmailTaken = async (email) => {
  const normalizedEmail = email.toLowerCase().trim();

  const [studentExists, companyExists] = await Promise.all([
    Student.exists({ email: normalizedEmail }),
    Company.exists({ email: normalizedEmail })
  ]);

  const isAdminEmail = process.env.ADMIN_EMAIL?.toLowerCase() === normalizedEmail;

  return studentExists || companyExists || isAdminEmail;
};

// Helper to find user by email across all user types
// Returns { user, userType, profileRecord } or null
const findUserByEmail = async (email) => {
  const normalizedEmail = email.toLowerCase().trim();

  // Check Student first
  const student = await Student.findOne({ email: normalizedEmail }).populate('userId');
  if (student && student.userId) {
    return {
      user: student.userId,
      userType: 'student',
      profileRecord: student
    };
  }

  // Check Company
  const company = await Company.findOne({ email: normalizedEmail }).populate('userId');
  if (company && company.userId) {
    return {
      user: company.userId,
      userType: 'company',
      profileRecord: company
    };
  }

  // Check Admin (email stored in env, user in database)
  if (process.env.ADMIN_EMAIL?.toLowerCase() === normalizedEmail) {
    const adminUser = await User.findOne({ userType: 'admin' });
    if (adminUser) {
      return {
        user: adminUser,
        userType: 'admin',
        profileRecord: null
      };
    }
  }

  return null;
};

exports.login = async (req, res) => {
  try {
    const { username, password, userType } = req.body;

    // validation
    if (!username || !password || !userType) {
      return res.status(400).json({
        error: 'Username, password, and userType are required'
      });
    }

    if (username.length < 3 || username.length > 30) {
      return res.status(400).json({
        error: 'Username must be 3-30 characters'
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters'
      });
    }

    if (!['admin', 'company', 'student'].includes(userType)) {
      return res.status(400).json({
        error: 'userType must be admin, company, or student'
      });
    }

    // find user
    const user = await User.findOne({
      username: username.toLowerCase(),
      userType
    });

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

   

    // password check
    const isMatch = await bcrypt.compare(password, user.passwordHash);

    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Your account has been suspended. Please contact support@aquatalentz.com.'
      });
    }

    let company = null;
    let student = null;

    if (userType === 'company') {
      company = await Company.findOne({ userId: user._id });

      if (company.status === 'pending') {
        return res.status(403).json({
          error: 'Your company account is pending approval'
        });
      }

      if (company.status === 'rejected') {
        return res.status(403).json({
          error: `Your company registration was rejected. Reason: ${company.rejectionReason}`
        });
      }
    }

    if (userType === 'student') {
      student = await Student.findOne({ userId: user._id });
    }

    const payload = {
      userId: user._id.toString(),
      userType: user.userType
    };

    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: '24h'
    });

   res.json({
  token,
  user: {
    id: user._id.toString(),
    username: user.username,
    userType: user.userType,

    company: company ? {
      id: company._id.toString(),
      name: company.name,
      email: company.email,
      status: company.status,
      createdAt: company.createdAt,
      approvedAt: company.approvedAt
    } : null,

    student: student ? {
      id: student._id.toString(),
      fullName: student.fullName,
      email: student.email,
      isDGShipping: student.isDGShipping,
      profileLink: student.profileLink,
      isHired: student.isHired,
      currentSubscriptionId: student.currentSubscriptionId,
      subscriptionTier: student.subscriptionTier,
      createdAt: student.createdAt
    } : null
  }
});

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.logout = async (req, res) => {
  res.json({
    success: true,
    message: 'Logged out successfully'
  });
};

exports.getMe = async (req, res) => {
  try {
   
    const { userId } = req.user;

    const user = await User.findById(userId);

    if (!user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    let company = null;
    let student = null;

    if (user.userType === 'company') {
      company = await Company.findOne({ userId: user._id });
    }

    if (user.userType === 'student') {
      student = await Student.findOne({ userId: user._id });
    }

    res.json({
     id: user._id.toString(),
     username: user.username,
     userType: user.userType,

     company: company ? {
        id: company._id.toString(),
         name: company.name,
         email: company.email,
         status: company.status,
         createdAt: company.createdAt,
         approvedAt: company.approvedAt
       } : null,

       student: student ? {
         id: student._id.toString(),
         fullName: student.fullName,
         email: student.email,
         isDGShipping: student.isDGShipping,
         profileLink: student.profileLink,
         isHired: student.isHired,
         currentSubscriptionId: student.currentSubscriptionId,
         subscriptionTier: student.subscriptionTier,
         createdAt: student.createdAt
  } : null
});

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Same messages as the up-front username and email checks in registerCompany.
const COMPANY_DUPLICATE_RESPONSES = {
  username: { error: 'Username already taken' },
  email: { error: 'Email already registered' }
};

// Removes the user created by a company registration whose company record could not be saved. A failed
// cleanup is logged (no personal data) and never hides the original error.
const rollbackCompanyRegistration = async (userId) => {
  try {
    await User.deleteOne({ _id: userId });
  } catch (cleanupError) {
    console.error(JSON.stringify({
      event: 'registration_cleanup_failed',
      type: 'company',
      model: 'User',
      id: String(userId),
      error: describeRegistrationError(cleanupError)
    }));
  }
};

exports.registerCompany = async (req, res) => {
  try {
    const parsed = companyRegisterSchema.parse(req.body);

    const { companyName, username, email, password } = parsed;

    const existingUser = await User.findOne({ username });
    if (existingUser) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    // Check email uniqueness across all user types
    const emailTaken = await isEmailTaken(email);
    if (emailTaken) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    // Two separate writes with no transaction. A duplicate that slipped past the checks above (two
    // submissions racing) is answered with the same 409 messages as the checks. If the company record
    // cannot be saved, the user created a moment earlier is removed again, so the username is not left
    // taken by an account that can never log in or be approved (R1).
    let user;

    try {
      user = await User.create({
        username,
        passwordHash,
        userType: 'company'
      });
    } catch (userError) {
      const duplicateField = duplicateFieldFromError(userError);

      if (duplicateField && COMPANY_DUPLICATE_RESPONSES[duplicateField]) {
        return res.status(409).json(COMPANY_DUPLICATE_RESPONSES[duplicateField]);
      }

      throw userError;
    }

    let company;

    try {
      company = await Company.create({
        userId: user._id,
        name: companyName,
        email,
        status: 'pending'
      });
    } catch (companyError) {
      await rollbackCompanyRegistration(user._id);

      const duplicateField = duplicateFieldFromError(companyError);

      if (duplicateField && COMPANY_DUPLICATE_RESPONSES[duplicateField]) {
        return res.status(409).json(COMPANY_DUPLICATE_RESPONSES[duplicateField]);
      }

      throw companyError;
    }

    res.status(201).json({
      success: true,
      message:
        'Registration submitted for approval. You will be able to login once an administrator approves your account.'
    });

    if (company.status === 'pending') {
      notificationService
        .notifyAdminsNewCompanyPending({ companyId: company._id, companyName: company.name })
        .catch((error) => {
          console.error('Admin notification error (new company pending):', error);
        });
    }

  } catch (error) {
  if (error.name === 'ZodError') {
    return res.status(400).json({
      error: error.issues?.[0]?.message || 'Invalid input'
    });
  }

  // Name, code and field names only (see describeRegistrationError): the full error object can carry the
  // submitted email or username (validation and duplicate-key errors embed them), so it is never logged.
  console.error(JSON.stringify({
    event: 'registration_failed',
    type: 'company',
    error: describeRegistrationError(error)
  }));

  return res.status(500).json({
    error: 'Registration failed. Please try again.'
  });
}

};


// ---------------------------------------------------------------------------------------
// Student registration consistency (G1 / AC-1.3).
//
// Registration is three sequential writes (User, Student, free ActiveSubscription) plus a final
// Student update, without a transaction. Consistency therefore rests on:
//   1. Up-front checks that name the duplicate field (409).
//   2. The unique database indexes, which stay the real guard against concurrent duplicates.
//   3. Compensating cleanup: every record this attempt created is removed if a later step fails.
// Cleanup cannot recover a crash of the process between a write and its cleanup (known limit).
// ---------------------------------------------------------------------------------------

const STUDENT_DUPLICATE_RESPONSES = {
  username: { error: 'Username already taken', field: 'username' },
  email: { error: 'Email already registered', field: 'email' },
  studentId: { error: 'Student ID already registered', field: 'studentId' }
};

const findStudentRegistrationDuplicate = async ({ username, email, studentId }) => {
  if (await User.exists({ username })) {
    return 'username';
  }

  // Email uniqueness across all user types (student, company, admin).
  if (await isEmailTaken(email)) {
    return 'email';
  }

  if (await Student.exists({ studentId })) {
    return 'studentId';
  }

  return null;
};

// Maps a MongoDB duplicate-key error (E11000) to the user-facing field, or null when the
// duplicate is on something a user cannot fix.
const duplicateFieldFromError = (error) => {
  if (!error || error.code !== 11000) {
    return null;
  }

  const keys = Object.keys(error.keyPattern || {});

  return ['username', 'studentId', 'email'].find((field) => keys.includes(field)) || null;
};

// Log-safe description of an error. E11000 and validation messages embed the submitted values
// (email, username), so those messages are never logged.
const describeRegistrationError = (error) => {
  const summary = {
    name: error && error.name,
    code: error && error.code
  };

  if (error && error.keyPattern) {
    summary.keys = Object.keys(error.keyPattern);
  }

  if (error && error.name === 'ValidationError') {
    summary.paths = Object.keys(error.errors || {});
  } else if (error && error.code !== 11000) {
    summary.message = String(error.message).slice(0, 200);
  }

  return summary;
};

const rollbackStudentRegistration = async (created) => {
  // Reverse order of creation. A failed step is logged and the remaining steps still run.
  const steps = [
    { model: 'ActiveSubscription', Model: ActiveSubscription, id: created.subscriptionId },
    { model: 'Student', Model: Student, id: created.studentId },
    { model: 'User', Model: User, id: created.userId }
  ];

  for (const step of steps) {
    if (!step.id) {
      continue;
    }

    try {
      await step.Model.deleteOne({ _id: step.id });
    } catch (cleanupError) {
      console.error(JSON.stringify({
        event: 'registration_cleanup_failed',
        type: 'student',
        model: step.model,
        id: String(step.id),
        error: describeRegistrationError(cleanupError)
      }));
    }
  }
};

exports.registerStudent = async (req, res) => {
  const created = { userId: null, studentId: null, subscriptionId: null };

  try {
    const parsed = studentRegistrationSchema.parse(req.body);

    const { fullName, username, email, password, profileLink, isDGShipping } = parsed;
    const studentId = parsed.studentId.trim();

    const duplicateField = await findStudentRegistrationDuplicate({ username, email, studentId });

    if (duplicateField) {
      return res.status(409).json(STUDENT_DUPLICATE_RESPONSES[duplicateField]);
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const user = await User.create({
      username,
      passwordHash,
      userType: 'student'
    });
    created.userId = user._id;

    // Get or create the free plan
    const freePlan = await AvailableService.getFreePlan();

    // Create student first (without subscription)
    const student = await Student.create({
      userId: user._id,
      studentId,
      fullName,
      email,
      isDGShipping: isDGShipping || 'no',
      profileLink: profileLink || null,
      isHired: false,
      subscriptionTier: 'free'
    });
    created.studentId = student._id;

    // Create free subscription with student ID
    const freeSubscription = await ActiveSubscription.create({
      studentId: student._id,
      serviceId: freePlan._id,
      startDate: new Date(),
      endDate: new Date('2099-12-31'),
      status: 'active',
      autoRenew: false,
      applicationsUsed: 0
    });
    created.subscriptionId = freeSubscription._id;

    // Update student with subscription ID
    await Student.findByIdAndUpdate(student._id, {
      currentSubscriptionId: freeSubscription._id
    });

    res.status(201).json({ success: true });

  } catch (error) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: error.issues?.[0]?.message || 'Invalid input' });
    }

    console.error(JSON.stringify({
      event: 'registration_failed',
      type: 'student',
      error: describeRegistrationError(error)
    }));

    await rollbackStudentRegistration(created);

    const duplicateField = duplicateFieldFromError(error);

    if (duplicateField) {
      return res.status(409).json(STUDENT_DUPLICATE_RESPONSES[duplicateField]);
    }

    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
};

exports.forgotPassword = async (req, res) => {
  try {
    // Validate input
    const parsed = forgotPasswordSchema.parse(req.body);
    const { email } = parsed;

    // Generic success response (prevents email enumeration)
    const genericResponse = {
      success: true,
      message: 'If an account exists with this email, you will receive a password reset link shortly.'
    };

    // Find user by email
    const userInfo = await findUserByEmail(email);

    // If no user found, return generic success (don't reveal email existence)
    if (!userInfo) {
      return res.json(genericResponse);
    }

    const { user, userType, profileRecord } = userInfo;

    // Generate secure token
    const token = crypto.randomBytes(32).toString('hex');

    // Calculate expiration (1 hour from now)
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    // Store token
    await PasswordResetToken.create({
      token,
      userId: user._id,
      userType,
      email: email.toLowerCase().trim(),
      expiresAt
    });

    // Build reset URL
    const frontendUrl = getFrontendBaseUrl();
    const resetUrl = `${frontendUrl}/reset-password?token=${token}`;

    // Get user's display name
    const recipientName = profileRecord?.fullName || profileRecord?.name || 'User';

    // Send email (don't await - fire and forget for faster response)
    sendPasswordResetEmail(email, { resetUrl, recipientName })
      .catch(err => console.error('Failed to send password reset email:', err));

    res.json(genericResponse);

  } catch (error) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: error.issues?.[0]?.message || 'Invalid email address' });
    }
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Helper to mask email for security (user@example.com -> u***@example.com)
const maskEmail = (email) => {
  if (!email || !email.includes('@')) return email;
  const [localPart, domain] = email.split('@');
  if (localPart.length <= 1) return `${localPart}***@${domain}`;
  return `${localPart[0]}***@${domain}`;
};

exports.verifyResetToken = async (req, res) => {
  try {
    // Validate input
    const parsed = verifyResetTokenSchema.parse(req.body);
    const { token } = parsed;

    // Find valid token (not used, not expired)
    const resetToken = await PasswordResetToken.findOne({
      token,
      usedAt: null,
      expiresAt: { $gt: new Date() }
    });

    if (!resetToken) {
      return res.status(400).json({
        valid: false,
        error: 'Invalid or expired token'
      });
    }

    res.json({
      valid: true,
      email: maskEmail(resetToken.email)
    });

  } catch (error) {
    if (error.name === 'ZodError') {
      return res.status(400).json({
        valid: false,
        error: error.issues?.[0]?.message || 'Invalid token format'
      });
    }
    console.error('Verify reset token error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.resetPassword = async (req, res) => {
  try {
    // Validate input
    const parsed = resetPasswordSchema.parse(req.body);
    const { token, password } = parsed;

    // Find valid token (not used, not expired)
    const resetToken = await PasswordResetToken.findOne({
      token,
      usedAt: null,
      expiresAt: { $gt: new Date() }
    });

    if (!resetToken) {
      return res.status(400).json({
        error: 'Invalid or expired token'
      });
    }

    // Hash new password
    const passwordHash = await bcrypt.hash(password, 10);

    // Update user's password
    await User.findByIdAndUpdate(resetToken.userId, {
      passwordHash
    });

    // Mark token as used
    resetToken.usedAt = new Date();
    await resetToken.save();

    res.json({
      success: true,
      message: 'Password has been reset successfully. You can now log in with your new password.'
    });

  } catch (error) {
    if (error.name === 'ZodError') {
      return res.status(400).json({
        error: error.issues?.[0]?.message || 'Invalid input'
      });
    }
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};