const express = require('express');
const { getPresignedUrl } = require('../services/mediaService');
const { optionalAuth } = require('../middleware/auth');
const Student = require('../models/Student');
const Company = require('../models/Company');
const JobPosting = require('../models/JobPosting');
const Application = require('../models/Application');

const router = express.Router();

// Student-owned files need authorization. Everything else (e.g. company-logos/) stays
// publicly readable because public pages render company logos.
const PROTECTED_STUDENT_MEDIA_PREFIXES = ['student-resumes/', 'student-videos/'];

// Same rule as companyController.getStudentProfile: a company may see a student's
// media only for students whose application to one of its jobs is reviewed or hired.
const COMPANY_VISIBLE_APPLICATION_STATUSES = ['reviewed', 'hired'];

const isProtectedStudentMedia = (key) => {
  const normalizedKey = key.toLowerCase();
  return PROTECTED_STUDENT_MEDIA_PREFIXES.some((prefix) => normalizedKey.includes(prefix));
};

const canAccessStudentMedia = async (user, key) => {
  if (user.userType === 'admin') {
    return true;
  }

  const owner = await Student.findOne({
    $or: [{ resumeUrl: key }, { introVideoUrl: key }]
  }).select('_id userId');

  if (!owner) {
    return false;
  }

  if (user.userType === 'student') {
    return String(owner.userId) === String(user.userId);
  }

  if (user.userType === 'company') {
    const company = await Company.findOne({ userId: user.userId }).select('_id');

    if (!company) {
      return false;
    }

    const companyJobIds = await JobPosting.find({ companyId: company._id }).distinct('_id');

    const hasVisibleApplication = await Application.exists({
      studentId: owner._id,
      jobPostingId: { $in: companyJobIds },
      status: { $in: COMPANY_VISIBLE_APPLICATION_STATUSES }
    });

    return Boolean(hasVisibleApplication);
  }

  return false;
};

router.get('/url', optionalAuth, async (req, res) => {
  try {
    const { key } = req.query;

    // A repeated ?key=a&key=b arrives as an array; reject it so the prefix check
    // below can never be bypassed with a non-string value.
    if (typeof key !== 'string' || !key) {
      return res.status(400).json({ error: 'Key is required' });
    }

    if (isProtectedStudentMedia(key)) {
      if (!req.user) {
        return res.status(401).json({ error: 'Not authenticated' });
      }

      if (!(await canAccessStudentMedia(req.user, key))) {
        return res.status(403).json({ error: 'Forbidden' });
      }
    }

    const url = await getPresignedUrl(key);
    res.json({ url });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to generate URL' });
  }
});

module.exports = router;
