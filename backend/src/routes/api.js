import express from 'express';
import healthRoutes from './health.js';
import catalogRoutes from './catalog.js';
import cartRoutes from './cart.js';
import checkoutRoutes from './checkout.js';
import paymentsRoutes from './payments.js';
import authRoutes from './auth.js';
import accountRoutes from './account.js';
import inboxRoutes from './inbox.js';
import staffRoutes from './staff.js';
import demoControlRoutes from './demoControl.js';
import assistantRoutes from './assistant.js';
import chatRoutes from './chat.js';
import supportRoutes from './support.js';

const router = express.Router();

router.use('/health', healthRoutes);
router.use('/', catalogRoutes);
router.use('/cart', cartRoutes);
router.use('/', checkoutRoutes);
router.use('/payments', paymentsRoutes);
router.use('/auth', authRoutes);
router.use('/account', accountRoutes);
router.use('/inbox', inboxRoutes);
router.use('/staff', staffRoutes);
router.use('/demo-control', demoControlRoutes);
router.use('/assistant', assistantRoutes);
router.use('/chat', chatRoutes);
router.use('/support', supportRoutes);

router.get('/', (req, res) => {
  res.json({ message: 'WolfMart demo shop API', version: '0.2.0' });
});

export default router;
