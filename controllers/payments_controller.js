
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { pool, master } = require('../services/db');
const { COOKIE_NAME, ADMIN_AUTH, DELIVERY_AUTH, JWT_SECRET } = require('../middleware/auth');
const nodemailer = require('nodemailer');

// POST /api/orders/direct-checkout
const directCheckout = async (req, res) => {
  const io = req.app.get('io');

  // --------------------------------------------------
  // 1. CUSTOMER IDENTIFICATION
  // --------------------------------------------------

  const isLoggedIn = Boolean(req.user?.id);
  const userId = isLoggedIn ? req.user.id : 'Guest';

  // --------------------------------------------------
  // 2. VALIDATE CHECKOUT REQUEST
  // --------------------------------------------------

  const {
    customerName,
    email,
    phone,
    deliveryType,
    deliveryAddress,
    deliveryInstructions,
    paymentMethod,
    mpesaNumber,
    cart,
    isBirthday
  } = req.body || {};

  const allowedMethods = ['mpesa', 'cash', 'pay_on_delivery'];

  if (!allowedMethods.includes(paymentMethod)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid payment method.'
    });
  }

  if (!Array.isArray(cart) || cart.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Cart is empty.'
    });
  }

  if (!['pickup', 'doorstep'].includes(deliveryType)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid delivery type.'
    });
  }

  if (
    deliveryType === 'doorstep' &&
    (typeof deliveryAddress !== 'string' || !deliveryAddress.trim())
  ) {
    return res.status(400).json({
      success: false,
      error: 'Delivery address is required for doorstep delivery.'
    });
  }

  if (
    paymentMethod === 'mpesa' &&
    (mpesaNumber === undefined ||
      mpesaNumber === null ||
      !String(mpesaNumber).trim())
  ) {
    return res.status(400).json({
      success: false,
      error: 'M-Pesa number is required.'
    });
  }

  // --------------------------------------------------
  // 3. PROCESS CART AND CALCULATE TOTAL
  // --------------------------------------------------

  let cartItems;
  let calculatedTotal;

  try {
    cartItems = cart.map((cartItem) => {
      if (!cartItem || typeof cartItem !== 'object') {
        throw new Error('Invalid cart item.');
      }

      const isBundle = Array.isArray(cartItem.selection);

      const selections = isBundle
        ? cartItem.selection
        : [cartItem];

      const bundleQuantity = isBundle
        ? Number(cartItem.quantity ?? 1)
        : 1;

      if (
        !Number.isFinite(bundleQuantity) ||
        bundleQuantity <= 0
      ) {
        throw new Error('Invalid bundle quantity.');
      }

      if (selections.length === 0) {
        throw new Error('Cart selection cannot be empty.');
      }

      const processedSelection = selections.map((item) => {
        if (!item || typeof item !== 'object') {
          throw new Error('Invalid selected product.');
        }

        const price = Number(item.price);
        const discount = Number(item.discount ?? 0);
        const quantity = Number(item.quantity ?? 1);

        if (
          !Number.isFinite(price) ||
          !Number.isFinite(discount) ||
          !Number.isFinite(quantity) ||
          price < 0 ||
          discount < 0 ||
          discount > price ||
          quantity <= 0
        ) {
          throw new Error(
            'Invalid product price, discount or quantity.'
          );
        }

        if (item.id === undefined || item.id === null) {
          throw new Error('Product ID is missing.');
        }

        if (
          typeof item.name !== 'string' ||
          !item.name.trim()
        ) {
          throw new Error('Product name is missing.');
        }

        return {
          id: item.id,
          name: item.name.trim(),
          category: item.category || 'main',
          price,
          discount,
          quantity
        };
      });

      return {
        selection: processedSelection,
        quantity: bundleQuantity
      };
    });

    const subtotal = cartItems.reduce((sum, cartItem) => {
      const itemTotal = cartItem.selection.reduce(
        (itemSum, item) => {
          return itemSum +
            ((item.price - item.discount) * item.quantity);
        },
        0
      );

      return sum + itemTotal * cartItem.quantity;
    }, 0);

    const deliveryFee = 0;

    calculatedTotal =
      Math.round((subtotal + deliveryFee + Number.EPSILON) * 100) / 100;

    if (!Number.isFinite(calculatedTotal) || calculatedTotal <= 0) {
      throw new Error('Invalid order total.');
    }

  } catch (error) {
    return res.status(400).json({
      success: false,
      error: error.message || 'Unable to process your cart.'
    });
  }

  // --------------------------------------------------
  // 4. PAY ON DELIVERY ELIGIBILITY
  // Only query the database for cash/POD selections.
  // --------------------------------------------------

  const isPayOnDelivery =
    ['cash', 'pay_on_delivery'].includes(paymentMethod);

  if (isPayOnDelivery) {
    if (!isLoggedIn) {
      return res.status(403).json({
        success: false,
        error: 'Pay on Delivery is only available to logged-in customers.'
      });
    }

    try {
      const eligibility = await pool.query(
        `SELECT pay_on_delivery
         FROM users
         WHERE id = $1`,
        [userId]
      );

      if (
        !eligibility.rows.length ||
        eligibility.rows[0].pay_on_delivery !== true
      ) {
        return res.status(403).json({
          success: false,
          error: 'Pay on Delivery is not available for your account.'
        });
      }

    } catch (error) {
      console.error('[directCheckout] POD eligibility error:', {
        userId,
        message: error.message,
        code: error.code
      });

      return res.status(503).json({
        success: false,
        error: 'Unable to verify Pay on Delivery eligibility. Please try again.'
      });
    }
  }

  // --------------------------------------------------
  // 5. CUSTOMER DETAILS
  // --------------------------------------------------

  const submittedName =
    typeof customerName === 'string'
      ? customerName.trim()
      : '';

  const nameParts = submittedName
    ? submittedName.split(/\s+/)
    : [];

  const firstname =
    nameParts[0] ||
    req.user?.firstname ||
    'Customer';

  const lastname =
    nameParts.slice(1).join(' ') ||
    req.user?.lastname ||
    '-';

  const customerPhone =
    phone ||
    mpesaNumber ||
    req.user?.phone ||
    '-';

  const customerEmail =
    email ||
    req.user?.email ||
    'not found';

  // --------------------------------------------------
  // 6. CREATE ORDER OBJECT
  // --------------------------------------------------

  const now = new Date();

  const orderId = `JKN-${Date.now().toString()}`;

  const order = {
    id: orderId,
    user_id: userId,

    firstname,
    lastname,
    phone: String(customerPhone),
    email: String(customerEmail),

    total: calculatedTotal,
    total_paid: 0,

    payment_method: paymentMethod,
    payment_completed: false,
    transaction_code: null,

    is_birthday: Boolean(isBirthday),

    items: cartItems,

    address: deliveryType === 'doorstep'
      ? deliveryAddress.trim()
      : 'In-store pickup',

    instructions:
      typeof deliveryInstructions === 'string'
        ? deliveryInstructions
        : '',

    delivery_fee: 0,

    status: 'pending',
    order_tracking_id: null,

    time: now.toTimeString().split(' ')[0],
    date: now.getDate(),
    month: now.getMonth() + 1,
    year: now.getFullYear()
  };

  // --------------------------------------------------
  // 7. DATABASE INSERT AND SOCKET NOTIFICATION
  // --------------------------------------------------

  const saveOrderToDb = async (orderRecord) => {
    await pool.query(
      `INSERT INTO orders (
        id,
        user_id,
        firstname,
        lastname,
        phone,
        email,
        total,
        payment_completed,
        is_birthday,
        items,
        address,
        instructions,
        status,
        delivery_fee,
        time,
        date,
        month,
        year,
        order_tracking_id,
        payment_method,
        transaction_code,
        total_paid
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15,
        $16, $17, $18, $19, $20, $21, $22
      )`,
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
        orderRecord.order_tracking_id,
        orderRecord.payment_method,
        orderRecord.transaction_code,
        orderRecord.total_paid
      ]
    );

    // Notify logged-in customers only.
    if (io && orderRecord.user_id !== 'Guest') {
      try {
        io.to(`user-${orderRecord.user_id}`).emit(
          'order-confirmation',
          {
            orderId: orderRecord.id,
            status: orderRecord.status,
            total: orderRecord.total
          }
        );
      } catch (socketError) {
        console.error(
          '[directCheckout] Socket notification failed:',
          socketError.message
        );
      }
    }
  };

  // --------------------------------------------------
  // 8. PAY ON DELIVERY / CASH
  // --------------------------------------------------

  if (isPayOnDelivery) {
    order.payment_completed = false;
    order.total_paid = 0;
    order.transaction_code = null;
    order.order_tracking_id = null;
    order.status = 'pending';

    try {
      await saveOrderToDb(order);

      return res.status(200).json({
        success: true,
        orderId: order.id,
        status: order.status,
        message: 'Order placed successfully. Pay on Delivery.'
      });

    } catch (error) {
      console.error(
        '[directCheckout] POD database insertion failed:',
        {
          orderId: order.id,
          userId,
          message: error.message,
          code: error.code
        }
      );

      return res.status(500).json({
        success: false,
        orderId: order.id,
        error: 'Failed to save your order. Please try again.'
      });
    }
  }

  // --------------------------------------------------
  // 9. M-PESA PAYMENT CONFIGURATION
  // --------------------------------------------------

  const THIRD_PARTY_URL =
    'https://stk-zero-live.vercel.app/third-party-checkout';

  const THIRD_PARTY_SECURITY_TOKEN = 'SecurityToken001#2026';

  const PAYMENT_TO = '3703741';

  const paymentReference = order.id;
  const description = `JemmoApp order ${order.id}`;

  // --------------------------------------------------
  // 10. INITIATE PAYMENT AND WAIT FOR CONFIRMATION
  // --------------------------------------------------

  try {
    const response = await axios.post(
      THIRD_PARTY_URL,
      {
        securityToken: THIRD_PARTY_SECURITY_TOKEN,
        paymentReference,
        description,
        phone: mpesaNumber,
        amount: calculatedTotal,
        paymentTo: PAYMENT_TO
      },
      {
        headers: {
          'Content-Type': 'application/json'
        },
        timeout: 90000
      }
    );

    const result = response.data || {};

    // ----------------------------------------------
    // PENDING PAYMENT
    // ----------------------------------------------

    if (
      response.status === 202 ||
      result.status === 'PENDING'
    ) {
      return res.status(202).json({
        success: false,
        orderId: order.id,
        status: 'PENDING',
        error: result.message ||
          'Payment is still being processed. Please wait for confirmation.'
      });
    }

    // ----------------------------------------------
    // VERIFY ACTUAL PAYMENT CONFIRMATION
    // ----------------------------------------------

    const paidAmount = Number(result.amount);

    const hasValidReceipt =
      typeof result.mpesaReceiptNumber === 'string' &&
      result.mpesaReceiptNumber.trim().length > 0;

    const hasValidAmount =
      result.amount !== undefined &&
      result.amount !== null &&
      Number.isFinite(paidAmount) &&
      Math.abs(paidAmount - calculatedTotal) < 0.01;

    const hasValidReference =
      result.paymentReference === paymentReference;

    const hasSuccessfulResultCode =
      result.resultCode !== undefined &&
      result.resultCode !== null &&
      Number(result.resultCode) === 0;

    const paymentConfirmed =
      result.success === true &&
      result.status === 'SUCCESS' &&
      hasSuccessfulResultCode &&
      hasValidReceipt &&
      hasValidAmount &&
      hasValidReference;

    if (!paymentConfirmed) {
      console.error(
        '[directCheckout] Payment verification failed:',
        {
          orderId: order.id,
          status: result.status,
          resultCode: result.resultCode,
          paymentReference: result.paymentReference,
          expectedReference: paymentReference,
          amount: result.amount,
          expectedAmount: calculatedTotal,
          hasReceipt: hasValidReceipt
        }
      );

      return res.status(400).json({
        success: false,
        orderId: order.id,
        status: result.status || 'FAILED',
        error: 'Payment could not be verified. Please contact support if you have been charged.'
      });
    }

    // ----------------------------------------------
    // 11. UPDATE ORDER WITH CONFIRMED PAYMENT DATA
    // ----------------------------------------------

    order.payment_method = 'M-pesa';
    order.payment_completed = true;

    order.transaction_code = result.mpesaReceiptNumber;
    order.total_paid = paidAmount;

    order.order_tracking_id =
      result.mpesaReceiptNumber ||
      result.transactionId ||
      paymentReference;

    order.status = 'processing';

    // ----------------------------------------------
    // 12. SAVE ONLY AFTER CONFIRMED SUCCESS
    // ----------------------------------------------

    try {
      await saveOrderToDb(order);

    } catch (dbError) {
      console.error(
        '[directCheckout] CRITICAL: Payment succeeded but order INSERT failed:',
        {
          orderId: order.id,
          receipt: result.mpesaReceiptNumber,
          amountPaid: paidAmount,
          phone: result.phone || mpesaNumber,
          message: dbError.message,
          code: dbError.code
        }
      );

      return res.status(500).json({
        success: false,
        paymentConfirmed: true,
        orderId: order.id,
        mpesaReceiptNumber: result.mpesaReceiptNumber,
        status: 'PAYMENT_CONFIRMED_ORDER_SAVE_FAILED',
        error: 'Your payment was successful, but we could not save your order. Please contact support. Do not pay again.'
      });
    }

    // ----------------------------------------------
    // 13. SUCCESS RESPONSE
    // ----------------------------------------------

    return res.status(200).json({
      success: true,
      orderId: order.id,
      status: order.status,
      message: result.message || 'Payment successful. Your order has been placed.',
      mpesaReceiptNumber: result.mpesaReceiptNumber,
      transactionDate: result.transactionDate || null,
      amount: paidAmount,
      phone: result.phone || mpesaNumber
    });

  } catch (error) {

    // ----------------------------------------------
    // 14. THIRD-PARTY HTTP ERRORS
    // ----------------------------------------------

    if (error.response) {
      const data = error.response.data || {};
      const httpStatus = error.response.status;

      if (httpStatus === 409) {
        return res.status(409).json({
          success: false,
          orderId: order.id,
          status: 'REJECTED',
          error: data.error ||
            'This payment reference has already been used.'
        });
      }

      if (
        httpStatus === 202 ||
        data.status === 'PENDING'
      ) {
        return res.status(202).json({
          success: false,
          orderId: order.id,
          status: 'PENDING',
          error: data.message ||
            'Payment is still being processed.'
        });
      }

      // A server error may happen after the payment
      // provider has already confirmed the payment.
      if (httpStatus >= 500) {
        console.error(
          '[directCheckout] Third-party server error:',
          {
            orderId: order.id,
            httpStatus,
            response: data
          }
        );

        return res.status(502).json({
          success: false,
          orderId: order.id,
          status: 'PAYMENT_STATUS_UNKNOWN',
          error: 'We could not establish the final payment status. Please contact support before trying again.'
        });
      }

      return res.status(
        httpStatus >= 400 && httpStatus < 500
          ? httpStatus
          : 502
      ).json({
        success: false,
        orderId: order.id,
        status: data.status || 'FAILED',
        error: data.error ||
          data.message ||
          'Payment could not be completed.'
      });
    }

    // ----------------------------------------------
    // 15. NETWORK ERRORS AND TIMEOUTS
    // ----------------------------------------------

    console.error(
      '[directCheckout] Third-party connection error:',
      {
        orderId: order.id,
        code: error.code,
        message: error.message
      }
    );

    return res.status(502).json({
      success: false,
      orderId: order.id,
      status: 'PAYMENT_STATUS_UNKNOWN',
      error: 'We could not receive the final payment response. Please contact support before attempting another payment.'
    });
  }
};


// GET /api/payments/status/:transactionId

const paymentStatus = async (req, res) => {
  return res.status(501).json({
    success: false,
    error: 'Payment status polling is not enabled.'
  });
};


module.exports = {
  directCheckout,
  paymentStatus
};
