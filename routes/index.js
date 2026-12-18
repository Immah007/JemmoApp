const express = require('express');
const router = express.Router();


/*/ Import all route files
const authRoutes = require('./auth.routes');
const menuRoutes = require('./menu.routes');
const ordersRoutes = require('./orders.routes');
const adminRoutes = require('./admin.routes');*/

//Auth Routes
const { authenticate, authenticateAdmin, authenticateDelivery, authenticateForLogin } = require('../middleware/auth');

const { 
  login, 
  logout, 
  signup,
  emailConfirm,
  forgotPassword,
  passwordResetOTP,
  passwordReset,
  authStatus, 
  adminLogin, 
  deliveryLogin,
  validatePromoCode } = require('../controllers/auth_controller');

const{ directCheckout, paymentStatus } = require('../controllers/payments_controller');

const { 
  getCustomers, 
  getProducts, 
  getAdmins,
  addProduct, 
  updateProduct, 
  getStats, 
  toggleAvailability
} = require('../controllers/admin_controller');

const { createOrder, handleIPNCallback, updateOrderStatus, getCustomerOrders, getCustomerDetails, getAdminOrders } = require('../controllers/orders_controller');

const { getMenu } = require('../controllers/menu_controller');

router.post('/login', login);
router.post('/signup', signup);
router.post('/forgot-password', forgotPassword);
router.post('user-otp', passwordResetOTP);
router.post('/reset-password', passwordReset);
router.post('/email-confirm', emailConfirm);
router.post('/admin-login', adminLogin);
router.post('/delivery-login', deliveryLogin);
router.post('/logout', logout);
router.get('/auth/status', authenticate(), authStatus);
router.post('/validate-promo-code', validatePromoCode);

//Admin Routes

router.get('/admin/customers', getCustomers);
router.get('/admin/products', getProducts);
router.get('/admin/admins', getAdmins);
router.post('/admin/products', addProduct);
router.put('/admin/products/:id', updateProduct);
router.get('/admin/stats', getStats);
router.post('/toggle-product-availability/:ProductId', toggleAvailability);

//Order routes
//const { authenticate } = require('../middleware/auth');

router.post('/orders', authenticateForLogin(), createOrder);
router.get('/handle-ipn-callback', handleIPNCallback)
router.get('/customer/orders', authenticate(),  getCustomerOrders)
router.get('/customer/details', authenticate(),  getCustomerDetails)
router.put('/orders-update/:id/status', updateOrderStatus);
router.get('/admin/orders', getAdminOrders);

router.post('/orders/direct-checkout', authenticate(), directCheckout);
router.get('/payments/status', paymentStatus);
//Menu routes

router.get('/menu', getMenu);

/*/ Use routes with appropriate prefixes
router.use('/auth', authRoutes);
router.use('/menu', menuRoutes);
router.use('/orders', ordersRoutes);
router.use('/admin', adminRoutes);*/

module.exports = router;
