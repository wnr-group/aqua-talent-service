const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

const app = express();
const authRoutes = require('./routes/authRoutes');
const companyRoutes = require('./routes/companyRoutes');
const studentRoutes = require('./routes/studentRoutes');
const adminRoutes = require('./routes/adminRoutes');
const serviceRoutes = require('./routes/serviceRoutes');
const publicCompanyRoutes = require('./routes/publicCompanyRoutes');
const unsubscribeRoutes = require('./routes/unsubscribeRoutes');
const mediaRoutes = require('./routes/mediaRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const paymentController = require('./controllers/paymentController');

// Password reset environment warnings
if (!process.env.ADMIN_EMAIL) {
  console.warn('[WARNING] ADMIN_EMAIL environment variable is not set. Admin password reset will not work.');
}
if (!process.env.FRONTEND_URL && !process.env.FRONTEND_BASE_URL && !process.env.APP_BASE_URL) {
  console.warn('[WARNING] FRONTEND_URL/FRONTEND_BASE_URL/APP_BASE_URL environment variables are not set. Password reset links will use default localhost URL.');
}

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim())
  : [];

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({
  verify: (req, res, buffer) => {
    if (!buffer?.length) {
      return;
    }

    if (
      req.originalUrl === '/api/webhooks/razorpay'
      || req.originalUrl === '/api/payments/webhooks/razorpay'
    ) {
      req.rawBody = buffer.toString('utf8');
    }
  }
}));


app.use('/api/auth', authRoutes);
app.use('/api/company', companyRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/services', serviceRoutes);
app.use('/api/companies', publicCompanyRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/payments', paymentRoutes);
app.post('/api/webhooks/razorpay', paymentController.handleWebhook);
app.get('/api/geo-location', paymentController.getGeoLocation);
app.use('/', unsubscribeRoutes);

// GET /api/test-mail is an unauthenticated diagnostic that sends mail to a fixed address (R11). It is OFF
// everywhere unless ENABLE_TEST_MAIL=true is set explicitly, so a deployment that forgets about it is safe.
if ((process.env.ENABLE_TEST_MAIL || '').toLowerCase() === 'true') {
  console.warn('[test-mail] ENABLE_TEST_MAIL=true: the unauthenticated /api/test-mail route is registered');

  import('./routes/testMailRoutes.mjs')
    .then(({ default: testMailRouter }) => {
      app.use('/api', testMailRouter);
    })
    .catch((error) => {
      console.error('[test-mail] Failed to register test mail route', error);
    });
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    database:
      mongoose.connection.readyState === 1
        ? 'connected'
        : 'disconnected',
    databaseName: mongoose.connection.name,   
    databaseHost: mongoose.connection.host  
  });
});

module.exports = app;
