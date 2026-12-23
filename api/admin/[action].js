const { createAdminToken, setAuthCookie, clearAuthCookie, verifyAdmin } = require('../../lib/auth');
const { getDatabase } = require('../../lib/mongodb');
const { PRODUCTS } = require('../../js/products');
const { ObjectId } = require('mongodb');

const VALID_STATUSES = [
  'Order Placed',
  'Order Confirmed',
  'Processing',
  'Shipped',
  'Out for Delivery',
  'Delivered',
  'Cancelled'
];

const VALID_CATEGORIES = ['draped-saree', 'gown', 'lehenga', 'dress', 'cordset'];

function buildIdQuery(rawId) {
  if (!rawId) return { _id: null };
  const queries = [{ id: rawId }];
  if (typeof rawId === 'string' && ObjectId.isValid(rawId) && rawId.length === 24) {
    try {
      queries.push({ _id: new ObjectId(rawId) });
    } catch (e) {}
  }
  queries.push({ _id: rawId });
  return { $or: queries };
}

function getAdminAction(req) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    const adminIndex = segments.indexOf('admin');
    if (adminIndex !== -1 && segments[adminIndex + 1]) {
      return segments[adminIndex + 1].toLowerCase();
    }
  } catch (e) {}
  if (req.query && req.query.action && ['login', 'logout', 'me', 'orders', 'products', 'stats'].includes(String(req.query.action).toLowerCase())) {
    return String(req.query.action).toLowerCase();
  }
  return '';
}

// 1. LOGIN
async function handleLogin(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  try {
    const { username, password } = req.body || {};

    const configuredUser = process.env.ADMIN_USERNAME || 'admin';
    const configuredPass = process.env.ADMIN_PASSWORD;

    if (!configuredPass) {
      return res.status(500).json({
        success: false,
        error: 'ADMIN_PASSWORD environment variable is not configured. Please set it in Vercel settings.'
      });
    }

    if (username !== configuredUser || password !== configuredPass) {
      return res.status(401).json({ success: false, error: 'Invalid admin username or password' });
    }

    const token = createAdminToken(username);
    setAuthCookie(res, token);

    return res.status(200).json({
      success: true,
      message: 'Authentication successful',
      user: { username, role: 'admin' }
    });
  } catch (err) {
    console.error('Admin login error:', err);
    return res.status(500).json({ success: false, error: 'Authentication failed' });
  }
}

// 2. LOGOUT
async function handleLogout(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  clearAuthCookie(res);
  return res.status(200).json({ success: true, message: 'Logged out successfully' });
}

// 3. ME
async function handleMe(req, res) {
  const admin = verifyAdmin(req);
  if (!admin) {
    return res.status(200).json({ authenticated: false });
  }
  return res.status(200).json({
    authenticated: true,
    user: { username: admin.username, role: admin.role }
  });
}

// 4. ORDERS
async function handleOrders(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const admin = verifyAdmin(req);
  if (!admin) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Admin session required' });
  }

  const url = new URL(req.url, 'http://localhost');
  const queryId = req.query?.id || url.searchParams.get('id');

  let db = null;
  let dbConnected = false;
  let dbError = null;
  try {
    const dbRes = await getDatabase();
    db = dbRes.db;
    dbConnected = true;
  } catch (err) {
    dbError = err.message;
    console.warn('MongoDB admin orders connection warning:', err.message);
  }

  // UPDATE ORDER STATUS (PATCH, PUT, or POST with action/id)
  if (req.method === 'PATCH' || req.method === 'PUT' || (req.method === 'POST' && queryId)) {
    const { status, note } = req.body || {};
    const id = queryId || req.body?.orderId;

    if (!id || !status) {
      return res.status(400).json({ success: false, error: 'Order ID and status are required' });
    }

    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`
      });
    }

    if (!dbConnected || !db) {
      return res.status(503).json({
        success: false,
        error: `Database offline: ${dbError || 'Authentication failed'}. Order status could not be updated in MongoDB.`
      });
    }

    try {
      const now = new Date();
      const historyEntry = {
        status,
        timestamp: now.toISOString(),
        note: note || `Status updated to ${status} by admin`
      };

      const result = await db.collection('orders').findOneAndUpdate(
        { $or: [{ orderId: id }, { orderId: id.toUpperCase() }] },
        {
          $set: {
            orderStatus: status,
            updatedAt: now
          },
          $push: {
            statusHistory: historyEntry
          }
        },
        { returnDocument: 'after' }
      );

      if (!result) {
        return res.status(404).json({ success: false, error: 'Order not found' });
      }

      return res.status(200).json({
        success: true,
        message: `Order status successfully updated to ${status}`,
        order: result,
        dbConnected: true
      });
    } catch (err) {
      console.error('Error updating order status:', err);
      return res.status(500).json({ success: false, error: 'Failed to update order status' });
    }
  }

  // LIST ORDERS (GET)
  if (req.method === 'GET') {
    try {
      if (!dbConnected || !db) {
        return res.status(200).json({
          success: true,
          count: 0,
          orders: [],
          dbConnected: false,
          dbError: dbError || 'MongoDB disconnected'
        });
      }

      const status = req.query?.status || url.searchParams.get('status');
      const paymentStatus = req.query?.paymentStatus || url.searchParams.get('paymentStatus');
      const search = req.query?.search || url.searchParams.get('search');

      const query = {};
      if (status && status !== 'all') {
        query.orderStatus = status;
      }
      if (paymentStatus && paymentStatus !== 'all') {
        query.paymentStatus = paymentStatus;
      }
      if (search) {
        query.$or = [
          { orderId: { $regex: search, $options: 'i' } },
          { razorpayPaymentId: { $regex: search, $options: 'i' } },
          { razorpayOrderId: { $regex: search, $options: 'i' } },
          { 'customer.name': { $regex: search, $options: 'i' } },
          { 'customer.mobile': { $regex: search, $options: 'i' } }
        ];
      }

      const orders = await db.collection('orders')
        .find(query)
        .sort({ createdAt: -1 })
        .toArray();

      return res.status(200).json({
        success: true,
        count: orders.length,
        orders,
        dbConnected: true
      });
    } catch (err) {
      console.error('Error fetching admin orders:', err);
      return res.status(200).json({
        success: true,
        count: 0,
        orders: [],
        dbConnected: false,
        error: err.message
      });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed' });
}

// 5. PRODUCTS
async function handleProducts(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const admin = verifyAdmin(req);
  if (!admin) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Admin session required' });
  }

  const url = new URL(req.url, 'http://localhost');
  const queryId = req.query?.id || url.searchParams.get('id');

  let db = null;
  let dbConnected = false;
  let dbError = null;
  try {
    const dbRes = await getDatabase();
    db = dbRes.db;
    dbConnected = true;
  } catch (err) {
    dbError = err.message;
    console.warn('MongoDB admin products connection warning:', err.message);
  }

  // GET: list products
  if (req.method === 'GET') {
    try {
      const category = req.query?.category || url.searchParams.get('category');
      const status = req.query?.status || url.searchParams.get('status');

      let products = [];
      if (dbConnected && db) {
        try {
          const query = {};
          if (category && category !== 'All') {
            if (category === 'uncategorized') {
              query.$or = [
                { category: null },
                { category: { $exists: false } },
                { category: '' },
                { category: { $nin: VALID_CATEGORIES } }
              ];
            } else {
              query.category = category;
            }
          }
          if (status && status !== 'All') query.status = status;

          try {
            await db.collection('products').updateMany(
              { category: { $nin: [...VALID_CATEGORIES, null] } },
              { $set: { category: null } }
            );
          } catch (migErr) {}

          products = await db.collection('products').find(query).sort({ createdAt: -1 }).toArray();

          products = products.map(p => ({
            ...p,
            category: VALID_CATEGORIES.includes(p.category) ? p.category : null
          }));
        } catch (queryErr) {
          console.warn('MongoDB query warning in admin products:', queryErr.message);
        }
      }

      if (!dbConnected) {
        products = (PRODUCTS || []).map(p => ({
          ...p,
          status: p.status || 'active',
          stock: p.stock || 20
        }));

        if (category && category !== 'All') {
          if (category === 'uncategorized') {
            products = products.filter(p => !p.category || !VALID_CATEGORIES.includes(p.category));
          } else {
            products = products.filter(p => p.category === category);
          }
        }
        if (status && status !== 'All') {
          products = products.filter(p => (p.status || 'active') === status);
        }
      }

      return res.status(200).json({
        success: true,
        count: products.length,
        products,
        dbConnected,
        dbError
      });
    } catch (err) {
      console.error('Error listing admin products:', err);
      return res.status(200).json({
        success: true,
        count: (PRODUCTS || []).length,
        products: PRODUCTS || [],
        dbConnected: false,
        error: err.message
      });
    }
  }

  // POST: create new product
  if (req.method === 'POST') {
    try {
      const {
        name,
        price,
        originalPrice,
        description,
        fabric,
        category,
        sizes,
        stock,
        images,
        status,
        isOffer,
        isBestseller,
        isNewArrival
      } = req.body || {};

      if (!name || !price) {
        return res.status(400).json({ success: false, error: 'Product name and price are required' });
      }

      const validCategory = VALID_CATEGORIES.includes(category) ? category : null;
      if (!validCategory) {
        return res.status(400).json({ success: false, error: 'Category is required (Draped Saree, Gown, Lehenga, Dress, or Cordset)' });
      }

      const randomId = 'v-cp-' + Date.now().toString().slice(-6);
      const now = new Date();

      const newProduct = {
        id: randomId,
        name: String(name).trim(),
        price: Number(price),
        originalPrice: Number(originalPrice) || null,
        description: description || 'A refined VASEVINE statement silhouette crafted with structured detailing.',
        fabric: fabric || 'Luxury Silk & Organza Blend',
        category: validCategory,
        sizes: Array.isArray(sizes) && sizes.length > 0 ? sizes : ['XS', 'S', 'M', 'L', 'XL'],
        stock: Number(stock) || 15,
        images: Array.isArray(images) && images.length > 0 ? images : ['assets/products/client_prod_001.jpg'],
        status: status || 'active',
        isOffer: Boolean(isOffer),
        isBestseller: Boolean(isBestseller),
        isNewArrival: Boolean(isNewArrival),
        createdAt: now,
        updatedAt: now
      };

      if (dbConnected && db) {
        await db.collection('products').insertOne(newProduct);
      }

      return res.status(201).json({
        success: true,
        product: newProduct,
        dbConnected,
        message: dbConnected ? 'Product saved to MongoDB Atlas' : 'Product created in memory (DB disconnected)'
      });
    } catch (err) {
      console.error('Error adding product:', err);
      return res.status(500).json({ success: false, error: 'Failed to add product' });
    }
  }

  // PUT: update product
  if (req.method === 'PUT') {
    const id = queryId || req.body?.id;
    if (!id) return res.status(400).json({ success: false, error: 'Product ID required' });

    try {
      const updateData = { ...req.body, updatedAt: new Date() };
      delete updateData._id;
      delete updateData.id;

      if (updateData.price !== undefined) updateData.price = Number(updateData.price);
      if (updateData.originalPrice !== undefined) {
        updateData.originalPrice = updateData.originalPrice ? Number(updateData.originalPrice) : null;
      }
      if (updateData.isOffer !== undefined) updateData.isOffer = Boolean(updateData.isOffer);
      if (updateData.stock !== undefined) updateData.stock = Number(updateData.stock);
      if (updateData.category !== undefined) {
        updateData.category = VALID_CATEGORIES.includes(updateData.category) ? updateData.category : null;
      }
      if (updateData.status !== undefined) {
        const validStatuses = ['active', 'archived', 'draft'];
        if (!validStatuses.includes(updateData.status)) {
          delete updateData.status;
        }
      }

      if (dbConnected && db) {
        const query = buildIdQuery(id);
        const result = await db.collection('products').findOneAndUpdate(
          query,
          { $set: updateData },
          { returnDocument: 'after' }
        );
        const updatedDoc = result && (result.value || result);
        if (updatedDoc) {
          return res.status(200).json({ success: true, product: updatedDoc, dbConnected: true });
        }
      }

      return res.status(200).json({
        success: true,
        product: { id, ...updateData },
        dbConnected,
        message: 'Updated successfully'
      });
    } catch (err) {
      console.error('Error updating product:', err);
      return res.status(500).json({ success: false, error: 'Failed to update product' });
    }
  }

  // DELETE: permanent delete product
  if (req.method === 'DELETE') {
    const id = queryId || req.body?.id;
    if (!id) return res.status(400).json({ success: false, error: 'Product ID required' });

    try {
      if (dbConnected && db) {
        const query = buildIdQuery(id);
        const result = await db.collection('products').deleteOne(query);
        if (result.deletedCount === 0) {
          return res.status(404).json({ success: false, error: 'Product not found', dbConnected });
        }
      }

      return res.status(200).json({
        success: true,
        message: 'Product permanently deleted',
        dbConnected
      });
    } catch (err) {
      console.error('Error permanently deleting product:', err);
      return res.status(500).json({ success: false, error: 'Failed to delete product' });
    }
  }

  return res.status(405).json({ success: false, error: 'Method not allowed' });
}

// 6. STATS
async function handleStats(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const admin = verifyAdmin(req);
  if (!admin) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Admin session required' });
  }

  try {
    let db = null;
    let dbConnected = false;
    try {
      const dbRes = await getDatabase();
      db = dbRes.db;
      dbConnected = true;
    } catch (dbErr) {
      console.warn('MongoDB admin stats connection warning:', dbErr.message);
    }

    if (dbConnected && db) {
      try {
        const totalOrders = await db.collection('orders').countDocuments();
        const pendingOrders = await db.collection('orders').countDocuments({
          orderStatus: { $in: ['Order Placed', 'Order Confirmed', 'Processing'] }
        });
        const shippedOrders = await db.collection('orders').countDocuments({ orderStatus: 'Shipped' });
        const deliveredOrders = await db.collection('orders').countDocuments({ orderStatus: 'Delivered' });

        const totalProducts = await db.collection('products').countDocuments({ status: 'active' });

        const lowStockProducts = await db.collection('products').countDocuments({
          status: 'active',
          stock: { $lte: 5, $gt: 0 }
        });

        const salesAggregation = await db.collection('orders').aggregate([
          { $match: { $or: [{ paymentStatus: 'Paid' }, { paymentStatus: { $exists: false } }] } },
          { $group: { _id: null, totalSales: { $sum: '$total' } } }
        ]).toArray();
        const totalSales = salesAggregation.length > 0 ? salesAggregation[0].totalSales : 0;

        return res.status(200).json({
          success: true,
          dbConnected: true,
          stats: {
            totalOrders,
            pendingOrders,
            shippedOrders,
            deliveredOrders,
            totalProducts,
            lowStockProducts,
            totalSales
          }
        });
      } catch (calcErr) {
        console.warn('MongoDB aggregation warning in stats:', calcErr.message);
      }
    }

    // Fallback metrics when MongoDB is offline
    const totalProducts = (PRODUCTS || []).length;
    return res.status(200).json({
      success: true,
      dbConnected: false,
      stats: {
        totalOrders: 0,
        pendingOrders: 0,
        shippedOrders: 0,
        deliveredOrders: 0,
        totalProducts,
        lowStockProducts: 0,
        totalSales: 0
      }
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    return res.status(200).json({
      success: true,
      dbConnected: false,
      stats: {
        totalOrders: 0,
        pendingOrders: 0,
        shippedOrders: 0,
        deliveredOrders: 0,
        totalProducts: (PRODUCTS || []).length,
        lowStockProducts: 0,
        totalSales: 0
      }
    });
  }
}

// MAIN DYNAMIC DISPATCHER
module.exports = async (req, res) => {
  const action = getAdminAction(req);
  switch (action) {
    case 'login':
      return handleLogin(req, res);
    case 'logout':
      return handleLogout(req, res);
    case 'me':
      return handleMe(req, res);
    case 'orders':
      return handleOrders(req, res);
    case 'products':
      return handleProducts(req, res);
    case 'stats':
      return handleStats(req, res);
    default:
      return res.status(404).json({ success: false, error: `Admin endpoint '/api/admin/${action || 'unknown'}' not found` });
  }
};
