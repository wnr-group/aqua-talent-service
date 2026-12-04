const mongoose = require('mongoose');

const Student = require('../models/Student');
const Application = require('../models/Application');
const AvailableService = require('../models/AvailableService');
const ActiveSubscription = require('../models/ActiveSubscription');
const PaymentRecord = require('../models/PaymentRecord');
const { checkSubscriptionStatus, getApplicationLimit } = require('../services/subscriptionService');
const { getSubscriptionUsage } = require('../services/applicationService');

const generateTransactionId = () => `txn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const DEFAULT_PRO_PLAN_NAME = process.env.PRO_PLAN_NAME?.trim() || 'Pro Plan';
const escapeRegex = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findDefaultProPlan = async (planKey = 'pro') => {
  const normalizedKey = String(planKey || '').trim().toLowerCase();

  if (normalizedKey && normalizedKey !== 'pro') {
    const directRegex = new RegExp(`^${escapeRegex(planKey)}$`, 'i');
    const directMatch = await AvailableService.findOne({
      isActive: true,
      name: { $regex: directRegex }
    }).sort({ createdAt: 1 });

    if (directMatch) {
      return directMatch;
    }
  }

  const strictRegex = new RegExp(`^${escapeRegex(DEFAULT_PRO_PLAN_NAME)}$`, 'i');

  const strictMatch = await AvailableService.findOne({
    isActive: true,
    name: { $regex: strictRegex }
  }).sort({ createdAt: 1 });

  if (strictMatch) {
    return strictMatch;
  }

  const fuzzyMatch = await AvailableService.findOne({
    isActive: true,
    name: { $regex: /pro/i }
  }).sort({ price: -1 });

  if (fuzzyMatch) {
    return fuzzyMatch;
  }

  return AvailableService.findOne({ isActive: true }).sort({ price: -1, createdAt: 1 });
};

exports.getAvailableServices = async (req, res) => {
  try {
    const services = await AvailableService.find({ isActive: true })
      .select('name tier description maxApplications price priceINR priceUSD currency billingCycle trialDays discount features badge displayOrder prioritySupport profileBoost applicationHighlight allZonesIncluded')
      .sort({ displayOrder: 1, price: 1 })
      .lean();

    // Fetch zones for each plan
    const PlanZone = require('../models/PlanZone');
    const Zone = require('../models/Zone');

    const serviceIds = services.map(s => s._id);
    const planZones = await PlanZone.find({ planId: { $in: serviceIds } })
      .populate('zoneId', 'name description')
      .lean();

    // Group zones by planId
    const zonesByPlan = {};
    for (const pz of planZones) {
      if (!pz.zoneId) continue;
      const planIdStr = pz.planId.toString();
      if (!zonesByPlan[planIdStr]) {
        zonesByPlan[planIdStr] = [];
      }
      zonesByPlan[planIdStr].push({
        id: pz.zoneId._id,
        name: pz.zoneId.name,
        description: pz.zoneId.description
      });
    }

    // For plans with allZonesIncluded, fetch all zones
    const allZones = await Zone.find().select('name description').lean();
    const allZonesFormatted = allZones.map(z => ({
      id: z._id,
      name: z.name,
      description: z.description
    }));

    // Attach zones to each service
    const servicesWithZones = services.map(service => {
      const serviceIdStr = service._id.toString();
      return {
        ...service,
        zones: service.allZonesIncluded
          ? allZonesFormatted
          : (zonesByPlan[serviceIdStr] || [])
      };
    });

    res.json({ services: servicesWithZones });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.getCurrentSubscription = async (req, res) => {
  try {
    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    // Get application limit and usage from subscription counter
    const applicationLimit = await getApplicationLimit(student._id);
    const { applicationsUsed } = await getSubscriptionUsage(student._id);

    const subscriptionState = await checkSubscriptionStatus(student._id);

    if (!subscriptionState.subscription) {
      return res.json({
        subscriptionTier: student.subscriptionTier || 'free',
        currentSubscription: null,
        status: 'free',
        isActive: true,
        inGracePeriod: false,
        applicationLimit: applicationLimit === Infinity ? null : applicationLimit,
        applicationsUsed,
        applicationsRemaining: applicationLimit === Infinity ? null : Math.max(0, applicationLimit - applicationsUsed)
      });
    }

    const subscription = subscriptionState.subscription;

    res.json({
      subscriptionTier: student.subscriptionTier,
      status: subscriptionState.status,
      isActive: subscriptionState.isActive,
      inGracePeriod: subscriptionState.inGracePeriod,
      currentSubscription: {
        id: subscription._id,
        service: subscription.serviceId,
        startDate: subscription.startDate,
        endDate: subscription.endDate,
        status: subscription.status,
        autoRenew: subscription.autoRenew
      },
      applicationLimit: applicationLimit === Infinity ? null : applicationLimit,
      applicationsUsed,
      applicationsRemaining: applicationLimit === Infinity ? null : Math.max(0, applicationLimit - applicationsUsed)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

const SAME_PLAN_ACTIVE_MESSAGE = 'You already have an active subscription to this plan with remaining applications. Please use your current quota or upgrade to a different plan.';

const createSamePlanError = () => {
  const error = new Error(SAME_PLAN_ACTIVE_MESSAGE);
  error.statusCode = 400;
  error.code = 'SAME_PLAN_ACTIVE';
  return error;
};

const createUpgradeInProgressError = () => {
  const error = new Error('Another subscription change for this account is still being completed. Please try again shortly.');
  error.statusCode = 409;
  error.code = 'UPGRADE_IN_PROGRESS';
  return error;
};

const loadCurrentSubscription = (student) => ActiveSubscription.findOne({
  _id: student.currentSubscriptionId,
  studentId: student._id,
  status: { $in: ['active', 'pending'] }
}).populate('serviceId', 'maxApplications');

// The same-plan rule: a student whose current subscription is this plan and who still has
// applications left (or is unlimited) cannot buy it again. This is the single place the
// rule lives; order creation and subscription creation both use it.
const isSamePlanBlocked = (currentSubscription, service) => {
  if (currentSubscription.serviceId._id.toString() !== service._id.toString()) {
    return false;
  }

  const currentMax = currentSubscription.serviceId.maxApplications;
  const used = currentSubscription.applicationsUsed || 0;
  const remaining = currentMax === null ? Infinity : currentMax - used;

  return remaining > 0 || currentMax === null;
};

// Returns the SAME_PLAN_ACTIVE error when buying this plan is not allowed right now, else
// null. Payment order creation uses it to reject the purchase before the student pays.
const getSamePlanConflict = async (student, service) => {
  if (!student?.currentSubscriptionId) {
    return null;
  }

  const currentSubscription = await loadCurrentSubscription(student);

  return currentSubscription && isSamePlanBlocked(currentSubscription, service)
    ? createSamePlanError()
    : null;
};

exports.getSamePlanConflict = getSamePlanConflict;

// Resuming an interrupted upgrade: only point the student at this subscription if they have
// not already moved on to a newer one in the meantime.
const resumeStudentPointer = async (student, subscription, tier) => {
  const fresh = await Student.findById(student._id).select('currentSubscriptionId');
  const pointerId = fresh && fresh.currentSubscriptionId;

  if (pointerId && String(pointerId) !== String(subscription._id)) {
    const pointed = await ActiveSubscription.findById(pointerId).select('createdAt');

    if (pointed && pointed.createdAt > subscription.createdAt) {
      return;
    }
  }

  await Student.updateOne(
    { _id: student._id },
    { $set: { currentSubscriptionId: subscription._id, subscriptionTier: tier } }
  );
};

const createOrUpgradeSubscriptionForStudent = async ({
  student,
  service,
  paymentMethod = 'manual',
  currency = 'USD',
  gatewayResponse = null,
  createPaymentRecord = true,
  paymentAmount = null,
  // Set by payment fulfilment. Makes this function safe to retry for the same payment:
  // one payment creates at most one subscription, and an interrupted attempt is resumed.
  paymentRecordId = null
}) => {
  if (!student) {
    const error = new Error('Student not found');
    error.statusCode = 404;
    throw error;
  }

  if (!service) {
    const error = new Error('Subscription service not found. Please configure the Pro plan or provide a valid serviceId.');
    error.statusCode = 404;
    throw error;
  }

  if (service.tier === 'free') {
    const error = new Error('Cannot subscribe to free tier through this endpoint');
    error.statusCode = 400;
    throw error;
  }

  const now = new Date();
  const tier = service.tier === 'free' ? 'free' : 'paid';
  let remainingApplications = 0;
  let currentSubscription = null;
  let subscription = null;
  let created = false;

  // An earlier attempt for this payment may already have created the subscription (for
  // example the process stopped before the remaining steps finished).
  if (paymentRecordId) {
    subscription = await ActiveSubscription.findOne({ paymentRecordId });
  }

  if (!subscription) {
    // Check current subscription if exists
    if (student.currentSubscriptionId) {
      currentSubscription = await loadCurrentSubscription(student);

      if (currentSubscription) {
        // Do not upgrade from a subscription whose own payment is still being fulfilled: it
        // may not have received its zones and add-ons yet, so they would be lost on carry-over.
        // The retry runs once that fulfilment has completed.
        if (currentSubscription.paymentRecordId) {
          const currentPayment = await PaymentRecord.findById(currentSubscription.paymentRecordId).select('status');

          if (currentPayment && currentPayment.status !== 'completed') {
            throw createUpgradeInProgressError();
          }
        }

        // Block same plan purchase
        if (isSamePlanBlocked(currentSubscription, service)) {
          throw createSamePlanError();
        }

        // Calculate remaining applications to stack
        const currentMax = currentSubscription.serviceId.maxApplications;
        const used = currentSubscription.applicationsUsed || 0;

        if (currentMax !== null) {
          // Include unused addon credits in the carry-over so they are not lost on upgrade.
          // Previously this used only currentMax (base limit), causing addon credits to be
          // silently discarded when the student upgraded or renewed their plan.
          const { getAdditionalJobCredits } = require('../services/zonePricingService');
          const addonCredits = await getAdditionalJobCredits(currentSubscription._id);
          const oldStackedApps = currentSubscription.stackedApplications || 0;
          const effectiveMax = currentMax + oldStackedApps + addonCredits;
          remainingApplications = Math.max(0, effectiveMax - used);
        }
        // If currentMax is null (unlimited), we don't carry over anything special
      }
    }

    // Create the new subscription FIRST, with the stacked quota, the payment it belongs to
    // and the subscription it replaces. Everything after this is idempotent and is resumed
    // from these fields if the process stops part-way, so a student is never left with
    // neither the old nor the new subscription.
    try {
      subscription = await ActiveSubscription.create({
        studentId: student._id,
        serviceId: service._id,
        startDate: now,
        endDate: null, // Quota-based, not time-based
        status: 'active',
        autoRenew: false,
        applicationsUsed: 0,
        stackedApplications: remainingApplications,
        paymentRecordId,
        previousSubscriptionId: currentSubscription ? currentSubscription._id : null
      });
      created = true;
    } catch (error) {
      if (error.code !== 11000) {
        throw error;
      }

      // A duplicate key means one of two things. Either another attempt for the SAME payment
      // created the subscription first (resume it), or a DIFFERENT payment is already
      // replacing the same previous subscription (unique previousSubscriptionId). In that
      // case nothing was written here: report a retryable conflict and the retry upgrades
      // from the subscription the other payment created.
      subscription = paymentRecordId ? await ActiveSubscription.findOne({ paymentRecordId }) : null;

      if (!subscription) {
        throw createUpgradeInProgressError();
      }
    }
  }

  if (!created) {
    remainingApplications = subscription.stackedApplications || 0;
    currentSubscription = subscription.previousSubscriptionId
      ? await ActiveSubscription.findById(subscription.previousSubscriptionId)
      : null;
  }

  let paymentRecord = null;

  if (created && createPaymentRecord) {
    paymentRecord = await PaymentRecord.create({
      studentId: student._id,
      serviceId: service._id,
      subscriptionId: subscription._id,
      amount: paymentAmount ?? service.price,
      currency: String(currency || 'USD').toUpperCase(),
      paymentDate: now,
      status: 'completed',
      transactionId: generateTransactionId(),
      paymentMethod,
      gatewayResponse: {
        ...gatewayResponse,
        stackedApplications: remainingApplications,
        previousSubscriptionId: currentSubscription?._id?.toString() || null
      }
    });
  }

  if (created) {
    await Student.updateOne(
      { _id: student._id },
      {
        $set: {
          currentSubscriptionId: subscription._id,
          subscriptionTier: tier
        }
      }
    );
  } else {
    await resumeStudentPointer(student, subscription, tier);
  }

  // Mark previous subscription as exhausted
  if (currentSubscription) {
    await ActiveSubscription.updateOne(
      { _id: currentSubscription._id, status: { $in: ['active', 'pending'] } },
      { $set: { status: 'exhausted', autoRenew: false } }
    );
  }

  // Populate subscription zones from plan configuration
  const { ensureSubscriptionZonesForPlan } = require('../services/zonePricingService');
  await ensureSubscriptionZonesForPlan({
    subscriptionId: subscription._id,
    serviceId: service._id
  });

  // Preserve addon-purchased zones from previous subscription
  if (currentSubscription) {
    const SubscriptionZone = require('../models/SubscriptionZone');
    const addonZones = await SubscriptionZone.find({
      subscriptionId: currentSubscription._id,
      source: 'addon'
    }).lean();

    if (addonZones.length > 0) {
      const zoneOperations = addonZones.map(({ zoneId }) => ({
        updateOne: {
          filter: {
            subscriptionId: subscription._id,
            zoneId
          },
          update: {
            $setOnInsert: {
              subscriptionId: subscription._id,
              zoneId,
              source: 'addon',
              createdAt: now
            }
          },
          upsert: true
        }
      }));

      await SubscriptionZone.bulkWrite(zoneOperations, { ordered: false });
    }
  }

  // Also preserve addon records from previous subscription
  if (currentSubscription) {
    const SubscriptionAddon = require('../models/SubscriptionAddon');
    const previousAddons = await SubscriptionAddon.find({
      subscriptionId: currentSubscription._id
    }).lean();

    if (previousAddons.length > 0) {
      const Addon = require('../models/Addon');
      // Preserve zone addons. Job addon credits are already rolled up into
      // remainingApplications (and therefore stackedApplications) in the calculation above,
      // so job addon records do not need to be migrated to the new subscription.
      const zoneAddonIds = await Addon.find({ type: 'zone' }).distinct('_id');
      const zoneAddonIdStrings = zoneAddonIds.map(id => id.toString());

      const zoneAddonsToPreserve = previousAddons.filter(
        addon => zoneAddonIdStrings.includes(addon.addonId.toString())
      );

      if (zoneAddonsToPreserve.length > 0) {
        const addonOperations = zoneAddonsToPreserve.map(addon => ({
          updateOne: {
            filter: {
              subscriptionId: subscription._id,
              addonId: addon.addonId
            },
            update: {
              $setOnInsert: {
                subscriptionId: subscription._id,
                addonId: addon.addonId,
                paymentRecordId: addon.paymentRecordId,
                paymentRecordIds: addon.paymentRecordIds || [],
                quantity: addon.quantity,
                createdAt: now
              }
            },
            upsert: true
          }
        }));

        await SubscriptionAddon.bulkWrite(addonOperations, { ordered: false });
      }
    }
  }

  const populatedSubscription = await ActiveSubscription.findById(subscription._id)
    .populate('serviceId', 'name description maxApplications price features');

  return {
    subscription: populatedSubscription,
    payment: paymentRecord,
    stackedApplications: remainingApplications
  };
};

exports.createOrUpgradeSubscriptionForStudent = createOrUpgradeSubscriptionForStudent;

exports.createOrUpgradeSubscription = async (req, res) => {
  try {
    const {
      serviceId,
      planKey = 'pro',
      autoRenew = false,
      paymentMethod = 'manual',
      currency = 'USD',
      gatewayResponse = null
    } = req.body;

    if (serviceId && !mongoose.Types.ObjectId.isValid(serviceId)) {
      return res.status(400).json({ error: 'Invalid service ID format' });
    }

    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    let service = null;

    if (serviceId) {
      service = await AvailableService.findOne({ _id: serviceId, isActive: true });
    } else {
      service = await findDefaultProPlan(planKey);
    }

    if (!service) {
      return res.status(404).json({ error: 'Subscription service not found. Please configure the Pro plan or provide a valid serviceId.' });
    }

    const result = await createOrUpgradeSubscriptionForStudent({
      student,
      service,
      autoRenew,
      paymentMethod,
      currency,
      gatewayResponse,
      createPaymentRecord: true,
      paymentAmount: service.price
    });

    res.status(201).json({
      subscription: result.subscription,
      payment: result.payment
    });
  } catch (error) {
    console.error(error);

    if (error.statusCode) {
      return res.status(error.statusCode).json({ error: error.message });
    }

    res.status(500).json({ error: 'Server error' });
  }
};

exports.getPaymentHistory = async (req, res) => {
  try {
    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const payments = await PaymentRecord.find({ studentId: student._id })
      .populate({
        path: 'subscriptionId',
        populate: {
          path: 'serviceId',
          select: 'name price maxApplications'
        }
      })
      .sort({ paymentDate: -1 });

    res.json({ payments });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.updateSubscription = async (req, res) => {
  try {
    const { autoRenew, extendByDays, status } = req.body;

    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    if (!student.currentSubscriptionId) {
      return res.status(404).json({ error: 'No active subscription found for student' });
    }

    const subscription = await ActiveSubscription.findOne({
      _id: student.currentSubscriptionId,
      studentId: student._id
    }).populate('serviceId', 'name description maxApplications price features');

    if (!subscription) {
      await Student.updateOne(
        { _id: student._id },
        { $set: { currentSubscriptionId: null, subscriptionTier: 'free' } }
      );

      return res.status(404).json({ error: 'Subscription not found' });
    }

    const updateFields = {};

    if (typeof autoRenew !== 'undefined') {
      updateFields.autoRenew = Boolean(autoRenew);
    }

    if (typeof status !== 'undefined') {
      const normalizedStatus = String(status).toLowerCase();

      if (!['active', 'cancelled', 'pending'].includes(normalizedStatus)) {
        return res.status(400).json({ error: 'status must be active, pending, or cancelled' });
      }

      updateFields.status = normalizedStatus;
    }

    let createdPayment = null;

    if (typeof extendByDays !== 'undefined') {
      const extensionDays = parseInt(extendByDays, 10);

      if (Number.isNaN(extensionDays) || extensionDays < 1 || extensionDays > 365) {
        return res.status(400).json({ error: 'extendByDays must be between 1 and 365' });
      }

      const now = new Date();
      const baseline = subscription.endDate > now ? new Date(subscription.endDate) : now;
      baseline.setDate(baseline.getDate() + extensionDays);

      updateFields.endDate = baseline;
      updateFields.status = 'active';

      createdPayment = await PaymentRecord.create({
        studentId: student._id,
        subscriptionId: subscription._id,
        amount: subscription.serviceId?.price || 0,
        currency: 'USD',
        paymentDate: now,
        status: 'completed',
        transactionId: generateTransactionId(),
        paymentMethod: 'renewal',
        gatewayResponse: {
          type: 'renewal',
          extendByDays: extensionDays
        }
      });
    }

    if (Object.keys(updateFields).length === 0) {
      return res.status(400).json({ error: 'No valid fields provided for update' });
    }

    const updatedSubscription = await ActiveSubscription.findByIdAndUpdate(
      subscription._id,
      { $set: updateFields },
      { returnDocument: 'after' }
    ).populate('serviceId', 'name description maxApplications price features');

    if (updatedSubscription.status === 'cancelled') {
      await Student.updateOne(
        { _id: student._id },
        {
          $set: {
            currentSubscriptionId: null,
            subscriptionTier: 'free'
          }
        }
      );
    }

    res.json({
      subscription: updatedSubscription,
      payment: createdPayment
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};

exports.cancelSubscription = async (req, res) => {
  try {
    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    if (!student.currentSubscriptionId) {
      return res.status(404).json({ error: 'No active subscription found for student' });
    }

    const subscription = await ActiveSubscription.findOneAndUpdate(
      {
        _id: student.currentSubscriptionId,
        studentId: student._id,
        status: { $in: ['active', 'pending'] }
      },
      {
        $set: {
          status: 'cancelled',
          autoRenew: false
        }
      },
      { returnDocument: 'after' }
    ).populate('serviceId', 'name description maxApplications price features');

    if (!subscription) {
      await Student.updateOne(
        { _id: student._id },
        { $set: { currentSubscriptionId: null, subscriptionTier: 'free' } }
      );

      return res.status(404).json({ error: 'Subscription not found or already inactive' });
    }

    await Student.updateOne(
      { _id: student._id },
      {
        $set: {
          currentSubscriptionId: null,
          subscriptionTier: 'free'
        }
      }
    );

    res.json({
      message: 'Subscription cancelled successfully',
      subscription
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Server error' });
  }
};
