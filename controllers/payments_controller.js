const jwt = require('jsonwebtoken');
const axios = require('axios');
const { pool , master } = require('../services/db');
const { COOKIE_NAME, ADMIN_AUTH, DELIVERY_AUTH, JWT_SECRET } = require('../middleware/auth');
const nodemailer = require('nodemailer');


// POST /api/orders/direct-checkout


const directCheckout = async (req, res) => {
  // 1. Verify JWT from httpOnly cookie
  const token = req.cookies?.token;
  if (!token) {
    return res.status(401).json({ error: 'You are Not logged in', redirect_url: '/login' });
  }

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'You are Not logged in', redirect_url: '/login' });
  }

  // 2. Validate body
  const {
    customerName, email, phone,
    deliveryType, deliveryAddress, deliveryInstructions,
    paymentMethod, mpesaNumber,
    cart, total, userId, isDirectCheckout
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

  // 3. Build order record (replace with real DB insert)
  const orderId = `ORD-${Date.now()}`;
  const order = {
    id: orderId,
    user_id: payload.id,
    customer_name: customerName,
    email,
    phone,
    delivery_type: deliveryType,
    delivery_address: deliveryType === 'doorstep' ? deliveryAddress : 'In-store pickup',
    delivery_instructions: deliveryInstructions || '',
    payment_method: paymentMethod,
    mpesa_number: paymentMethod === 'mpesa' ? mpesaNumber : null,
    items: cart,
    total: Number(total),
    status: paymentMethod === 'mpesa' ? 'pending_payment' : 'processing',
    created_at: new Date().toISOString()
  };

  // TODO: save order to DB
  // await db.orders.insert(order);

  // 4. Cash on delivery — no payment call, place immediately
  if (paymentMethod === 'cash') {
    return res.json({
      success: true,
      orderId,
      status: 'processing',
      message: 'Order placed. Pay on delivery.'
    });
  }

  // 5. M-Pesa — forward to third-party payment server and await its single response
  const THIRD_PARTY_URL = 'https://stk-zero-live.vercel.app/third-party-checkout';
  const THIRD_PARTY_SECURITY_TOKEN = 'your-third-party-security-token';

  // Values the frontend does not supply — filled server-side.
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
        amount: Number(total),
        paymentTo: PAYMENT_TO
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 90000 }
    );

    // Third party returned a final outcome — forward to frontend.
    if (result && result.success === true) {
      // TODO: mark order as paid in DB
      return res.json({
        success: true,
        orderId,
        status: result.status || 'completed',
        message: result.message || 'Payment successful.',
        mpesaReceiptNumber: result.mpesaReceiptNumber || null,
        transactionDate: result.transactionDate || null,
        amount: result.amount ?? Number(total),
        phone: result.phone || mpesaNumber
      });
    }

    // Pending / no callback before timeout
    if (httpStatus === 202 || (result && result.status === 'PENDING')) {
      return res.status(202).json({
        success: false,
        orderId,
        status: 'PENDING',
        error: (result && result.message) || 'Payment is still pending. Please try again.'
      });
    }

    return res.status(400).json({
      success: false,
      orderId,
      status: (result && result.status) || 'FAILED',
      error: (result && (result.error || result.message)) || 'Payment could not be completed.'
    });
  } catch (err) {
    // Axios error handling: response may exist on 4xx/5xx
    if (err.response) {
      const data = err.response.data || {};
      const httpStatus = err.response.status;

      if (httpStatus === 409) {
        return res.status(409).json({
          success: false,
          orderId,
          status: 'REJECTED',
          error: data.error || 'This payment reference has already been used.'
        });
      }
      if (httpStatus === 202 || data.status === 'PENDING') {
        return res.status(202).json({
          success: false,
          orderId,
          status: 'PENDING',
          error: data.message || 'Payment is still pending. Please try again.'
        });
      }
      return res.status(httpStatus).json({
        success: false,
        orderId,
        status: data.status || 'FAILED',
        error: data.error || data.message || 'Payment could not be completed.'
      });
    }

    console.error('[directCheckout] Third-party payment error:', err.message);
    return res.status(502).json({
      success: false,
      orderId,
      status: 'INITIATION_FAILED',
      error: 'Could not reach the payment service. Please try again.'
    });
  }
    }




/*/ POST /api/orders/direct-checkout
const directCheckout = async (req, res) => {
  // 1. Verify JWT from httpOnly cookie
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ error: 'Seeion not Found', message: 'Your are not logged in',  redirect_url: '/login' });
  }

  // 2. Validate body
  const {
    customerName, email, phone,
    deliveryType, deliveryAddress, deliveryInstructions,
    paymentMethod, mpesaNumber,
    cart, total, isDirectCheckout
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

  // 3. Build order record (replace with real DB insert)
  const orderId = `ORD-${Date.now()}`;
  const order = {
    id: orderId,
    user_id: req.user.id,
    customer_name: customerName,
    email,
    phone,
    delivery_type: deliveryType,
    delivery_address: deliveryType === 'doorstep' ? deliveryAddress : 'In-store pickup',
    delivery_instructions: deliveryInstructions || '',
    payment_method: paymentMethod,
    mpesa_number: paymentMethod === 'mpesa' ? mpesaNumber : null,
    items: cart,
    total: Number(total),
    status: paymentMethod === 'mpesa' ? 'pending_payment' : 'processing',
    created_at: new Date().toISOString()
  };

  // TODO: save order to DB
  // await db.orders.insert(order);

  // 4. Cash on delivery — order is placed immediately
  if (paymentMethod === 'cash') {
    return res.json({
      success: true,
      orderId,
      status: 'processing',
      message: 'Order placed. Pay on delivery.'
    });
  }

  // 5. M-Pesa — initiate STK push and return transaction id
  try {
    const transactionId = `TX-${Date.now()}`;
    // TODO: call your M-Pesa STK push service here
    // await mpesa.stkPush({ phone: mpesaNumber, amount: total, reference: orderId });

    return res.json({
      success: true,
      orderId,
      transactionId,
      status: 'pending',
      message: 'M-Pesa prompt sent. Enter your PIN to complete payment.'
    });
  } catch (err) {
    console.error('M-Pesa initiation failed:', err);
    return res.status(502).json({ error: 'Could not initiate M-Pesa payment. Please try again.' });
  }
}
*/
// GET /api/payments/status/:transactionId = redundant for now
const paymentStatus = async (req, res) => {
 // const token = req.cookies?.token;
  if (!token) return res.status(401).json({ error: 'You are Not logged in' });

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: 'You are Not logged in' });
  }  

  const { transactionId } = "test";// req.params;
  if (!transactionId) {
    return res.status(400).json({ error: 'Transaction ID required' });
  }

  try {
    // TODO: query your payment provider / DB for the transaction
    // const tx = await db.transactions.findByTransactionId(transactionId);
    // if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    // return res.json({ status: tx.status, message: tx.message });

    // Placeholder — replace with real lookup
    return res.json({ status: 'pending', message: 'Awaiting confirmation' });
  } catch (err) {
    console.error('Payment status check failed:', err);
    return res.status(500).json({ error: 'Could not check payment status' });
  }
}

module.exports = { directCheckout, paymentStatus };
