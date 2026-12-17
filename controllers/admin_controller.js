const { pool } = require('../services/db');
const { initializeSocket } = require('../sockets');
const http = require('http');
const express = require('express');
const app = express();
const server = http.createServer(app);

const io = initializeSocket(server);

const getCustomers = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        c.*,
        COUNT(o.id) as order_count,
        SUM(o.total) as total_spent,
        MAX(o.created_at) as last_order_date
      FROM customers c
      LEFT JOIN orders o ON c.id = o.user_id
      GROUP BY c.id
      ORDER BY c.name
    `);
    
    res.json(result.rows.map(customer => ({
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      address: customer.address,
      birthday: customer.birthday,
      isVIP: customer.is_vip,
      totalOrders: parseInt(customer.order_count),
      totalSpent: customer.total_spent ? customer.total_spent / 100 : 0,
      lastOrder: customer.last_order_date
    })));
  } catch (err) {
    console.error('Error fetching customers:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const toggleAvailability = async (req, res) => {
  const { ProductId } = req.params;

  console.log(`Request to toggle product availability for ID: ${ProductId}`);

  try {
    const result = await pool.query(
      'UPDATE products SET available = NOT available WHERE id = $1 RETURNING *',
      [ProductId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    // Optionally emit real-time update
    io.emit('refresh-menu');

    console.log(`Availability for product ID ${ProductId} toggled`);
    res.json({
      success: true,
      food: result.rows[0]
    });
  } catch (err) {
    console.error('Error toggling product availability:', err);
    res.status(500).json({
      success: false,
      message: 'Error toggling food availability',
      error: err.message
    });
  }
};


const getProducts = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        p.*,
        CASE 
          WHEN p.category = 'main' THEN 'Main Dish'
          WHEN p.category = 'side' THEN 'Side Dish'
          WHEN p.category = 'vegetable' THEN 'Vegetable'
          WHEN p.category = 'condiment' THEN 'Condiment'
          WHEN p.category = 'drink' THEN 'Drink'
        END as category_label
      FROM products p
      ORDER BY p.category, p.name
    `);
    
    res.json(result.rows.map(product => ({
      id: product.id,
      name: product.name,
      category: product.category_label,
      price: product.price,
      discount: product.discount,
      status: product.available ? 'available' : 'unavailable',
      description: product.description
    }))); 
  } catch (err) {
    console.error('Error fetching products:', err);
    res.status(500).json({ error: `Internal server error, ${err}` });
  }
};

const getAdmins = async (req, res) => {
  return res.json({ status: 200, message: "Admins list will be next"});
};



const addProduct = async (req, res) => {
  try {
    const { name, category, price, discount, status, description } = req.body;
    const id = name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    
    await pool.query(
      `INSERT INTO products (id, name, category, price, available, description, discount)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, name, category, price, status === 'available', description, discount]
    );
    
    const productsResult = await pool.query('SELECT * FROM products ORDER BY category, name');
    /*res.json(food:{foodsResult.rows.map(food => ({
      id: food.id,
      name: food.name,
      category: food.category,
      price: food.price,
      discount: food.discount,
      status: food.available ? 'available' : 'unavailable',
      description: food.description
    }))}); */
    res.status(200).json({ status: 'success' });
  } catch (err) {
    console.error('Error adding food:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const updateProduct = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, price, category } = req.body;
    const io = req.app.get('io');
    
    if (status !== undefined) {
      await pool.query('UPDATE products SET available = $1 WHERE id = $2', [status === 'available', id]);
    }
    
    if (price !== undefined) {
      await pool.query('UPDATE products SET price = $1 WHERE id = $2', [price , id]);
    }
    if (category !== undefined) {
      await pool.query('UPDATE products SET category = $1 WHERE id = $2', [category, id]);
    }

    
    
    const productResult = await pool.query('SELECT * FROM products WHERE id = $1', [id]);
    if (foodResult.rows.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }
    
    const updatedProduct = foodResult.rows[0];
    
    io.emit('product-updated', {
      id: updatedProduct.id,
      name: updatedProduct.name,
      price: updatedProduct.price,
      available: updatedProduct.available,
      status: updatedProduct.available ? 'available' : 'unavailable'
    });
    
    res.json({ 
      success: true, 
      product: {
        id: updatedProduct.id,
        name: updatedProduct.name,
        price: updatedProduct.price,
        available: updatedProduct.available,
        status: updatedProduct.available ? 'available' : 'unavailable'
      }
    });
  } catch (err) {
    console.error('Error updating product:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const getStats = async (req, res) => {
  try {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    
    const [statsResult, todayOrdersResult, birthdaysResult] = await Promise.all([
      pool.query(`
        SELECT 
          COUNT(*) as total_orders,
          SUM(CASE WHEN payment_completed = TRUE AND status = 'completed' THEN 1 ELSE 0 END) as completed_orders,
          SUM(CASE WHEN payment_completed = TRUE AND status = 'pending' THEN 1 ELSE 0 END) as pending_orders,
          SUM(CASE WHEN payment_completed = TRUE AND status = 'delivering' THEN 1 ELSE 0 END) as delivering_orders,
          SUM(CASE WHEN payment_completed = TRUE AND created_at >= $1 AND status = 'completed' THEN total ELSE 0 END) as today_revenue,
          COUNT(DISTINCT user_id) as active_users
        FROM orders
        WHERE created_at >= $2 AND payment_completed = true
      `, [today, new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)]),
      pool.query('SELECT COUNT(*) as count FROM orders WHERE created_at >= $1 AND payment_completed = true', [today]),
      pool.query(
        'SELECT COUNT(*) as count FROM customers WHERE EXTRACT(month FROM birthday) = $1 AND EXTRACT(day FROM birthday) = $2',
        [now.getMonth() + 1, now.getDate()]
      )
    ]);
    
    res.json({
      totalOrders: parseInt(statsResult.rows[0].total_orders),
      completedOrders: parseInt(statsResult.rows[0].completed_orders),
      pendingOrders: parseInt(statsResult.rows[0].pending_orders),
      deliveringOrders: parseInt(statsResult.rows[0].delivering_orders),
      todayOrders: parseInt(todayOrdersResult.rows[0].count),
      todayRevenue: statsResult.rows[0].today_revenue ? statsResult.rows[0].today_revenue: 0,
      activeUsers: parseInt(statsResult.rows[0].active_users),
      birthdaysToday: parseInt(birthdaysResult.rows[0].count)
    });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = {
  getCustomers,
  getProducts,
  getAdmins,
  addProduct,
  updateProduct,
  getStats,
  toggleAvailability
};
