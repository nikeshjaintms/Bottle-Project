const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth.middleware');
const { getFinancialYearsForModule } = require('../utils/financialYear');

router.get('/:module', auth, async (req, res) => {
  try {
    const data = await getFinancialYearsForModule(req.params.module);
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
