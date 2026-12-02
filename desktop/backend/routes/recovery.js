const router = require('express').Router();
const recovery = require('../services/recoveryService');
router.use((req, res, next) => {
  if (req.auth?.deviceId && require('../middleware/deviceScope').normalizeScope(req.auth.scope) !== 'full') return res.status(403).json({ error: 'Recovery needs full device access or the master token.' });
  res.set('Cache-Control', 'no-store'); next();
});
router.get('/snapshot', (req, res) => { try { res.json(recovery.snapshot()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/preview', async (req, res) => { try { res.json(await recovery.validate(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/restore', async (req, res) => { try { res.json(await recovery.restore(req.body.data, req.body.confirmation)); } catch (e) { res.status(400).json({ error: e.message }); } });
module.exports = router;
