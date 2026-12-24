const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const app = require('./app');
const connectDB = require('./db');
const { verifyIndexesOrExit } = require('./services/orderLockService');

const PORT = process.env.PORT || 3001;

connectDB()
  // Refuse to serve if the order lock's unique index is not in place (see orderLockService).
  .then(() => verifyIndexesOrExit())
  .then((safeToServe) => {
    if (!safeToServe) {
      return;
    }

    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  });
