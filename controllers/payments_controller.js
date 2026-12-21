const jwt = require('jsonwebtoken');
const axios = require('axios');
const { pool, master } = require('../services/db');
const { COOKIE_NAME, ADMIN_AUTH, DELIVERY_AUTH, JWT_SECRET } = require('../middleware/auth');
const nodemailer = require('nodemailer');

// POST /api/orders/direct-checkout
const directCheckout = async (req, res) => {
  // 1. Verify JWT from httpOnly cookie
  
  let userId = req.user?.id;
  if (!userId) {
    userId = "Guest";
   // return res.status(401).json({ error: 'You are Not logged in', redirect_url: '/login' });
  } 

  const io = req.app.get('io');

  // 2. Validate body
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
    return res.status(400).json({ error: 'Delivery address is required for doorstep delivery' });
  }
  if (!['mpesa', 'cash'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'Invalid payment method' });
  }
  if (paymentMethod === 'mpesa' && !mpesaNumber) {
    return res.status(400).json({ error: 'M-Pesa number is required' });
  }

  // 3. Process cart items & calculate totals in KES (shillings)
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
      return itemSum + ((item.price - item.discount) * item.quantity * cartItem.quantity);
    }, 0);
  }, 0);

  const deliveryFee = 0;
  const calculatedTotal = subtotal > 0 ? subtotal : Number(total);

  // Split customerName into firstname & lastname to match DB columns
  const nameParts = (customerName || '').trim().split(/\s+/);
  const firstname = nameParts[0] || req.user?.firstname || 'Customer';
  const lastname = nameParts.slice(1).join(' ') || req.user?.lastname || '-';

  const now = new Date();
  const orderId = `JKN-${Date.now().toString()}`;

  const order = {
    id: orderId,
    user_id: userId,
    firstname,
    lastname,
    phone: phone || mpesaNumber || req.user?.phone || '-',
    email: email || req.user?.email || 'not found',
    total: calculatedTotal,
    payment_completed: false,
    is_birthday: isBirthday || false,
    items: cartItems,
    address: deliveryType === 'doorstep' ? deliveryAddress : 'In-store pickup',
    instructions: deliveryInstructions || '',
    status: 'pending',
    delivery_fee: deliveryFee,
    time: now.toTimeString().split(' ')[0],
    date: now.getDate(),
    month: now.getMonth() + 1,
    year: now.getFullYear(),
    order_tracking_id: null
  };

  // Helper to insert order into PostgreSQL and emit socket notification
  const saveOrderToDb = async (orderRecord) => {
    await pool.query(
      `INSERT INTO orders (
        id, user_id, firstname, lastname, phone, email, total, payment_completed,
        is_birthday, items, address, instructions, status, delivery_fee, time, date, month, year, order_tracking_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [
        orderRecord.id,
        orderRecord.user_id,
        orderRecord.firstname,
        orderRecord.lastname,
        orderRecord.phone,
        orderRecord.email,
        orderRecord.total,
        orderRecord.payment_completed,
        orderRecord.is_birthday,
        JSON.stringify(orderRecord.items),
        orderRecord.address,
        orderRecord.instructions,
        orderRecord.status,
        orderRecord.delivery_fee,
        orderRecord.time,
        orderRecord.date,
        orderRecord.month,
        orderRecord.year,
        orderRecord.order_tracking_id
      ]
    );

    if (io && userId) {
      io.to(`user-${userId}`).emit('order-confirmation', {
        orderId: orderRecord.id,
        status: orderRecord.status,
        total: orderRecord.total
      });
    }
  };

  // 4. Cash on delivery — save immediately with status 'pending'
  if (paymentMethod === 'cash') {
    try {
      await saveOrderToDb(order);
      return res.json({
        success: true,
        orderId: order.id,
        status: 'pending',
        message: 'Order placed. Pay on delivery.'
      });
    } catch (dbErr) {
      console.error('[directCheckout] DB insert failed for cash order:', dbErr);
      return res.status(500).json({ error: 'Failed to save your order. Please try again.' });
    }
  }

  // 5. M-Pesa — forward to third-party payment server and await confirmation
  const THIRD_PARTY_URL = 'https://stk-zero-live.vercel.app/third-party-checkout';
  const THIRD_PARTY_SECURITY_TOKEN = 'SecurityToken001#2026';

  const PAYMENT_TO = '3703741';
  const paymentReference = orderId;
  const description = `JemmoApp order ${orderId}`;

  try {
    const { data: result, status: httpStatus } = await axios.post(
      THIRD_PARTY_URL,
      {
        securityToken: THIRD_PARTY_SECURITY_TOKEN,
        paymentReference,
        description,
        phone: mpesaNumber,
        amount: 1, // calculatedTotal (in KES),
        paymentTo: PAYMENT_TO
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 90000 }
    );

    // Save order with status 'pending' ONLY after successful payment confirmation
    if (result && result.success === true) {
      order.payment_completed = true;
      order.payment_method = 'M-pesa'
      order.transaction_code = result.mpesaReceiptNumber;
      order.total_paid = result.amountPaid;
      order.delivery_code = "Code123"; //get function to generate random code
      order.status = 'processing';
      order.order_tracking_id = result.mpesaReceiptNumber || result.transactionId || paymentReference;

      await saveOrderToDb(order);

      return res.json({
        success: true,
        orderId: order.id,
        status: 'pending',
        message: result.message || 'Payment successful.',
        mpesaReceiptNumber: result.mpesaReceiptNumber || null,
        transactionDate: result.transactionDate || null,
        amount: result.amount ?? calculatedTotal,
        phone: result.phone || mpesaNumber
      });
    }

    // Pending / no callback before timeout — do NOT save to DB
    if (httpStatus === 202 || (result && result.status === 'PENDING')) {
      return res.status(202).json({
        success: false,
        orderId: order.id,
        status: 'PENDING',
        error: (result && result.message) || 'Payment is still pending. Please try again.'
      });
    }

    return res.status(400).json({
      success: false,
      orderId: order.id,
      status: (result && result.status) || 'FAILED',
      error: (result && (result.error || result.message)) || 'Payment could not be completed.'
    });
  } catch (err) {
    if (err.response) {
      const data = err.response.data || {};
      const httpStatus = err.response.status;

      if (httpStatus === 409) {
        return res.status(409).json({
          success: false,
          orderId: order.id,
          status: 'REJECTED',
          error: data.error || 'This payment reference has already been used.'
        });
      }
      if (httpStatus === 202 || data.status === 'PENDING') {
        return res.status(202).json({
          success: false,
          orderId: order.id,
          status: 'PENDING',
          error: data.message || 'Payment is still pending. Please try again.'
        });
      }
      return res.status(httpStatus).json({
        success: false,
        orderId: order.id,
        status: data.status || 'FAILED',
        error: data.error || data.message || 'Payment could not be completed.'
      });
    }

    console.error('[directCheckout] Third-party payment error:', err.message);
    return res.status(502).json({
      success: false,
      orderId: order.id,
      status: 'INITIATION_FAILED',
      error: err.message // 'Could not reach the payment service. Please try again.'
    });
  }
};

// GET /api/payments/status/:transactionId
const paymentStatus = async (req, res) => {
  return res.status(501).json({ error: 'Payment status polling is not enabled.' });
};

module.exports = { directCheckout, paymentStatus };
