
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { pool, master } = require('../services/db');
const { COOKIE_NAME, ADMIN_AUTH, DELIVERY_AUTH, JWT_SECRET } = require('../middleware/auth');
const nodemailer = require('nodemailer');

// POST /api/orders/direct-checkout
const directCheckout = async (req, res) => {

  // 1. Customer identification
  let userId = req.user?.id;

  if (!userId) {
    userId = 'Guest';
  }

  const io = req.app.get('io');

  // 2. Validate request
  const {
    customerName, email, phone,
    deliveryType, deliveryAddress, deliveryInstructions,
    paymentMethod, mpesaNumber,
    cart, total, isBirthday
  } = req.body || {};

  if (!Array.isArray(cart) || cart.length === 0) {
    return res.status(400).json({ error: 'Cart is empty' });
  }

  if (!['pickup', 'doorstep'].includes(deliveryType)) {
    return res.status(400).json({ error: 'Invalid delivery type' });
  }

  if (deliveryType === 'doorstep' && !deliveryAddress) {
    return res.status(400).json({
      error: 'Delivery address is required for doorstep delivery'
    });
  }

  if (!['mpesa', 'cash', 'pay_on_delivery'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'Invalid payment method' });
  }

  if (paymentMethod === 'mpesa' && !mpesaNumber) {
    return res.status(400).json({ error: 'M-Pesa number is required' });
  }

  // 3. Check Pay on Delivery eligibility only when selected
  if (['cash', 'pay_on_delivery'].includes(paymentMethod)) {

    if (!req.user?.id) {
      return res.status(403).json({
        error: 'Pay on Delivery is only available to logged-in customers.'
      });
    }

    try {
      const eligibility = await pool.query(
        'SELECT pay_on_delivery FROM users WHERE id = $1',
        [userId]
      );

      if (
        !eligibility.rows.length ||
        eligibility.rows[0].pay_on_delivery !== true
      ) {
        return res.status(403).json({
          error: 'Pay on Delivery is not available for your account.'
        });
      }

    } catch (error) {
      console.error('[directCheckout] POD eligibility error:', error);

      return res.status(500).json({
        error: 'Unable to verify Pay on Delivery eligibility.'
      });
    }
  }

  // 4. Process cart and calculate totals
  const cartItems = cart.map(cartItem => {
    if (Array.isArray(cartItem.selection)) {
      return {
        selection: cartItem.selection.map(item => ({
          id: item.id,
          name: item.name,
          category: item.category,
          price: Number(item.price),
          discount: Number(item.discount || 0),
          quantity: Number(item.quantity)
        })),
        quantity: Number(cartItem.quantity || 1)
      };
    }

    return {
      selection: [{
        id: cartItem.id,
        name: cartItem.name,
        category: cartItem.category || 'main',
        price: Number(cartItem.price),
        discount: Number(cartItem.discount || 0),
        quantity: Number(cartItem.quantity || 1)
      }],
      quantity: 1
    };
  });

  const subtotal = cartItems.reduce((sum, cartItem) => {
    return sum + cartItem.selection.reduce((itemSum, item) => {
      return itemSum +
        ((item.price - item.discount) * item.quantity * cartItem.quantity);
    }, 0);
  }, 0);

  const deliveryFee = 0;
  const calculatedTotal = subtotal > 0 ? subtotal : Number(total);

  if (!Number.isFinite(calculatedTotal) || calculatedTotal <= 0) {
    return res.status(400).json({
      error: 'Invalid order total.'
    });
  }

  // 5. Customer information
  const nameParts = (customerName || '').trim().split(/\s+/);

  const firstname = nameParts[0] || req.user?.firstname || 'Customer';
  const lastname = nameParts.slice(1).join(' ') || req.user?.lastname || '-';

  const now = new Date();
  const orderId = `JKN-${Date.now().toString()}`;

  // 6. Complete order object
  // All order and payment fields are initialized here.

  const order = {
    id: orderId,
    user_id: userId,

    firstname,
    lastname,

    phone: phone || mpesaNumber || req.user?.phone || '-',
    email: email || req.user?.email || 'not found',

    total: calculatedTotal,
    total_paid: 0,

    payment_method: paymentMethod,
    payment_completed: false,
    transaction_code: null,

    is_birthday: Boolean(isBirthday),

    items: cartItems,

    address: deliveryType === 'doorstep'
      ? deliveryAddress
      : 'In-store pickup',

    instructions: deliveryInstructions || '',
    delivery_fee: deliveryFee,

    status: 'pending',
    order_tracking_id: null,

    time: now.toTimeString().split(' ')[0],
    date: now.getDate(),
    month: now.getMonth() + 1,
    year: now.getFullYear()
  };

  // 7. Save complete order to PostgreSQL
  const saveOrderToDb = async () => {
    await pool.query(
      `INSERT INTO orders (
        id, user_id, firstname, lastname, phone, email, total,
        payment_completed, is_birthday, items, address, instructions,
        status, delivery_fee, time, date, month, year,
        order_tracking_id, payment_method, transaction_code, total_paid
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22
      )`,
      [
        order.id,
        order.user_id,
        order.firstname,
        order.lastname,
        order.phone,
        order.email,
        order.total,
        order.payment_completed,
        order.is_birthday,
        JSON.stringify(order.items),
        order.address,
        order.instructions,
        order.status,
        order.delivery_fee,
        order.time,
        order.date,
        order.month,
        order.year,
        order.order_tracking_id,
        order.payment_method,
        order.transaction_code,
        order.total_paid
      ]
    );

    // Notify logged-in customers only
    if (io && order.user_id !== 'Guest') {
      io.to(`user-${order.user_id}`).emit('order-confirmation', {
        orderId: order.id,
        status: order.status,
        total: order.total
      });
    }
  };

  // 8. Pay on Delivery / Cash
  if (['cash', 'pay_on_delivery'].includes(paymentMethod)) {
    try {
      await saveOrderToDb();

      return res.json({
        success: true,
        orderId: order.id,
        status: order.status,
        message: 'Order placed. Pay on delivery.'
      });

    } catch (error) {
      console.error('[directCheckout] POD order save failed:', {
        orderId: order.id,
        message: error.message,
        code: error.code
      });

      return res.status(500).json({
        success: false,
        error: 'Failed to save your order. Please try again.'
      });
    }
  }

  // 9. M-Pesa configuration
  const THIRD_PARTY_URL =
    'https://stk-zero-live.vercel.app/third-party-checkout';

  const THIRD_PARTY_SECURITY_TOKEN = 'SecurityToken001#2026';

  const PAYMENT_TO = '3703741';

  const paymentReference = orderId;
  const description = `JemmoApp order ${orderId}`;

  // 10. Initiate M-Pesa and await confirmation
  try {
    const { data: result, status: httpStatus } = await axios.post(
      THIRD_PARTY_URL,
      {
        securityToken: THIRD_PARTY_SECURITY_TOKEN,
        paymentReference,
        description,
        phone: mpesaNumber,
        amount: 1, // calculatedTotal,
        paymentTo: PAYMENT_TO
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 90000
      }
    );

    // Log the complete response from the remote server
    console.log('[directCheckout] Third-party server response:', {
      httpStatus,
      response: result
    });

    // 11. Only save after successful payment confirmation
    if (result && result.success === true) {

      order.payment_completed = true;
      order.payment_method = 'M-pesa';
      order.transaction_code = result.mpesaReceiptNumber;
      order.total_paid = Number(result.amount ?? calculatedTotal);

      order.status = 'processing';

      order.order_tracking_id =
        result.mpesaReceiptNumber ||
        result.transactionId ||
        paymentReference;

      try {
        await saveOrderToDb();

      } catch (dbError) {
        console.error(
          '[directCheckout] Payment confirmed but DB save failed:',
          {
            orderId: order.id,
            receipt: result.mpesaReceiptNumber,
            amount: order.total_paid,
            error: dbError.message,
            code: dbError.code
          }
        );

        return res.status(500).json({
          success: false,
          paymentConfirmed: true,
          orderId: order.id,
          mpesaReceiptNumber: result.mpesaReceiptNumber,
          error: 'Payment succeeded, but your order could not be saved. Please contact support. Do not pay again.'
        });
      }

      return res.json({
        success: true,
        orderId: order.id,
        status: order.status,
        message: result.message || 'Payment successful.',
        mpesaReceiptNumber: result.mpesaReceiptNumber || null,
        transactionDate: result.transactionDate || null,
        amount: result.amount ?? calculatedTotal,
        phone: result.phone || mpesaNumber
      });
    }

    // 12. Pending payment — do not save
    if (httpStatus === 202 || (result && result.status === 'PENDING')) {
      return res.status(202).json({
        success: false,
        orderId: order.id,
        status: 'PENDING',
        error: result.message ||
          'Payment is still pending. Please wait for confirmation.'
      });
    }

    // 13. Failed payment — do not save
    return res.status(400).json({
      success: false,
      orderId: order.id,
      status: result?.status || 'FAILED',
      error: result?.error || result?.message ||
        'Payment could not be completed.'
    });

  } catch (error) {

    // 14. Log the complete response when the remote server
    // returns an HTTP error.
    if (error.response) {
      const data = error.response.data || {};
      const httpStatus = error.response.status;

      console.error('[directCheckout] Third-party server error response:', {
        httpStatus,
        response: data
      });

      if (httpStatus === 409) {
        return res.status(409).json({
          success: false,
          orderId: order.id,
          status: 'REJECTED',
          error: data.error ||
            'This payment reference has already been used.'
        });
      }

      if (httpStatus === 202 || data.status === 'PENDING') {
        return res.status(202).json({
          success: false,
          orderId: order.id,
          status: 'PENDING',
          error: data.message || 'Payment is still pending.'
        });
      }

      return res.status(httpStatus).json({
        success: false,
        orderId: order.id,
        status: data.status || 'FAILED',
        error: data.error || data.message ||
          'Payment could not be completed.'
      });
    }

    // 15. Network errors and timeouts
    console.error('[directCheckout] Third-party connection error:', {
      orderId: order.id,
      code: error.code,
      message: error.message
    });

    return res.status(502).json({
      success: false,
      orderId: order.id,
      status: 'PAYMENT_STATUS_UNKNOWN',
      error: error.code === 'ECONNABORTED'
        ? 'Payment confirmation timed out. Please contact support before trying again.'
        : 'Unable to reach the payment service. Please try again.'
    });
  }
};


// GET /api/payments/status/:transactionId
const paymentStatus = async (req, res) => {
  return res.status(501).json({
    error: 'Payment status polling is not enabled.'
  });
};

module.exports = { directCheckout, paymentStatus };
