/**
 * Eat.in - Cloud Realtime Backend Server (Express + Socket.io + MongoDB Atlas)
 * Enterprise Security, Cloud Media Storage & Full Dynamic Catalog Sync
 */

require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const mongoose = require('mongoose');
const crypto = require('crypto');
const https = require('https');

const serverStartTime = Date.now();

// Load base static catalog so server always knows authentic item prices & base stores
let BASE_CATALOG = {
  restaurants: [],
  products: [],
  addOns: [],
  banners: [],
  cravingsShowcase: [],
  categories: [],
  landmarks: [],
  coupons: []
};
try {
  BASE_CATALOG = require('./data.js') || BASE_CATALOG;
} catch (e) {
  console.warn('[Catalog] Could not preload data.js:', e.message);
}

// ================= SECURITY & AUTH CONFIGURATION =================
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.VERCEL ? path.join('/tmp', 'database.json') : path.join(__dirname, 'database.json');
const DEFAULT_MONGO_URI = 'mongodb+srv://kodadeatsadmin:MongoDB%403505@cluster0.au8wsnf.mongodb.net/kodadeats?retryWrites=true&w=majority';
const MONGODB_URI = process.env.MONGODB_URI || DEFAULT_MONGO_URI;

const RAW_ADMIN_PATH = (process.env.ADMIN_PORTAL_PATH || '/hq-kodad-9640-ops').trim();
const ADMIN_PORTAL_PATH = RAW_ADMIN_PATH.startsWith('/') ? RAW_ADMIN_PATH : '/' + RAW_ADMIN_PATH;
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'Kodad@3505';
const ADMIN_PHONES = (process.env.ADMIN_PHONES || '9640103505,9182348241')
  .split(',')
  .map(p => p.replace(/\D/g, '').slice(-10))
  .filter(p => p.length === 10);

const SESSION_SECRET = process.env.SESSION_SECRET || crypto
  .createHash('sha256')
  .update(`${ADMIN_PASSCODE}|${MONGODB_URI}|eatin-kodad-hmac-v5`)
  .digest('hex');

const ROLE_SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SLIDING_RENEW_AFTER_MS = 15 * 24 * 60 * 60 * 1000;

const DEFAULT_TOWN_SETTINGS = {
  deliveryFee: 25,
  platformFee: 5,
  captainPayout: 30,
  minOrderValue: 99,
  townName: 'Kodad',
  isServiceActive: true,
  storeDownloadUrl: process.env.INDUS_STORE_URL || '',
  announcement: {
    enabled: false,
    text: '⚡ Fast delivery active across all Kodad landmarks!',
    type: 'info'
  },
  helplinePrimary: process.env.KODAD_HELPLINE_PRIMARY || '9640103505',
  helplineSecondary: process.env.KODAD_HELPLINE_SECONDARY || '9182348241',
  upiConfig: BASE_CATALOG.upiConfig || {
    upiId: 'manda.nani07-2@okaxis',
    merchantName: 'Nani Manda (Eat.in)',
    businessLabel: 'Eat.in Kodad Official',
    gpayQrImage: 'upi-gpay-qr.jpg',
    phonePeQrImage: 'upi-phonepe-qr.jpg'
  }
};

// ================= RATE LIMITER =================
const rateLimitMap = new Map();
function checkRateLimit(key, maxRequests = 4, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const record = rateLimitMap.get(key) || { count: 0, resetTime: now + windowMs };
  if (now > record.resetTime) {
    record.count = 1;
    record.resetTime = now + windowMs;
    rateLimitMap.set(key, record);
    return { allowed: true, remaining: maxRequests - 1 };
  }
  if (record.count >= maxRequests) {
    return { allowed: false, retryAfter: Math.ceil((record.resetTime - now) / 1000) };
  }
  record.count++;
  rateLimitMap.set(key, record);
  return { allowed: true, remaining: maxRequests - record.count };
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function timingSafeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ================= HMAC TOKEN AUTHENTICATION =================
function signToken(payload, ttlMs = 24 * 60 * 60 * 1000) {
  const fullPayload = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + ttlMs
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  if (!timingSafeCompare(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (req.headers['x-auth-token']) return String(req.headers['x-auth-token']).trim();
  return null;
}

function getAuthUser(req) {
  return verifyToken(extractToken(req));
}

function requireAuth(allowedRoles) {
  return (req, res, next) => {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required. Please log in again.' });
    }
    if (allowedRoles && !allowedRoles.includes(user.role)) {
      return res.status(403).json({ success: false, message: 'Access forbidden for this role.' });
    }
    req.authUser = user;
    next();
  };
}

const requireAdmin = requireAuth(['admin']);

function cleanPhoneNumber(p) {
  return String(p || '').replace(/\D/g, '').slice(-10);
}

function sanitizeText(str, maxLen = 500) {
  return String(str || '').replace(/[<>]/g, '').trim().slice(0, maxLen);
}

function sanitizeRestaurantForPublic(r) {
  if (!r) return r;
  const copy = { ...r };
  delete copy.partnerPin;
  delete copy.phone;
  delete copy.ownerName;
  return copy;
}

function sanitizeRestaurantForRole(r, authUser) {
  if (!r) return r;
  if (!authUser) return sanitizeRestaurantForPublic(r);
  if (authUser.role === 'admin') {
    return { ...r, partnerPin: r.partnerPin ? '••••' : undefined };
  }
  if (authUser.role === 'restaurant' && r.id === authUser.restId) {
    const own = { ...r };
    own.hasPartnerPin = !!r.partnerPin;
    delete own.partnerPin;
    return own;
  }
  if (authUser.role === 'captain') {
    const capView = { ...r };
    delete capView.partnerPin;
    delete capView.ownerName;
    return capView;
  }
  return sanitizeRestaurantForPublic(r);
}

function sanitizeOrderForRole(order, user) {
  if (!order) return order;
  const obj = typeof order.toObject === 'function' ? order.toObject() : { ...order };
  if (!user || user.role === 'captain' || user.role === 'restaurant') {
    obj.requiresDeliveryOtp = !!obj.deliveryOtp;
    delete obj.deliveryOtp;
  }
  return obj;
}

// ================= EXPRESS & SOCKET.IO SETUP =================
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PATCH', 'DELETE']
  }
});

// ================= MONGODB ATLAS CONNECTION =================
let isMongoConnected = false;
let cachedMongoPromise = null;

async function connectToMongo() {
  if (isMongoConnected) return true;
  if (!cachedMongoPromise) {
    cachedMongoPromise = mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 4000,
      connectTimeoutMS: 4000
    }).then(() => {
      isMongoConnected = true;
      console.log('✅ Connected to MongoDB Atlas Cloud Database successfully!');
      return true;
    }).catch((err) => {
      console.warn('⚠️ MongoDB connection warning:', err.message);
      cachedMongoPromise = null;
      isMongoConnected = false;
      return false;
    });
  }
  return cachedMongoPromise;
}

if (MONGODB_URI) {
  if (mongoose.connection && typeof mongoose.connection.on === 'function') {
    mongoose.connection.on('disconnected', () => {
      isMongoConnected = false;
      cachedMongoPromise = null;
    });
  }
  connectToMongo();
}

// Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(self)');
  next();
});

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

// Never block Admin Login, Health Check, or Static files waiting on MongoDB Atlas
app.use(async (req, res, next) => {
  const p = req.path || '';
  if (
    process.env.VERCEL &&
    MONGODB_URI &&
    !isMongoConnected &&
    p.startsWith('/api/') &&
    !p.startsWith('/api/admin/login') &&
    !p.startsWith('/api/admin/verify-session') &&
    !p.startsWith('/api/auth/') &&
    !p.startsWith('/api/health')
  ) {
    try {
      await Promise.race([
        connectToMongo(),
        new Promise(resolve => setTimeout(resolve, 2500))
      ]);
    } catch (e) {}
  }
  next();
});

// Secret Admin Portal Route (Serve private/admin-portal.html ONLY at ADMIN_PORTAL_PATH)
app.get([ADMIN_PORTAL_PATH, ADMIN_PORTAL_PATH + '/'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const privateFile = path.join(__dirname, 'private', 'admin-portal.html');
  if (fs.existsSync(privateFile)) {
    return res.sendFile(privateFile);
  }
  const legacyFile = path.join(__dirname, 'admin.html');
  if (fs.existsSync(legacyFile)) {
    return res.sendFile(legacyFile);
  }
  res.status(404).send('Admin portal file missing.');
});

// CRITICAL SECURITY FILTER: Block direct access to private files, .env, DB JSON, backups, and legacy admin routes
const BLOCKED_EXACT_PATHS = new Set([
  '/admin',
  '/admin/',
  '/admin.html',
  '/owner-hub',
  '/admin-ops',
  '/server.js',
  '/database.json',
  '/package.json',
  '/package-lock.json',
  '/ecosystem.config.cjs',
  '/vercel.json',
  '/PRODUCTION_DEPLOYMENT_GUIDE.md',
  '/BUSINESS_AND_SOFTWARE_GUIDE.md',
  '/APK_BUILD_AND_DISTRIBUTION_GUIDE.md'
]);

app.use((req, res, next) => {
  const lowerPath = decodeURIComponent(req.path || '').toLowerCase();
  if (req.path === ADMIN_PORTAL_PATH || req.path === ADMIN_PORTAL_PATH + '/') return next();
  if (
    BLOCKED_EXACT_PATHS.has(lowerPath) ||
    lowerPath.startsWith('/private') ||
    lowerPath.startsWith('/api-keys') ||
    lowerPath.includes('/.env') ||
    lowerPath.includes('/.git') ||
    lowerPath.endsWith('.bak') ||
    lowerPath.endsWith('.bak_rh') ||
    lowerPath.endsWith('.env')
  ) {
    return res.status(404).send('Not Found');
  }
  next();
});

app.use(express.static(path.join(__dirname)));
app.use('/restaurant images', express.static(path.join(__dirname, 'restaurant images')));
app.use('/restaurant%20images', express.static(path.join(__dirname, 'restaurant images')));

// Explicit Page Routes
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/captain', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'captain.html'));
});
app.get('/restaurant', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'restaurant.html'));
});
app.get('/privacy', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'privacy.html'));
});
app.get('/install', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'install.html'));
});
app.get('/install.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'install.html'));
});
app.get('/.well-known/assetlinks.json', (req, res) => {
  const pkg = (process.env.ANDROID_PACKAGE_NAME || 'in.eat.kodad').trim();
  const rawPrints = (process.env.ANDROID_SHA256_FINGERPRINTS || '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (rawPrints.length === 0) {
    return res.json([]);
  }
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: pkg,
      sha256_cert_fingerprints: rawPrints
    }
  }]);
});

// Explicit Static Asset Routes
app.get('/data.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.type('application/javascript').sendFile(path.join(__dirname, 'data.js'));
});
app.get('/realtime-sync.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.type('application/javascript').sendFile(path.join(__dirname, 'realtime-sync.js'));
});
app.get('/qr-engine.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.type('application/javascript').sendFile(path.join(__dirname, 'qr-engine.js'));
});
app.get('/manifest.json', (req, res) => {
  res.type('application/json').sendFile(path.join(__dirname, 'manifest.json'));
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.type('application/javascript').sendFile(path.join(__dirname, 'sw.js'));
});
app.get('/icon.svg', (req, res) => {
  res.type('image/svg+xml').sendFile(path.join(__dirname, 'icon.svg'));
});
app.get('/icon-192.png', (req, res) => {
  res.type('image/png').sendFile(path.join(__dirname, 'icon-192.png'));
});
app.get('/icon-512.png', (req, res) => {
  res.type('image/png').sendFile(path.join(__dirname, 'icon-512.png'));
});
app.get('/eat-in-install-qr.png', (req, res) => {
  res.type('image/png').sendFile(path.join(__dirname, 'eat-in-install-qr.png'));
});
app.get('/eat-in-qr-poster.png', (req, res) => {
  res.type('image/png').sendFile(path.join(__dirname, 'eat-in-qr-poster.png'));
});
app.get('/upi-gpay-qr.jpg', (req, res) => {
  res.type('image/jpeg').sendFile(path.join(__dirname, 'upi-gpay-qr.jpg'));
});
app.get('/upi-phonepe-qr.jpg', (req, res) => {
  res.type('image/jpeg').sendFile(path.join(__dirname, 'upi-phonepe-qr.jpg'));
});
app.get('/rajahamsa-store.webp', (req, res) => {
  res.type('image/webp').sendFile(path.join(__dirname, 'rajahamsa-store.webp'));
});

// ================= LOCAL PERSISTENT DB HELPER =================
function createEmptyDB() {
  return {
    orders: [],
    customers: [],
    captains: [],
    restaurants: [],
    products: [],
    images: {},
    deletedProductIds: [],
    deletedRestaurantIds: [],
    restaurantStatus: {},
    config: {}
  };
}

function readLocalDB() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const initial = createEmptyDB();
      fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
      return initial;
    }
    const content = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(content);
    const empty = createEmptyDB();
    return {
      ...empty,
      ...parsed,
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
      customers: Array.isArray(parsed.customers) ? parsed.customers : [],
      captains: Array.isArray(parsed.captains) ? parsed.captains : [],
      restaurants: Array.isArray(parsed.restaurants) ? parsed.restaurants : [],
      products: Array.isArray(parsed.products) ? parsed.products : [],
      images: parsed.images && typeof parsed.images === 'object' ? parsed.images : {},
      deletedProductIds: Array.isArray(parsed.deletedProductIds) ? parsed.deletedProductIds : [],
      deletedRestaurantIds: Array.isArray(parsed.deletedRestaurantIds) ? parsed.deletedRestaurantIds : [],
      restaurantStatus: parsed.restaurantStatus && typeof parsed.restaurantStatus === 'object' ? parsed.restaurantStatus : {},
      config: parsed.config && typeof parsed.config === 'object' ? parsed.config : {}
    };
  } catch (err) {
    console.error('[DB] Error reading local file DB:', err);
    return createEmptyDB();
  }
}

function writeLocalDB(data) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('[DB] Error saving to local file DB:', err);
  }
}

// ================= MONGODB MONGOOSE SCHEMAS =================
const OrderSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  deliveryOtp: { type: String },
  createdAt: { type: String, default: () => new Date().toISOString() },
  timeFormatted: { type: String },
  status: { type: String, default: 'PLACED' },
  customer: {
    name: String,
    phone: String,
    address: String,
    landmark: String,
    lat: Number,
    lng: Number
  },
  restaurant: {
    id: String,
    name: String
  },
  items: Array,
  subtotal: Number,
  deliveryFee: Number,
  packagingFee: Number,
  discount: Number,
  couponCode: String,
  total: Number,
  paymentMethod: String,
  paymentStatus: String,
  paymentId: String,
  notes: String,
  captain: Object,
  declinedCaptains: Array,
  history: Array
}, { timestamps: true, strict: false });

const OrderModel = mongoose.model('Order', OrderSchema);

const RestaurantSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  name: String,
  category: String,
  location: String,
  phone: String,
  ownerName: String,
  partnerPin: String,
  cuisine: String,
  timings: String,
  rating: Number,
  deliveryTime: String,
  distance: String,
  badge: String,
  isVeg: Boolean,
  isOpen: Boolean,
  image: String,
  lat: Number,
  lng: Number,
  updatedAt: Number
}, { timestamps: true, strict: false });

const RestaurantModel = mongoose.model('Restaurant', RestaurantSchema);

const ProductSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  restId: String,
  restName: String,
  category: String,
  name: String,
  price: Number,
  originalPrice: Number,
  isVeg: Boolean,
  rating: Number,
  isFrequentlyOrdered: Boolean,
  description: String,
  badge: String,
  inStock: Boolean,
  image: String,
  updatedAt: Number
}, { timestamps: true, strict: false });

const ProductModel = mongoose.model('Product', ProductSchema);

const ImageSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  mimeType: { type: String, required: true },
  data: { type: String, required: true },
  size: Number,
  updatedAt: { type: Number, default: () => Date.now() }
}, { timestamps: true });

const ImageModel = mongoose.model('Image', ImageSchema);

const AppConfigSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed },
  updatedAt: { type: Number, default: () => Date.now() }
}, { timestamps: true });

const AppConfigModel = mongoose.model('AppConfig', AppConfigSchema);

const CaptainSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  name: String,
  phone: String,
  vehicle: String,
  partnerPin: String,
  rating: Number,
  ordersCompleted: Number,
  earningsTotal: Number,
  isOnDuty: Boolean,
  lat: Number,
  lng: Number,
  registeredAt: String,
  updatedAt: Number
}, { timestamps: true, strict: false });

const CaptainModel = mongoose.model('Captain', CaptainSchema);

const CustomerSchema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true },
  name: String,
  email: String,
  address: String,
  landmark: String,
  orderCount: Number,
  totalSpent: Number,
  lastActive: String
}, { timestamps: true, strict: false });

const CustomerModel = mongoose.model('Customer', CustomerSchema);

// Helper to get/set AppConfig in MongoDB + localDB seamlessly
async function getConfigValue(key, fallbackVal) {
  const db = readLocalDB();
  let val = db.config && db.config[key] !== undefined ? db.config[key] : undefined;
  if (isMongoConnected) {
    try {
      const doc = await AppConfigModel.findOne({ key }).lean();
      if (doc && doc.value !== undefined) {
        val = doc.value;
      }
    } catch (e) {}
  }
  return val !== undefined ? val : fallbackVal;
}

async function setConfigValue(key, value) {
  const updatedAt = Date.now();
  const db = readLocalDB();
  if (!db.config) db.config = {};
  db.config[key] = value;
  writeLocalDB(db);

  if (isMongoConnected) {
    try {
      await AppConfigModel.findOneAndUpdate(
        { key },
        { key, value, updatedAt },
        { upsert: true, new: true }
      );
    } catch (e) {
      console.warn(`[AppConfig] Mongo save warning (${key}):`, e.message);
    }
  }
  return value;
}

async function getAllRestaurantsMerged() {
  const db = readLocalDB();
  let overrides = db.restaurants || [];
  let deletedRestIds = await getConfigValue('deletedRestaurantIds', db.deletedRestaurantIds || []);
  let statusMap = await getConfigValue('restaurantStatus', db.restaurantStatus || {});

  if (isMongoConnected) {
    try {
      const docs = await RestaurantModel.find({}).lean();
      if (docs && docs.length > 0) overrides = docs;
    } catch (e) {}
  }

  const delSet = new Set(Array.isArray(deletedRestIds) ? deletedRestIds : []);
  const map = new Map();
  (BASE_CATALOG.restaurants || []).forEach(r => {
    if (!delSet.has(r.id)) map.set(r.id, { ...r });
  });
  overrides.forEach(r => {
    if (r && r.id && !delSet.has(r.id)) {
      map.set(r.id, { ...(map.get(r.id) || {}), ...r });
    }
  });
  return Array.from(map.values()).map(r => ({
    ...r,
    isOpen: statusMap[r.id] !== undefined ? !!statusMap[r.id] : (r.isOpen !== false)
  }));
}

async function getAllProductsMerged() {
  const db = readLocalDB();
  let overrides = db.products || [];
  let deletedProdIds = await getConfigValue('deletedProductIds', db.deletedProductIds || []);

  if (isMongoConnected) {
    try {
      const docs = await ProductModel.find({}).lean();
      if (docs && docs.length > 0) overrides = docs;
    } catch (e) {}
  }

  const delSet = new Set(Array.isArray(deletedProdIds) ? deletedProdIds : []);
  const map = new Map();
  (BASE_CATALOG.products || []).forEach(p => {
    if (!delSet.has(p.id)) map.set(p.id, { ...p });
  });
  overrides.forEach(p => {
    if (p && p.id && !delSet.has(p.id)) {
      map.set(p.id, { ...(map.get(p.id) || {}), ...p });
    }
  });
  return Array.from(map.values());
}

async function getAllCaptainsMerged() {
  const db = readLocalDB();
  let list = db.captains || [];
  if (isMongoConnected) {
    try {
      const docs = await CaptainModel.find({}).lean();
      if (docs && docs.length > 0) list = docs;
    } catch (e) {}
  }
  return list;
}

// ================= CORE STATUS & HEALTH ROUTES =================
app.get('/api', (req, res) => {
  res.json({
    status: 'ONLINE',
    service: 'Eat.in Realtime Cloud API v5',
    database: isMongoConnected ? 'MongoDB Atlas' : 'Local Persistent Storage (database.json)'
  });
});

app.all('/api/index.js', (req, res, next) => {
  const matched = req.headers['x-matched-path'] || req.headers['x-vercel-matched-path'];
  if (matched && matched !== '/api/index.js') {
    req.url = matched;
    return app._router.handle(req, res, next);
  }
  res.json({
    status: 'ONLINE',
    service: 'Eat.in API',
    database: isMongoConnected ? 'MongoDB Atlas' : 'Local Persistent Storage (database.json)'
  });
});

app.get('/api/health', (req, res) => {
  const uptimeSec = Math.floor((Date.now() - serverStartTime) / 1000);
  const mem = process.memoryUsage();
  res.json({
    status: 'ONLINE',
    service: 'Eat.in Production Engine (Kodad)',
    uptimeSeconds: uptimeSec,
    uptimeFormatted: `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`,
    activeSockets: io.engine.clientsCount || 0,
    database: isMongoConnected ? 'MongoDB Atlas (Connected)' : 'Local File Persistence (database.json)',
    memoryMB: Math.round(mem.rss / (1024 * 1024)),
    environment: process.env.NODE_ENV || 'production',
    time: new Date().toISOString()
  });
});

// ================= ADMIN AUTH & SECURITY ENDPOINTS =================
const otpStore = {};
let lastSmsDiagnostics = null;

app.post('/api/admin/login', (req, res) => {
  const ip = getClientIp(req);
  const rate = checkRateLimit(`admin_fail_${ip}`, 10, 15 * 60 * 1000);
  if (!rate.allowed) {
    return res.status(429).json({
      success: false,
      message: `Too many login attempts. Locked for ${rate.retryAfter} seconds.`
    });
  }

  const cleanPhone = cleanPhoneNumber(req.body?.phone);
  const passcode = String(req.body?.passcode || '');

  const isPhoneValid = ADMIN_PHONES.includes(cleanPhone);
  const isPassValid = timingSafeCompare(passcode, ADMIN_PASSCODE);

  if (!isPhoneValid || !isPassValid) {
    console.warn(`[Security Alert] Failed Admin login attempt from IP ${ip} (phone: ${cleanPhone || 'empty'})`);
    return res.status(401).json({
      success: false,
      message: 'Access Denied! Invalid Owner Mobile Number or Security Passcode.'
    });
  }

  // Clear fail counter on clean login
  rateLimitMap.delete(`admin_fail_${ip}`);

  const adminUser = {
    role: 'admin',
    phone: cleanPhone,
    name: `Admin (${cleanPhone.slice(-4)})`
  };
  const token = signToken(adminUser, ADMIN_SESSION_TTL_MS);
  console.log(`[Admin Auth] ✅ Owner ${cleanPhone} authenticated securely from ${ip}`);
  res.json({ success: true, token, admin: adminUser });
});

app.get('/api/admin/verify-session', requireAdmin, (req, res) => {
  res.json({ success: true, admin: req.authUser });
});

app.get('/api/admin/security-status', requireAdmin, (req, res) => {
  const now = Date.now();
  const activeOtps = Object.entries(otpStore)
    .filter(([, v]) => v && v.expiresAt > now)
    .map(([phone, v]) => ({
      phone,
      code: v.code,
      expiresInSec: Math.max(0, Math.round((v.expiresAt - now) / 1000))
    }));

  const activeSmsRoute = (process.env.FAST2SMS_ROUTE || ((process.env.FAST2SMS_TEMPLATE_ID && process.env.FAST2SMS_SENDER_ID) ? 'dlt' : 'q')).toLowerCase().trim();

  res.json({
    success: true,
    fast2smsConfigured: !!process.env.FAST2SMS_API_KEY,
    fast2smsRoute: activeSmsRoute,
    lastSmsDiagnostics,
    twilioConfigured: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER),
    razorpayConfigured: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && !process.env.RAZORPAY_KEY_ID.includes('test_eatin')),
    mongoConnected: isMongoConnected,
    adminPortalPath: ADMIN_PORTAL_PATH,
    activeOtps
  });
});

app.get('/api/admin/export-backup', requireAdmin, async (req, res) => {
  try {
    const db = readLocalDB();
    const restaurants = await getAllRestaurantsMerged();
    const products = await getAllProductsMerged();
    const captains = await getAllCaptainsMerged();
    const townSettings = await getConfigValue('townSettings', DEFAULT_TOWN_SETTINGS);
    const banners = await getConfigValue('banners', BASE_CATALOG.banners || []);
    const cravingsShowcase = await getConfigValue('cravingsShowcase', BASE_CATALOG.cravingsShowcase || []);
    const categories = await getConfigValue('categories', BASE_CATALOG.categories || []);
    const landmarks = await getConfigValue('landmarks', BASE_CATALOG.landmarks || []);
    const coupons = await getConfigValue('coupons', BASE_CATALOG.coupons || []);
    const deletedProductIds = await getConfigValue('deletedProductIds', db.deletedProductIds || []);
    const deletedRestaurantIds = await getConfigValue('deletedRestaurantIds', db.deletedRestaurantIds || []);
    const restaurantStatus = await getConfigValue('restaurantStatus', db.restaurantStatus || {});

    let orders = db.orders || [];
    let customers = db.customers || [];
    if (isMongoConnected) {
      try {
        orders = await OrderModel.find({}).lean();
        customers = await CustomerModel.find({}).lean();
      } catch (e) {}
    }

    res.json({
      success: true,
      exportedAt: new Date().toISOString(),
      restaurants,
      products,
      deletedProductIds,
      deletedRestaurantIds,
      restaurantStatus,
      townSettings,
      banners,
      cravingsShowcase,
      categories,
      landmarks,
      coupons,
      captains,
      customers,
      orders
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/import-backup', requireAdmin, async (req, res) => {
  try {
    const backup = req.body;
    if (!backup || (!Array.isArray(backup.restaurants) && !Array.isArray(backup.products))) {
      return res.status(400).json({ success: false, message: 'Invalid backup JSON structure.' });
    }

    const db = readLocalDB();
    if (Array.isArray(backup.restaurants)) {
      db.restaurants = backup.restaurants;
      if (isMongoConnected) {
        for (const r of backup.restaurants) {
          if (r && r.id) await RestaurantModel.findOneAndUpdate({ id: r.id }, r, { upsert: true });
        }
      }
    }
    if (Array.isArray(backup.products)) {
      db.products = backup.products;
      if (isMongoConnected) {
        for (const p of backup.products) {
          if (p && p.id) await ProductModel.findOneAndUpdate({ id: p.id }, p, { upsert: true });
        }
      }
    }
    if (Array.isArray(backup.captains)) {
      db.captains = backup.captains;
      if (isMongoConnected) {
        for (const c of backup.captains) {
          if (c && c.id) await CaptainModel.findOneAndUpdate({ id: c.id }, c, { upsert: true });
        }
      }
    }
    writeLocalDB(db);

    if (backup.townSettings) await setConfigValue('townSettings', backup.townSettings);
    if (Array.isArray(backup.banners)) await setConfigValue('banners', backup.banners);
    if (Array.isArray(backup.cravingsShowcase)) await setConfigValue('cravingsShowcase', backup.cravingsShowcase);
    if (Array.isArray(backup.categories)) await setConfigValue('categories', backup.categories);
    if (Array.isArray(backup.landmarks)) await setConfigValue('landmarks', backup.landmarks);
    if (Array.isArray(backup.coupons)) await setConfigValue('coupons', backup.coupons);
    if (Array.isArray(backup.deletedProductIds)) await setConfigValue('deletedProductIds', backup.deletedProductIds);
    if (Array.isArray(backup.deletedRestaurantIds)) await setConfigValue('deletedRestaurantIds', backup.deletedRestaurantIds);
    if (backup.restaurantStatus) await setConfigValue('restaurantStatus', backup.restaurantStatus);

    io.emit('CONFIG_UPDATED', { type: 'full_restore', timestamp: Date.now() });
    res.json({ success: true, message: 'Backup restored & broadcasted across all devices.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= CLOUD IMAGE UPLOAD & MEDIA SERVING =================
app.post('/api/upload-image', requireAuth(['admin', 'restaurant']), async (req, res) => {
  try {
    const { dataUrl, customId } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string') {
      return res.status(400).json({ success: false, message: 'Image dataUrl is required.' });
    }
    const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) {
      return res.status(400).json({ success: false, message: 'Invalid image format. Only JPEG, PNG, WebP, or GIF supported.' });
    }
    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const base64Data = match[2];
    const approxBytes = Math.floor((base64Data.length * 3) / 4);
    if (approxBytes > 3 * 1024 * 1024) {
      return res.status(413).json({ success: false, message: 'Image exceeds 3 MB limit after compression.' });
    }

    const id = customId ? String(customId).replace(/[^a-zA-Z0-9_-]/g, '') : `img_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const updatedAt = Date.now();

    if (isMongoConnected) {
      await ImageModel.findOneAndUpdate(
        { id },
        { id, mimeType, data: base64Data, size: approxBytes, updatedAt },
        { upsert: true, new: true }
      );
    }
    const db = readLocalDB();
    if (!db.images) db.images = {};
    db.images[id] = { mimeType, data: base64Data, size: approxBytes, updatedAt };
    writeLocalDB(db);

    const url = `/api/images/${id}`;
    console.log(`[Cloud Media] Saved image ${id} (${Math.round(approxBytes / 1024)} KB)`);
    res.json({ success: true, id, url, size: approxBytes });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/images/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) return res.status(400).send('Invalid image id');

    let imgRecord = null;
    if (isMongoConnected) {
      try {
        imgRecord = await ImageModel.findOne({ id }).lean();
      } catch (e) {}
    }
    if (!imgRecord) {
      const db = readLocalDB();
      imgRecord = db.images && db.images[id] ? db.images[id] : null;
    }
    if (!imgRecord || !imgRecord.data) {
      return res.status(404).send('Image not found');
    }

    const buf = Buffer.from(imgRecord.data, 'base64');
    res.setHeader('Content-Type', imgRecord.mimeType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(buf);
  } catch (err) {
    res.status(500).send('Image load error');
  }
});

// ================= REALTIME CATALOG, IMAGES & CONFIG SYNC =================
app.get('/api/catalog-sync', async (req, res) => {
  try {
    const authUser = getAuthUser(req);

    const db = readLocalDB();
    let restaurants = [];
    let products = [];

    if (isMongoConnected) {
      try {
        restaurants = await RestaurantModel.find({}).lean();
        products = await ProductModel.find({}).lean();
      } catch (e) {
        restaurants = db.restaurants || [];
        products = db.products || [];
      }
    } else {
      restaurants = db.restaurants || [];
      products = db.products || [];
    }

    const deletedProductIds = await getConfigValue('deletedProductIds', db.deletedProductIds || []);
    const deletedRestaurantIds = await getConfigValue('deletedRestaurantIds', db.deletedRestaurantIds || []);
    const restaurantStatus = await getConfigValue('restaurantStatus', db.restaurantStatus || {});
    const townSettings = await getConfigValue('townSettings', DEFAULT_TOWN_SETTINGS);
    const banners = await getConfigValue('banners', null);
    const cravingsShowcase = await getConfigValue('cravingsShowcase', null);
    const categories = await getConfigValue('categories', null);
    const landmarks = await getConfigValue('landmarks', null);
    const coupons = await getConfigValue('coupons', null);

    const outRestaurants = (restaurants || []).map(r => sanitizeRestaurantForRole(r, authUser));

    res.json({
      success: true,
      restaurants: outRestaurants,
      products: products || [],
      deletedProductIds: Array.isArray(deletedProductIds) ? deletedProductIds : [],
      deletedRestaurantIds: Array.isArray(deletedRestaurantIds) ? deletedRestaurantIds : [],
      restaurantStatus: restaurantStatus || {},
      townSettings,
      banners,
      cravingsShowcase,
      categories,
      landmarks,
      coupons,
      timestamp: Date.now()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/catalog-config', requireAdmin, async (req, res) => {
  try {
    const { key, value } = req.body || {};
    const allowedKeys = new Set(['townSettings', 'banners', 'cravingsShowcase', 'categories', 'landmarks', 'coupons']);
    if (!allowedKeys.has(key)) {
      return res.status(400).json({ success: false, message: 'Invalid catalog configuration key.' });
    }
    const savedVal = await setConfigValue(key, value);
    io.emit('CONFIG_UPDATED', { key, value: savedVal, timestamp: Date.now() });
    console.log(`[Realtime Config] Updated & broadcasted ${key}`);
    res.json({ success: true, key, value: savedVal });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= RESTAURANTS API =================
app.get('/api/restaurants', async (req, res) => {
  try {
    const authUser = getAuthUser(req);
    const list = await getAllRestaurantsMerged();
    const out = list.map(r => sanitizeRestaurantForRole(r, authUser));
    res.json({ success: true, count: out.length, data: out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/restaurants', requireAuth(['admin', 'restaurant']), async (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || !incoming.id) {
      return res.status(400).json({ success: false, message: 'Valid restaurant object with id required' });
    }

    if (req.authUser.role === 'restaurant' && req.authUser.restId !== incoming.id) {
      return res.status(403).json({ success: false, message: 'You can only update your own restaurant.' });
    }

    const updatedAt = Date.now();
    const rest = { ...incoming, updatedAt };
    delete rest.allowMultiBranch;
    if (rest.phone) rest.phone = cleanPhoneNumber(rest.phone);

    const merged = await getAllRestaurantsMerged();
    const existing = merged.find(r => r.id === incoming.id) || {};

    // Enforce unique Owner Mobile Number per Kitchen so separate owners can never collide
    if (req.authUser.role === 'admin' && rest.phone && rest.phone.length === 10 && !ADMIN_PHONES.includes(rest.phone) && !incoming.allowMultiBranch) {
      const conflict = merged.find(r => r.id !== rest.id && cleanPhoneNumber(r.phone) === rest.phone);
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Mobile +91 ${rest.phone} is already assigned to "${conflict.name}" (${conflict.id}). Use a unique mobile number per kitchen owner.`
        });
      }
    }

    // If Kitchen token (not admin), only allow safe operational fields (preserve Admin-assigned ID, phone & PIN)
    if (req.authUser.role === 'restaurant') {
      rest.name = existing.name || rest.name;
      rest.phone = existing.phone || rest.phone;
      rest.partnerPin = existing.partnerPin;
    } else if (!rest.partnerPin && existing.partnerPin && incoming.partnerPin === undefined) {
      rest.partnerPin = existing.partnerPin;
    }

    // Clear from deletedRestaurantIds if re-saved
    const db = readLocalDB();
    if (!db.restaurants) db.restaurants = [];
    const idx = db.restaurants.findIndex(r => r.id === rest.id);
    if (idx >= 0) db.restaurants[idx] = { ...db.restaurants[idx], ...rest };
    else db.restaurants.push(rest);

    let delRest = await getConfigValue('deletedRestaurantIds', db.deletedRestaurantIds || []);
    delRest = (Array.isArray(delRest) ? delRest : []).filter(x => x !== rest.id);
    db.deletedRestaurantIds = delRest;

    if (rest.isOpen !== undefined) {
      if (!db.restaurantStatus) db.restaurantStatus = {};
      db.restaurantStatus[rest.id] = !!rest.isOpen;
    }
    writeLocalDB(db);

    if (rest.isOpen !== undefined) {
      const currentStatusMap = await getConfigValue('restaurantStatus', db.restaurantStatus || {});
      currentStatusMap[rest.id] = !!rest.isOpen;
      await setConfigValue('restaurantStatus', currentStatusMap);
    }
    await setConfigValue('deletedRestaurantIds', delRest);

    if (isMongoConnected) {
      try {
        await RestaurantModel.findOneAndUpdate({ id: rest.id }, rest, { upsert: true, new: true });
      } catch (e) {
        console.warn('[DB] MongoDB restaurant save warning:', e.message);
      }
    }

    const sanitized = sanitizeRestaurantForPublic(rest);
    io.emit('RESTAURANT_SAVED', sanitized);
    io.to('role:admin').to('role:captain').to(`rest:${rest.id}`).emit('RESTAURANT_SAVED', rest);

    console.log(`[Realtime Catalog] Restaurant saved & broadcasted: ${rest.name} (${rest.id})`);
    res.json({ success: true, data: rest });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/restaurants/:id/status', requireAuth(['admin', 'restaurant']), async (req, res) => {
  try {
    const { id } = req.params;
    if (req.authUser.role === 'restaurant' && req.authUser.restId !== id) {
      return res.status(403).json({ success: false, message: 'Cannot change status for another restaurant.' });
    }
    const isOpen = !!req.body?.isOpen;
    const updatedAt = Date.now();

    const db = readLocalDB();
    if (!db.restaurantStatus) db.restaurantStatus = {};
    db.restaurantStatus[id] = isOpen;
    if (db.restaurants) {
      const r = db.restaurants.find(x => x.id === id);
      if (r) {
        r.isOpen = isOpen;
        r.updatedAt = updatedAt;
      }
    }
    writeLocalDB(db);

    const statusMap = await getConfigValue('restaurantStatus', db.restaurantStatus || {});
    statusMap[id] = isOpen;
    await setConfigValue('restaurantStatus', statusMap);

    if (isMongoConnected) {
      try {
        await RestaurantModel.findOneAndUpdate({ id }, { isOpen, updatedAt });
      } catch (e) {}
    }

    io.emit('RESTAURANT_STATUS_CHANGED', { restId: id, isOpen, updatedAt });
    res.json({ success: true, restId: id, isOpen });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/restaurants/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const db = readLocalDB();
    db.restaurants = (db.restaurants || []).filter(r => r.id !== id);
    let delRest = await getConfigValue('deletedRestaurantIds', db.deletedRestaurantIds || []);
    delRest = Array.isArray(delRest) ? delRest : [];
    if (!delRest.includes(id)) delRest.push(id);
    db.deletedRestaurantIds = delRest;
    writeLocalDB(db);

    await setConfigValue('deletedRestaurantIds', delRest);

    if (isMongoConnected) {
      try {
        await RestaurantModel.deleteOne({ id });
      } catch (e) {}
    }
    io.emit('RESTAURANT_DELETED', { id });
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ================= PRODUCTS & DISHES API =================
app.get('/api/products', async (req, res) => {
  try {
    const list = await getAllProductsMerged();
    res.json({ success: true, count: list.length, data: list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/products', requireAuth(['admin', 'restaurant']), async (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || !incoming.id) {
      return res.status(400).json({ success: false, message: 'Valid product object with id required' });
    }

    if (req.authUser.role === 'restaurant' && req.authUser.restId !== incoming.restId) {
      return res.status(403).json({ success: false, message: 'Cannot edit dishes belonging to another restaurant.' });
    }

    const updatedAt = Date.now();
    let prod = { ...incoming, updatedAt };

    // Kitchen partner can only toggle inStock on existing dish unless Admin
    if (req.authUser.role === 'restaurant') {
      const existingAll = await getAllProductsMerged();
      const existing = existingAll.find(p => p.id === incoming.id);
      if (!existing || existing.restId !== req.authUser.restId) {
        return res.status(403).json({ success: false, message: 'Kitchen partners can only toggle stock on their own items.' });
      }
      prod = { ...existing, inStock: incoming.inStock !== false, updatedAt };
    }

    const db = readLocalDB();
    if (!db.products) db.products = [];
    let delProd = await getConfigValue('deletedProductIds', db.deletedProductIds || []);
    delProd = (Array.isArray(delProd) ? delProd : []).filter(x => x !== prod.id);
    db.deletedProductIds = delProd;

    const idx = db.products.findIndex(p => p.id === prod.id);
    if (idx >= 0) db.products[idx] = { ...db.products[idx], ...prod };
    else db.products.push(prod);
    writeLocalDB(db);

    await setConfigValue('deletedProductIds', delProd);

    if (isMongoConnected) {
      try {
        await ProductModel.findOneAndUpdate({ id: prod.id }, prod, { upsert: true, new: true });
      } catch (e) {
        console.warn('[DB] MongoDB product save warning:', e.message);
      }
    }

    io.emit('PRODUCT_SAVED', prod);
    console.log(`[Realtime Catalog] Product saved & broadcasted: ${prod.name} (₹${prod.price})`);
    res.json({ success: true, data: prod });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/products/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const db = readLocalDB();
    db.products = (db.products || []).filter(p => p.id !== id);
    let delProd = await getConfigValue('deletedProductIds', db.deletedProductIds || []);
    delProd = Array.isArray(delProd) ? delProd : [];
    if (!delProd.includes(id)) delProd.push(id);
    db.deletedProductIds = delProd;
    writeLocalDB(db);

    await setConfigValue('deletedProductIds', delProd);

    if (isMongoConnected) {
      try {
        await ProductModel.deleteOne({ id });
      } catch (e) {}
    }

    io.emit('PRODUCT_DELETED', { id });
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/products/bulk-delete', requireAdmin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (ids.length === 0) return res.status(400).json({ success: false, message: 'No dish IDs supplied' });

    const idSet = new Set(ids);
    const db = readLocalDB();
    db.products = (db.products || []).filter(p => !idSet.has(p.id));
    let delProd = await getConfigValue('deletedProductIds', db.deletedProductIds || []);
    const delSet = new Set(Array.isArray(delProd) ? delProd : []);
    ids.forEach(id => delSet.add(id));
    const nextDeleted = Array.from(delSet);
    db.deletedProductIds = nextDeleted;
    writeLocalDB(db);

    await setConfigValue('deletedProductIds', nextDeleted);

    if (isMongoConnected) {
      try {
        await ProductModel.deleteMany({ id: { $in: ids } });
      } catch (e) {}
    }

    io.emit('PRODUCTS_DELETED', { ids });
    res.json({ success: true, count: ids.length, ids });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ================= CAPTAINS FLEET API (SECURED) =================
app.get('/api/captains', requireAuth(['admin', 'captain']), async (req, res) => {
  try {
    const list = await getAllCaptainsMerged();
    const out = req.authUser.role === 'admin'
      ? list
      : list.filter(c => c.id === req.authUser.captainId).map(c => {
          const own = { ...c };
          delete own.partnerPin;
          return own;
        });
    res.json({ success: true, count: out.length, data: out });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/captains', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const cleanPhone = cleanPhoneNumber(body.phone);
    if (cleanPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit rider mobile required.' });
    }
    const list = await getAllCaptainsMerged();
    if (body.id) {
      const phoneConflict = list.find(c => c.id !== body.id && cleanPhoneNumber(c.phone) === cleanPhone);
      if (phoneConflict) {
        return res.status(409).json({
          success: false,
          message: `Mobile +91 ${cleanPhone} is already assigned to Captain "${phoneConflict.name}" (${phoneConflict.id}).`
        });
      }
    }
    let cap = list.find(c => (body.id && c.id === body.id) || c.phone === cleanPhone);
    const updatedAt = Date.now();

    if (!cap) {
      let nextNum = 1001;
      const existingNums = list.map(c => parseInt((c.id || '').replace(/\D/g, ''), 10)).filter(n => !isNaN(n) && n >= 1000);
      if (existingNums.length > 0) nextNum = Math.max(...existingNums) + 1;
      cap = {
        id: body.id || ('CAP-' + nextNum),
        name: sanitizeText(body.name, 80) || `Captain ${nextNum}`,
        phone: cleanPhone,
        vehicle: sanitizeText(body.vehicle, 80) || 'Hero Splendor (Kodad)',
        partnerPin: body.partnerPin ? String(body.partnerPin).trim() : '',
        rating: 5.0,
        ordersCompleted: Number(body.ordersCompleted) || 0,
        earningsTotal: Number(body.earningsTotal) || 0,
        isOnDuty: body.isOnDuty !== false,
        registeredAt: new Date().toISOString(),
        updatedAt
      };
      list.push(cap);
    } else {
      cap = {
        ...cap,
        name: body.name ? sanitizeText(body.name, 80) : cap.name,
        phone: cleanPhone,
        vehicle: body.vehicle ? sanitizeText(body.vehicle, 80) : cap.vehicle,
        partnerPin: body.partnerPin !== undefined ? String(body.partnerPin).trim() : cap.partnerPin,
        isOnDuty: body.isOnDuty !== undefined ? !!body.isOnDuty : cap.isOnDuty,
        updatedAt
      };
      const idx = list.findIndex(c => c.id === cap.id);
      list[idx] = cap;
    }

    const db = readLocalDB();
    db.captains = list;
    writeLocalDB(db);
    if (isMongoConnected) {
      try {
        await CaptainModel.findOneAndUpdate({ id: cap.id }, cap, { upsert: true, new: true });
      } catch (e) {}
    }

    io.to('role:admin').to('role:captain').emit('CAPTAINS_UPDATED', list);
    res.json({ success: true, data: cap });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.patch('/api/captains/:id', requireAuth(['admin', 'captain']), async (req, res) => {
  try {
    const { id } = req.params;
    if (req.authUser.role === 'captain' && req.authUser.captainId !== id) {
      return res.status(403).json({ success: false, message: 'Cannot modify another captain profile.' });
    }
    const list = await getAllCaptainsMerged();
    const idx = list.findIndex(c => c.id === id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Captain not found' });

    const cap = { ...list[idx], updatedAt: Date.now() };
    if (req.body.isOnDuty !== undefined) cap.isOnDuty = !!req.body.isOnDuty;
    if (req.body.lat !== undefined) cap.lat = Number(req.body.lat);
    if (req.body.lng !== undefined) cap.lng = Number(req.body.lng);
    if (req.authUser.role === 'admin') {
      if (req.body.name) cap.name = sanitizeText(req.body.name, 80);
      if (req.body.vehicle) cap.vehicle = sanitizeText(req.body.vehicle, 80);
      if (req.body.phone) cap.phone = cleanPhoneNumber(req.body.phone);
      if (req.body.partnerPin !== undefined) cap.partnerPin = String(req.body.partnerPin).trim();
    }

    list[idx] = cap;
    const db = readLocalDB();
    db.captains = list;
    writeLocalDB(db);
    if (isMongoConnected) {
      try {
        await CaptainModel.findOneAndUpdate({ id }, cap, { upsert: true });
      } catch (e) {}
    }
    io.to('role:admin').to('role:captain').emit('CAPTAINS_UPDATED', list);
    res.json({ success: true, data: cap });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/captains/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let list = await getAllCaptainsMerged();
    list = list.filter(c => c.id !== id);
    const db = readLocalDB();
    db.captains = list;
    writeLocalDB(db);
    if (isMongoConnected) {
      try {
        await CaptainModel.deleteOne({ id });
      } catch (e) {}
    }
    io.to('role:admin').to('role:captain').emit('CAPTAINS_UPDATED', list);
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= CUSTOMERS CRM API (ADMIN ONLY) =================
app.get('/api/customers', requireAdmin, async (req, res) => {
  try {
    const db = readLocalDB();
    const byPhone = new Map();
    (db.customers || []).forEach(c => {
      const ph = cleanPhoneNumber(c.phone);
      if (ph) byPhone.set(ph, { ...c, phone: ph });
    });
    if (isMongoConnected) {
      const custs = await CustomerModel.find({}).sort({ updatedAt: -1 }).lean();
      custs.forEach(c => {
        const ph = cleanPhoneNumber(c.phone);
        if (ph) byPhone.set(ph, { ...c, phone: ph });
      });
    }
    const merged = Array.from(byPhone.values());
    res.json({ success: true, count: merged.length, data: merged });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= SECURED ORDERS API (PRICE VERIFIED + ROLE SCOPED) =================
app.get('/api/orders', requireAuth(['admin', 'restaurant', 'captain', 'customer']), async (req, res) => {
  try {
    let orders = [];
    if (isMongoConnected) {
      try {
        orders = await OrderModel.find().sort({ createdAt: -1 }).lean();
      } catch (e) {
        orders = readLocalDB().orders;
      }
    } else {
      orders = readLocalDB().orders;
    }

    const user = req.authUser;
    let scoped = orders;

    if (user.role === 'customer') {
      const userPhone = cleanPhoneNumber(user.phone);
      scoped = orders.filter(o => cleanPhoneNumber(o.customer?.phone) === userPhone);
    } else if (user.role === 'restaurant') {
      scoped = orders.filter(o => (o.restaurant && o.restaurant.id) === user.restId);
    } else if (user.role === 'captain') {
      scoped = orders.filter(o =>
        (o.captain && o.captain.id === user.captainId) ||
        (!o.captain && ['PLACED', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'].includes(o.status))
      );
    }

    const safeOrders = scoped.map(o => sanitizeOrderForRole(o, user));
    res.json({ success: true, count: safeOrders.length, data: safeOrders });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/orders', requireAuth(['admin', 'customer']), async (req, res) => {
  try {
    const { id, customer, restaurant, items, couponCode, paymentMethod, paymentId, paymentVerificationToken, notes } = req.body || {};

    if (!customer || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid order items or customer details.' });
    }

    // Security: ensure customer order uses authenticated customer phone unless Admin
    const customerPhone = req.authUser.role === 'customer'
      ? cleanPhoneNumber(req.authUser.phone)
      : cleanPhoneNumber(customer.phone);

    if (customerPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit customer phone required.' });
    }

    // SERVER-SIDE AUTHORITATIVE CATALOG PRICE VERIFICATION (Prevents Price Tampering)
    const serverProducts = await getAllProductsMerged();
    const productMap = new Map();
    serverProducts.forEach(p => productMap.set(p.id, p));
    (BASE_CATALOG.addOns || []).forEach(a => {
      if (!productMap.has(a.id)) productMap.set(a.id, a);
    });

    let calculatedSubtotal = 0;
    const verifiedItems = [];
    for (const it of items) {
      const qty = Math.max(1, Math.min(50, Math.round(Number(it.quantity || it.qty || 1))));
      const catalogItem = it.id ? productMap.get(it.id) : null;
      if (!catalogItem) {
        return res.status(400).json({ success: false, message: `Invalid or discontinued menu item: ${sanitizeText(it.name, 60)}` });
      }
      if (catalogItem.inStock === false) {
        return res.status(400).json({ success: false, message: `${catalogItem.name} is currently out of stock.` });
      }
      const unitPrice = Math.max(0, Number(catalogItem.price) || 0);
      calculatedSubtotal += unitPrice * qty;
      verifiedItems.push({
        id: catalogItem.id,
        name: catalogItem.name,
        price: unitPrice,
        quantity: qty,
        isVeg: catalogItem.isVeg,
        image: catalogItem.image,
        restId: catalogItem.restId,
        restName: catalogItem.restName
      });
    }

    // Verified town fees from Server AppConfig
    const townSettings = await getConfigValue('townSettings', DEFAULT_TOWN_SETTINGS);
    if (townSettings.isServiceActive === false) {
      return res.status(503).json({
        success: false,
        message: 'Eat.in Kodad ordering is temporarily paused for maintenance. Please check back shortly!'
      });
    }
    const verifiedDeliveryFee = Math.max(0, Number(townSettings.deliveryFee !== undefined ? townSettings.deliveryFee : 25));

    // Verified coupon discount on server
    let verifiedDiscount = 0;
    let appliedCouponCode = '';
    if (couponCode) {
      const cleanCode = String(couponCode).toUpperCase().trim();
      const couponsList = await getConfigValue('coupons', BASE_CATALOG.coupons || []);
      const matchedCoupon = (couponsList || []).find(c => (c.code || '').toUpperCase() === cleanCode);
      if (matchedCoupon) {
        let pastDelivered = 0;
        if (isMongoConnected) {
          try {
            pastDelivered = await OrderModel.countDocuments({ 'customer.phone': customerPhone, status: 'DELIVERED' });
          } catch (e) {}
        } else {
          pastDelivered = readLocalDB().orders.filter(o => cleanPhoneNumber(o.customer?.phone) === customerPhone && o.status === 'DELIVERED').length;
        }
        const reqOrders = matchedCoupon.requiredOrders !== undefined ? Number(matchedCoupon.requiredOrders) : 0;
        if (pastDelivered >= reqOrders && calculatedSubtotal >= (matchedCoupon.minOrder || 0)) {
          verifiedDiscount = Math.max(0, Number(matchedCoupon.discount) || 0);
          appliedCouponCode = cleanCode;
        }
      }
    }

    const verifiedTotal = Math.max(0, calculatedSubtotal + verifiedDeliveryFee - verifiedDiscount);

    // Verify online payment token if claiming Paid Online
    let verifiedPaymentStatus = 'Pending';
    let finalPaymentMethod = sanitizeText(paymentMethod || 'Cash on Delivery (COD)', 60);
    const claimsOnlinePay = finalPaymentMethod.toLowerCase().includes('online') || finalPaymentMethod.toLowerCase().includes('razorpay');
    if (claimsOnlinePay) {
      const payToken = verifyToken(paymentVerificationToken);
      if (payToken && payToken.role === 'payment_verified') {
        verifiedPaymentStatus = 'Paid Online (Verified)';
      } else {
        // Never allow client to spoof Paid Online status without cryptographic payment verification
        finalPaymentMethod = 'Cash on Delivery (COD)';
        verifiedPaymentStatus = 'Pending (Pay on Delivery)';
      }
    }

    const orderId = id || ('KD-' + crypto.randomInt(1000, 9999));
    const otp = crypto.randomInt(1000, 9999).toString();

    const safeCustomer = {
      name: sanitizeText(customer.name, 80) || 'Customer',
      phone: customerPhone,
      address: sanitizeText(customer.address, 250) || 'Kodad',
      landmark: sanitizeText(customer.landmark, 120) || 'Kodad',
      lat: Number(customer.lat) || undefined,
      lng: Number(customer.lng) || undefined
    };

    const newOrder = {
      id: orderId,
      deliveryOtp: otp,
      createdAt: new Date().toISOString(),
      timeFormatted: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: 'PLACED',
      customer: safeCustomer,
      restaurant: {
        id: sanitizeText(restaurant?.id || verifiedItems[0]?.restId || 'rest-1', 60),
        name: sanitizeText(restaurant?.name || verifiedItems[0]?.restName || 'Partner Kitchen', 120)
      },
      items: verifiedItems,
      subtotal: calculatedSubtotal,
      deliveryFee: verifiedDeliveryFee,
      packagingFee: 0,
      discount: verifiedDiscount,
      couponCode: appliedCouponCode,
      total: verifiedTotal,
      paymentMethod: finalPaymentMethod,
      paymentStatus: verifiedPaymentStatus,
      paymentId: paymentId ? sanitizeText(paymentId, 80) : undefined,
      notes: sanitizeText(notes, 300),
      captain: null,
      history: [
        { status: 'PLACED', title: 'Order Received in Kodad', time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
      ]
    };

    if (isMongoConnected) {
      await OrderModel.create(newOrder);
      try {
        await CustomerModel.findOneAndUpdate(
          { phone: customerPhone },
          {
            $set: {
              name: safeCustomer.name,
              phone: customerPhone,
              address: safeCustomer.address,
              landmark: safeCustomer.landmark,
              lastActive: new Date().toISOString()
            },
            $inc: { orderCount: 1, totalSpent: verifiedTotal }
          },
          { upsert: true }
        );
      } catch (e) {}
    }

    const db = readLocalDB();
    db.orders.unshift(newOrder);
    const existingCust = db.customers.find(c => cleanPhoneNumber(c.phone) === customerPhone);
    if (existingCust) {
      existingCust.orderCount = (existingCust.orderCount || 1) + 1;
      existingCust.totalSpent = (existingCust.totalSpent || 0) + newOrder.total;
      existingCust.address = safeCustomer.address;
      existingCust.landmark = safeCustomer.landmark;
      existingCust.name = safeCustomer.name;
    } else {
      db.customers.push({
        name: safeCustomer.name,
        phone: customerPhone,
        address: safeCustomer.address,
        landmark: safeCustomer.landmark,
        orderCount: 1,
        totalSpent: newOrder.total
      });
    }
    writeLocalDB(db);

    // Emit scoped realtime events cleanly without leaking deliveryOtp to drivers/strangers
    const staffSafeOrder = sanitizeOrderForRole(newOrder, { role: 'captain' });
    io.to('role:admin').emit('ORDER_PLACED', newOrder);
    io.to(`phone:${customerPhone}`).emit('ORDER_PLACED', newOrder);
    io.to(`rest:${newOrder.restaurant.id}`).emit('ORDER_PLACED', staffSafeOrder);
    io.to('role:captain').emit('ORDER_PLACED', staffSafeOrder);

    console.log(`[Eat.in] 🔔 Verified Order #${newOrder.id} - ₹${newOrder.total} by ${safeCustomer.name}`);
    res.status(201).json({ success: true, order: newOrder });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

async function handleOrderStatusChange(req, res) {
  try {
    const { id } = req.params;
    const { status, captain, prepTime, cancelReason, paymentMethod, paymentStatus } = req.body || {};
    const user = req.authUser;

    let order = null;
    if (isMongoConnected) {
      order = await OrderModel.findOne({ id });
    }
    const db = readLocalDB();
    const dbIdx = db.orders.findIndex(o => o.id === id);
    if (!order && dbIdx !== -1) order = db.orders[dbIdx];

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Role-based authorization checks
    if (user.role === 'customer') {
      if (cleanPhoneNumber(order.customer?.phone) !== cleanPhoneNumber(user.phone) || status !== 'CANCELLED') {
        return res.status(403).json({ success: false, message: 'Customers can only cancel their own order.' });
      }
      const createdTime = order.createdAt ? new Date(order.createdAt).getTime() : Date.now();
      if ((Date.now() - createdTime) > 5 * 60 * 1000) {
        return res.status(400).json({ success: false, message: 'Cancellation window expired.' });
      }
    } else if (user.role === 'restaurant') {
      if ((order.restaurant && order.restaurant.id) !== user.restId) {
        return res.status(403).json({ success: false, message: 'Not authorized for this kitchen order.' });
      }
      if (!['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'PICKED_UP', 'CANCELLED'].includes(status)) {
        return res.status(403).json({ success: false, message: 'Invalid kitchen status transition.' });
      }
    } else if (user.role === 'captain') {
      if (status === 'DELIVERED') {
        return res.status(403).json({ success: false, message: 'Use /verify-delivery with Customer OTP to complete delivery.' });
      }
      if (!['CAPTAIN_ASSIGNED', 'PICKED_UP', 'ARRIVED'].includes(status)) {
        return res.status(403).json({ success: false, message: 'Invalid captain status transition.' });
      }
    }

    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    order.status = status;
    if (captain && (user.role === 'admin' || user.role === 'captain')) {
      order.captain = captain;
    }
    if (status === 'DELIVERED') order.paymentStatus = 'Paid';
    if (paymentMethod) order.paymentMethod = sanitizeText(paymentMethod, 60);
    if (paymentStatus) order.paymentStatus = sanitizeText(paymentStatus, 60);

    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status,
      title: `Order updated to ${status}${prepTime ? ` (Prep: ${prepTime}m)` : ''}${cancelReason ? `: ${sanitizeText(cancelReason, 100)}` : ''}`,
      time: timeStr
    });

    if (isMongoConnected && typeof order.save === 'function') {
      await order.save();
    }
    if (dbIdx !== -1) {
      db.orders[dbIdx] = typeof order.toObject === 'function' ? order.toObject() : order;
      writeLocalDB(db);
    }

    const plainOrder = typeof order.toObject === 'function' ? order.toObject() : order;
    const staffSafe = sanitizeOrderForRole(plainOrder, { role: 'captain' });
    const custPhone = cleanPhoneNumber(plainOrder.customer?.phone);

    io.to('role:admin').emit(status, plainOrder);
    io.to('role:admin').emit('ORDER_UPDATED', plainOrder);
    if (custPhone) {
      io.to(`phone:${custPhone}`).emit(status, plainOrder);
      io.to(`phone:${custPhone}`).emit('ORDER_UPDATED', plainOrder);
    }
    if (plainOrder.restaurant?.id) {
      io.to(`rest:${plainOrder.restaurant.id}`).emit(status, staffSafe);
      io.to(`rest:${plainOrder.restaurant.id}`).emit('ORDER_UPDATED', staffSafe);
    }
    io.to('role:captain').emit(status, staffSafe);
    io.to('role:captain').emit('ORDER_UPDATED', staffSafe);

    res.json({ success: true, order: sanitizeOrderForRole(plainOrder, user) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

app.post('/api/orders/:id/status', requireAuth(['admin', 'restaurant', 'captain', 'customer']), handleOrderStatusChange);
app.patch('/api/orders/:id/status', requireAuth(['admin', 'restaurant', 'captain', 'customer']), handleOrderStatusChange);

app.post('/api/orders/:id/verify-delivery', requireAuth(['admin', 'captain']), async (req, res) => {
  try {
    const { id } = req.params;
    const enteredOtp = String(req.body?.otp || '').trim();
    const rate = checkRateLimit(`delivery_otp_${id}`, 8, 15 * 60 * 1000);
    if (!rate.allowed) {
      return res.status(429).json({ success: false, message: 'Too many invalid OTP attempts. Contact Admin.' });
    }

    let order = null;
    if (isMongoConnected) order = await OrderModel.findOne({ id });
    const db = readLocalDB();
    const dbIdx = db.orders.findIndex(o => o.id === id);
    if (!order && dbIdx !== -1) order = db.orders[dbIdx];

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (req.authUser.role === 'captain' && order.captain && order.captain.id !== req.authUser.captainId) {
      return res.status(403).json({ success: false, message: 'This delivery belongs to another captain.' });
    }
    if (order.status === 'DELIVERED') {
      return res.json({ success: true, message: 'Order already delivered', order: sanitizeOrderForRole(order, req.authUser) });
    }

    if (req.authUser.role !== 'admin' && order.deliveryOtp) {
      if (!timingSafeCompare(enteredOtp, String(order.deliveryOtp).trim())) {
        return res.status(400).json({
          success: false,
          message: 'Incorrect Delivery OTP! Ask the customer for the 4-digit code shown on their screen.'
        });
      }
    }

    const townSettings = await getConfigValue('townSettings', DEFAULT_TOWN_SETTINGS);
    const payout = Number(townSettings.captainPayout) || 30;
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    order.status = 'DELIVERED';
    order.paymentStatus = 'Paid';
    order.deliveredAt = new Date().toISOString();
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'DELIVERED',
      title: 'Order Delivered Successfully to Customer (OTP Verified)!',
      time: timeStr
    });

    if (isMongoConnected && typeof order.save === 'function') await order.save();
    if (dbIdx !== -1) {
      db.orders[dbIdx] = typeof order.toObject === 'function' ? order.toObject() : order;
    }

    // Credit payout to Captain
    if (order.captain && order.captain.id) {
      const capId = order.captain.id;
      const captains = await getAllCaptainsMerged();
      const cap = captains.find(c => c.id === capId);
      if (cap) {
        cap.ordersCompleted = (cap.ordersCompleted || 0) + 1;
        cap.earningsTotal = (cap.earningsTotal || 0) + payout;
        db.captains = captains;
        if (isMongoConnected) {
          try { await CaptainModel.findOneAndUpdate({ id: capId }, cap, { upsert: true }); } catch (e) {}
        }
        io.to('role:admin').to('role:captain').emit('CAPTAINS_UPDATED', captains);
      }
    }
    writeLocalDB(db);

    const plainOrder = typeof order.toObject === 'function' ? order.toObject() : order;
    const staffSafe = sanitizeOrderForRole(plainOrder, { role: 'captain' });
    const custPhone = cleanPhoneNumber(plainOrder.customer?.phone);

    io.to('role:admin').emit('DELIVERED', plainOrder);
    io.to('role:admin').emit('ORDER_UPDATED', plainOrder);
    if (custPhone) {
      io.to(`phone:${custPhone}`).emit('DELIVERED', plainOrder);
      io.to(`phone:${custPhone}`).emit('ORDER_UPDATED', plainOrder);
    }
    if (plainOrder.restaurant?.id) {
      io.to(`rest:${plainOrder.restaurant.id}`).emit('DELIVERED', staffSafe);
      io.to(`rest:${plainOrder.restaurant.id}`).emit('ORDER_UPDATED', staffSafe);
    }
    io.to('role:captain').emit('DELIVERED', staffSafe);
    io.to('role:captain').emit('ORDER_UPDATED', staffSafe);

    res.json({ success: true, order: sanitizeOrderForRole(plainOrder, req.authUser) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= REAL SMS OTP & PARTNER PIN AUTH ENDPOINTS =================
function sendFast2Sms(phone, code, customMessage = '') {
  return new Promise((resolve) => {
    const apiKey = process.env.FAST2SMS_API_KEY;
    if (!apiKey) return resolve({ sent: false, reason: 'NO_API_KEY' });

    const defaultRoute = (process.env.FAST2SMS_TEMPLATE_ID && process.env.FAST2SMS_SENDER_ID) ? 'dlt' : 'q';
    const route = (process.env.FAST2SMS_ROUTE || defaultRoute).toLowerCase().trim();
    let payloadObj;
    if (route === 'q') {
      payloadObj = {
        route: 'q',
        message: customMessage || `Your Eat.in Kodad OTP is ${code}. Valid for 5 minutes.`,
        language: 'english',
        flash: 0,
        numbers: phone
      };
    } else if (route === 'dlt' && process.env.FAST2SMS_TEMPLATE_ID) {
      payloadObj = {
        route: 'dlt',
        sender_id: (process.env.FAST2SMS_SENDER_ID || 'EATINK').trim(),
        message: process.env.FAST2SMS_TEMPLATE_ID.trim(),
        variables_values: code,
        flash: 0,
        numbers: phone
      };
    } else {
      payloadObj = {
        route: 'otp',
        variables_values: code,
        numbers: phone
      };
    }
    const postData = JSON.stringify(payloadObj);

    const options = {
      hostname: 'www.fast2sms.com',
      port: 443,
      path: '/dev/bulkV2',
      method: 'POST',
      headers: {
        'authorization': apiKey,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    let settled = false;
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          const parsed = JSON.parse(body);
          const sentOk = parsed.return === true;
          lastSmsDiagnostics = {
            time: new Date().toISOString(),
            provider: 'fast2sms',
            route,
            sent: sentOk,
            detail: Array.isArray(parsed.message) ? parsed.message.join(', ') : String(parsed.message || (sentOk ? 'Delivered' : 'Rejected'))
          };
          resolve({ sent: sentOk, route, data: parsed });
        } catch (e) {
          lastSmsDiagnostics = { time: new Date().toISOString(), provider: 'fast2sms', route, sent: false, detail: 'Non-JSON gateway response' };
          resolve({ sent: false, route, raw: body });
        }
      });
    });

    req.setTimeout(8000, () => {
      if (settled) return;
      settled = true;
      req.destroy();
      lastSmsDiagnostics = { time: new Date().toISOString(), provider: 'fast2sms', route, sent: false, detail: 'Gateway timeout (8s)' };
      resolve({ sent: false, route, error: 'TIMEOUT' });
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      lastSmsDiagnostics = { time: new Date().toISOString(), provider: 'fast2sms', route, sent: false, detail: err.message };
      resolve({ sent: false, route, error: err.message });
    });
    req.write(postData);
    req.end();
  });
}

function sendTwilioSms(phone, code) {
  return new Promise((resolve) => {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_PHONE_NUMBER;
    if (!sid || !token || !from) return resolve({ sent: false, reason: 'NO_TWILIO' });

    const params = new URLSearchParams();
    params.append('To', `+91${phone}`);
    params.append('From', from);
    params.append('Body', `Your Eat.in Kodad verification OTP is ${code}. Valid for 5 minutes.`);
    const postData = params.toString();
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');

    const options = {
      hostname: 'api.twilio.com',
      port: 443,
      path: `/2010-04-01/Accounts/${sid}/Messages.json`,
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    let settled = false;
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const sentOk = res.statusCode >= 200 && res.statusCode < 300;
        lastSmsDiagnostics = {
          time: new Date().toISOString(),
          provider: 'twilio',
          route: 'twilio',
          sent: sentOk,
          detail: sentOk ? 'Delivered' : `HTTP ${res.statusCode}`
        };
        resolve({ sent: sentOk, status: res.statusCode });
      });
    });
    req.setTimeout(8000, () => {
      if (settled) return;
      settled = true;
      req.destroy();
      lastSmsDiagnostics = { time: new Date().toISOString(), provider: 'twilio', route: 'twilio', sent: false, detail: 'Timeout (8s)' };
      resolve({ sent: false, error: 'TIMEOUT' });
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      lastSmsDiagnostics = { time: new Date().toISOString(), provider: 'twilio', route: 'twilio', sent: false, detail: err.message };
      resolve({ sent: false, error: err.message });
    });
    req.write(postData);
    req.end();
  });
}

app.post('/api/auth/send-otp-sms', async (req, res) => {
  try {
    const cleanPhone = cleanPhoneNumber(req.body?.phone);
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required.' });
    }

    const ip = getClientIp(req);
    const phoneRate = checkRateLimit(`otp_phone_${cleanPhone}`, 10, 15 * 60 * 1000);
    const ipRate = checkRateLimit(`otp_ip_${ip}`, 40, 15 * 60 * 1000);
    if (!phoneRate.allowed || !ipRate.allowed) {
      const waitSec = Math.max(phoneRate.retryAfter || 0, ipRate.retryAfter || 0);
      return res.status(429).json({
        success: false,
        message: `Too many OTP requests. Please wait ${waitSec} seconds before trying again.`
      });
    }

    const code = crypto.randomInt(100000, 999999).toString();
    otpStore[cleanPhone] = {
      code,
      attempts: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000
    };

    let smsResult = { sent: false };
    const smsGatewayConfigured = !!(process.env.FAST2SMS_API_KEY || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN));

    if (process.env.FAST2SMS_API_KEY) {
      smsResult = await sendFast2Sms(cleanPhone, code);
      console.log(`[Fast2SMS] Sent to +91 ${cleanPhone}:`, smsResult.sent, smsResult.sent ? '' : (smsResult.data || smsResult.error || ''));
    } else if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
      smsResult = await sendTwilioSms(cleanPhone, code);
      console.log(`[Twilio] Sent to +91 ${cleanPhone}:`, smsResult.sent);
    } else {
      console.log(`[SMS OTP] Gateway not configured. OTP generated securely on server for +91 ${cleanPhone}`);
    }

    const exposeDevOtp = process.env.ALLOW_DEV_OTP_POPUP === 'true';
    let smsError = '';
    if (!smsResult.sent) {
      if (!smsGatewayConfigured) {
        smsError = 'SMS gateway not configured on server.';
      } else {
        const rawErr = Array.isArray(smsResult?.data?.message)
          ? smsResult.data.message.join(', ')
          : (smsResult?.data?.message || smsResult?.error || lastSmsDiagnostics?.detail || 'SMS gateway rejected or timed out');
        smsError = String(rawErr).slice(0, 140);
      }
    }

    res.json({
      success: true,
      message: smsResult.sent ? `Real SMS OTP sent to +91 ${cleanPhone}` : `OTP generated for +91 ${cleanPhone}`,
      cleanPhone,
      smsGatewayConfigured,
      smsDelivered: smsResult.sent,
      smsError: smsResult.sent ? '' : smsError,
      code: exposeDevOtp ? code : undefined
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/test-sms', requireAdmin, async (req, res) => {
  try {
    const cleanPhone = cleanPhoneNumber(req.body?.phone);
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, message: 'Enter valid 10-digit mobile number for SMS test.' });
    }
    const testCode = crypto.randomInt(100000, 999999).toString();
    let result = { sent: false, reason: 'No SMS gateway configured in Render/Server Environment Variables.' };
    if (process.env.FAST2SMS_API_KEY) {
      result = await sendFast2Sms(cleanPhone, testCode, `Eat.in Kodad live SMS test OK! Code: ${testCode}`);
    } else if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
      result = await sendTwilioSms(cleanPhone, testCode);
    }
    res.json({ success: !!result.sent, testCode, result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/system-alert', requireAuth(['admin', 'customer', 'restaurant', 'captain']), (req, res) => {
  const { source, severity, title, message, orderId } = req.body || {};
  const alertObj = {
    id: 'ALT-' + Date.now().toString(36).toUpperCase(),
    source: sanitizeText(source || req.authUser?.role || 'portal', 40),
    severity: sanitizeText(severity || 'INCIDENT', 30),
    title: sanitizeText(title || 'Operational Alert', 80),
    message: sanitizeText(message || 'Attention required in Eat.in Kodad.', 300),
    orderId: sanitizeText(orderId || '', 50),
    reporterPhone: req.authUser?.phone || '',
    timestamp: new Date().toISOString()
  };
  io.to('role:admin').emit('ADMIN_INCIDENT_ALERT', alertObj);
  console.warn(`[System Alert] 🚨 ${alertObj.severity} from ${alertObj.source}: ${alertObj.message}`);
  res.json({ success: true, alert: alertObj });
});

// Shared helper to persist customer records cleanly in both MongoDB Atlas and local DB
async function upsertCustomerRecord(cleanPhone, updates = {}) {
  const db = readLocalDB();
  let cust = null;
  if (isMongoConnected) {
    try { cust = await CustomerModel.findOne({ phone: cleanPhone }).lean(); } catch (e) {}
  }
  if (!cust) {
    cust = (db.customers || []).find(c => cleanPhoneNumber(c.phone) === cleanPhone) || null;
  }
  const nextName = sanitizeText(updates.name, 80);
  const nextAddress = sanitizeText(updates.address, 250);
  const nextLandmark = sanitizeText(updates.landmark, 120);
  const nextEmail = sanitizeText(updates.email, 120);

  if (!cust) {
    cust = {
      phone: cleanPhone,
      name: nextName || `Customer (${cleanPhone.slice(-4)})`,
      email: nextEmail || `${cleanPhone}@kodadeats.com`,
      address: nextAddress || 'Kodad',
      landmark: nextLandmark || 'Balaji Nagar, Kodad',
      role: 'customer',
      isLoggedIn: true,
      orderCount: 0,
      totalSpent: 0,
      registeredAt: new Date().toISOString(),
      lastActive: new Date().toISOString()
    };
  } else {
    cust = {
      ...cust,
      phone: cleanPhone,
      role: 'customer',
      isLoggedIn: true,
      lastActive: new Date().toISOString()
    };
    if (nextName) cust.name = nextName;
    if (nextAddress) cust.address = nextAddress;
    if (nextLandmark) cust.landmark = nextLandmark;
    if (nextEmail) cust.email = nextEmail;
  }

  if (!Array.isArray(db.customers)) db.customers = [];
  const idx = db.customers.findIndex(c => cleanPhoneNumber(c.phone) === cleanPhone);
  if (idx >= 0) db.customers[idx] = cust;
  else db.customers.push(cust);
  writeLocalDB(db);
  if (isMongoConnected) {
    try { await CustomerModel.findOneAndUpdate({ phone: cleanPhone }, cust, { upsert: true }); } catch (e) {}
  }
  return cust;
}

function getOwnedRestaurantsForPhone(allRests, cleanPhone, allowAdminAll = false) {
  const matched = (allRests || []).filter(r => cleanPhoneNumber(r.phone) === cleanPhone);
  if (allowAdminAll && ADMIN_PHONES.includes(cleanPhone)) {
    return matched.length > 0 ? matched : (allRests || []);
  }
  return matched;
}

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const cleanPhone = cleanPhoneNumber(req.body?.phone);
    const inputCode = String(req.body?.code || '').trim();
    const role = String(req.body?.role || 'customer').toLowerCase();

    if (cleanPhone.length !== 10 || !inputCode) {
      return res.status(400).json({ success: false, message: 'Phone and 6-digit OTP code required.' });
    }
    if (!['customer', 'captain', 'restaurant'].includes(role)) {
      return res.status(403).json({ success: false, message: 'Invalid role requested.' });
    }

    const stored = otpStore[cleanPhone];
    if (!stored || Date.now() > stored.expiresAt) {
      delete otpStore[cleanPhone];
      return res.status(400).json({ success: false, message: 'OTP expired or not requested. Please request a new OTP.' });
    }

    stored.attempts = (stored.attempts || 0) + 1;
    if (stored.attempts > 5) {
      delete otpStore[cleanPhone];
      return res.status(429).json({ success: false, message: 'Too many wrong OTP attempts. Request a new OTP.' });
    }

    if (!timingSafeCompare(stored.code, inputCode)) {
      return res.status(400).json({ success: false, message: 'Incorrect OTP code. Please check and try again.' });
    }

    delete otpStore[cleanPhone];

    // Provision role session and token
    if (role === 'customer') {
      const cust = await upsertCustomerRecord(cleanPhone, {
        name: req.body?.name,
        address: req.body?.address,
        landmark: req.body?.landmark
      });
      const token = signToken({ role: 'customer', phone: cleanPhone }, ROLE_SESSION_TTL_MS);
      return res.json({ success: true, token, user: cust });
    }

    if (role === 'captain') {
      const list = await getAllCaptainsMerged();
      let cap = list.find(c => cleanPhoneNumber(c.phone) === cleanPhone);
      if (!cap && ADMIN_PHONES.includes(cleanPhone)) {
        cap = list[0] || { id: 'CAP-1001', name: 'Owner Rider', phone: cleanPhone, vehicle: 'Kodad Fleet', isOnDuty: true, ordersCompleted: 0, earningsTotal: 0 };
      } else if (!cap) {
        const allowOpenSignup = process.env.ALLOW_OPEN_CAPTAIN_SIGNUP === 'true';
        const capName = sanitizeText(req.body?.name, 80);
        const capVehicle = sanitizeText(req.body?.vehicle, 80);
        if (!allowOpenSignup || !capName) {
          console.warn(`[Security Alert] Unregistered Captain OTP login blocked for +91 ${cleanPhone}`);
          return res.status(403).json({
            success: false,
            message: 'This phone number is not registered as a verified Captain. Ask Eat.in Admin to register you & issue your Rider PIN.'
          });
        }
        let nextNum = 1001;
        const existingNums = list.map(c => parseInt((c.id || '').replace(/\D/g, ''), 10)).filter(n => !isNaN(n) && n >= 1000);
        if (existingNums.length > 0) nextNum = Math.max(...existingNums) + 1;
        cap = {
          id: 'CAP-' + nextNum,
          name: capName,
          phone: cleanPhone,
          vehicle: capVehicle || 'Hero Splendor (Kodad)',
          rating: 5.0,
          ordersCompleted: 0,
          earningsTotal: 0,
          isOnDuty: true,
          registeredAt: new Date().toISOString(),
          updatedAt: Date.now()
        };
        list.push(cap);
        const db = readLocalDB();
        db.captains = list;
        writeLocalDB(db);
        if (isMongoConnected) {
          try { await CaptainModel.findOneAndUpdate({ id: cap.id }, cap, { upsert: true }); } catch (e) {}
        }
        io.to('role:admin').to('role:captain').emit('CAPTAINS_UPDATED', list);
      }

      const safeCap = { ...cap };
      delete safeCap.partnerPin;
      const token = signToken({ role: 'captain', captainId: cap.id, phone: cleanPhone }, ROLE_SESSION_TTL_MS);
      return res.json({ success: true, token, captain: safeCap });
    }

    if (role === 'restaurant') {
      const allRests = await getAllRestaurantsMerged();
      const targetRestId = req.body?.restId;
      const ownedRests = getOwnedRestaurantsForPhone(allRests, cleanPhone, true);
      if (ownedRests.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'This phone number is not registered to any restaurant kitchen. Ask Admin to link it.'
        });
      }
      if (targetRestId && !ownedRests.some(r => r.id === targetRestId)) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to access another owner’s kitchen.'
        });
      }
      const rest = (targetRestId ? ownedRests.find(r => r.id === targetRestId) : null) || ownedRests[0];
      const sanitizedOwned = ownedRests.map(r => sanitizeRestaurantForRole(r, { role: 'restaurant', restId: r.id }));
      const token = signToken({ role: 'restaurant', restId: rest.id, phone: cleanPhone }, ROLE_SESSION_TTL_MS);
      return res.json({
        success: true,
        token,
        restaurant: sanitizedOwned.find(r => r.id === rest.id),
        restId: rest.id,
        ownedRestaurants: sanitizedOwned
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.patch('/api/auth/customer-profile', requireAuth(['customer', 'admin']), async (req, res) => {
  try {
    const cleanPhone = req.authUser.role === 'customer'
      ? cleanPhoneNumber(req.authUser.phone)
      : cleanPhoneNumber(req.body?.phone);
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number required.' });
    }
    const updated = await upsertCustomerRecord(cleanPhone, {
      name: req.body?.name,
      address: req.body?.address,
      landmark: req.body?.landmark,
      email: req.body?.email
    });
    res.json({ success: true, user: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/auth/select-kitchen', requireAuth(['restaurant', 'admin']), async (req, res) => {
  try {
    const restId = String(req.body?.restId || '').trim();
    if (!restId) {
      return res.status(400).json({ success: false, message: 'Kitchen ID is required.' });
    }
    const allRests = await getAllRestaurantsMerged();
    const targetRest = allRests.find(r => r.id === restId);
    if (!targetRest) {
      return res.status(404).json({ success: false, message: 'Kitchen not found.' });
    }

    const authPhone = cleanPhoneNumber(req.authUser.phone);
    const isAdminUser = req.authUser.role === 'admin' || ADMIN_PHONES.includes(authPhone);
    const isDirectOwner = authPhone && cleanPhoneNumber(targetRest.phone) === authPhone;
    const isSameTokenKitchen = req.authUser.restId === targetRest.id;

    if (!isAdminUser && !isDirectOwner && !isSameTokenKitchen) {
      console.warn(`[Security Alert] Cross-kitchen switch attempt blocked: ${authPhone} tried to open ${restId}`);
      return res.status(403).json({
        success: false,
        message: 'Access Denied! You can only open your own verified kitchen.'
      });
    }

    const ownedRests = isAdminUser
      ? getOwnedRestaurantsForPhone(allRests, authPhone, true)
      : getOwnedRestaurantsForPhone(allRests, authPhone || cleanPhoneNumber(targetRest.phone), false);
    const token = signToken({ role: 'restaurant', restId: targetRest.id, phone: authPhone || cleanPhoneNumber(targetRest.phone) }, ROLE_SESSION_TTL_MS);
    const sanitizedSelf = sanitizeRestaurantForRole(targetRest, { role: 'restaurant', restId: targetRest.id });
    const sanitizedOwned = (ownedRests.length > 0 ? ownedRests : [targetRest]).map(r => sanitizeRestaurantForRole(r, { role: 'restaurant', restId: r.id }));

    return res.json({
      success: true,
      token,
      restId: targetRest.id,
      restaurant: sanitizedSelf,
      ownedRestaurants: sanitizedOwned
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/auth/partner-pin-login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const rate = checkRateLimit(`pin_fail_${ip}`, 10, 15 * 60 * 1000);
    if (!rate.allowed) {
      return res.status(429).json({ success: false, message: `Locked for ${rate.retryAfter} seconds.` });
    }

    const cleanPhone = cleanPhoneNumber(req.body?.phone);
    const pin = String(req.body?.pin || '').trim();
    const role = String(req.body?.role || 'restaurant');
    const targetRestId = req.body?.restId;

    if (role === 'restaurant') {
      const allRests = await getAllRestaurantsMerged();
      const isAdminPin = ADMIN_PHONES.includes(cleanPhone) && timingSafeCompare(pin, ADMIN_PASSCODE);
      let ownedRests = [];
      if (isAdminPin) {
        ownedRests = allRests;
      } else {
        ownedRests = allRests.filter(r =>
          cleanPhoneNumber(r.phone) === cleanPhone &&
          r.partnerPin &&
          timingSafeCompare(pin, r.partnerPin)
        );
      }

      if (ownedRests.length === 0) {
        return res.status(401).json({ success: false, message: 'Invalid phone number or Partner PIN.' });
      }
      if (targetRestId && !ownedRests.some(r => r.id === targetRestId)) {
        return res.status(403).json({ success: false, message: 'This PIN/phone cannot access another kitchen.' });
      }

      const rest = (targetRestId ? ownedRests.find(r => r.id === targetRestId) : null) || ownedRests[0];
      rateLimitMap.delete(`pin_fail_${ip}`);
      const sanitizedOwned = ownedRests.map(r => sanitizeRestaurantForRole(r, { role: 'restaurant', restId: r.id }));
      const token = signToken({ role: 'restaurant', restId: rest.id, phone: cleanPhone || cleanPhoneNumber(rest.phone) }, ROLE_SESSION_TTL_MS);
      return res.json({
        success: true,
        token,
        restaurant: sanitizedOwned.find(r => r.id === rest.id),
        restId: rest.id,
        ownedRestaurants: sanitizedOwned
      });
    }

    if (role === 'captain') {
      const allCaps = await getAllCaptainsMerged();
      let cap = req.body?.captainId ? allCaps.find(c => c.id === req.body.captainId) : allCaps.find(c => cleanPhoneNumber(c.phone) === cleanPhone);
      const isAdminPin = ADMIN_PHONES.includes(cleanPhone) && timingSafeCompare(pin, ADMIN_PASSCODE);
      const isCapPin = cap && cleanPhoneNumber(cap.phone) === cleanPhone && cap.partnerPin && timingSafeCompare(pin, cap.partnerPin);

      if (!cap || (!isAdminPin && !isCapPin)) {
        return res.status(401).json({ success: false, message: 'Invalid rider phone or PIN.' });
      }
      rateLimitMap.delete(`pin_fail_${ip}`);
      const safeCap = { ...cap };
      delete safeCap.partnerPin;
      const token = signToken({ role: 'captain', captainId: cap.id, phone: cleanPhone || cleanPhoneNumber(cap.phone) }, ROLE_SESSION_TTL_MS);
      return res.json({ success: true, token, captain: safeCap });
    }

    res.status(400).json({ success: false, message: 'Unsupported role.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/auth/session', requireAuth(['admin', 'customer', 'restaurant', 'captain']), async (req, res) => {
  try {
    const auth = req.authUser || {};
    const shouldRenew = !auth.iat || (Date.now() - auth.iat) > SLIDING_RENEW_AFTER_MS;
    const mintSlidingToken = (claims) => {
      if (!shouldRenew) return undefined;
      const ttl = auth.role === 'admin' ? ADMIN_SESSION_TTL_MS : ROLE_SESSION_TTL_MS;
      return signToken(claims, ttl);
    };

    if (auth.role === 'restaurant') {
      const allRests = await getAllRestaurantsMerged();
      const rest = allRests.find(r => r.id === auth.restId);
      if (!rest && !ADMIN_PHONES.includes(auth.phone)) {
        return res.status(401).json({ success: false, message: 'Restaurant session no longer active.' });
      }
      if (rest && !ADMIN_PHONES.includes(cleanPhoneNumber(auth.phone)) && cleanPhoneNumber(rest.phone) !== cleanPhoneNumber(auth.phone)) {
        return res.status(401).json({ success: false, message: 'Kitchen ownership phone changed. Please verify again.' });
      }
      const ownedRests = getOwnedRestaurantsForPhone(allRests, cleanPhoneNumber(auth.phone), true)
        .map(r => sanitizeRestaurantForRole(r, { role: 'restaurant', restId: r.id }));
      return res.json({
        success: true,
        session: auth,
        refreshedToken: mintSlidingToken({ role: 'restaurant', restId: auth.restId, phone: auth.phone }),
        restaurant: rest ? sanitizeRestaurantForRole(rest, auth) : null,
        ownedRestaurants: ownedRests
      });
    }
    if (auth.role === 'captain') {
      const allCaps = await getAllCaptainsMerged();
      const cap = allCaps.find(c => c.id === auth.captainId);
      if (!cap && !ADMIN_PHONES.includes(auth.phone)) {
        return res.status(401).json({ success: false, message: 'Captain account is no longer active.' });
      }
      const safeCap = cap ? { ...cap } : null;
      if (safeCap) delete safeCap.partnerPin;
      return res.json({
        success: true,
        session: auth,
        refreshedToken: mintSlidingToken({ role: 'captain', captainId: auth.captainId, phone: auth.phone }),
        captain: safeCap
      });
    }
    if (auth.role === 'customer') {
      let cust = null;
      const cleanPh = cleanPhoneNumber(auth.phone);
      if (isMongoConnected) {
        try { cust = await CustomerModel.findOne({ phone: cleanPh }).lean(); } catch (e) {}
      }
      if (!cust) {
        const db = readLocalDB();
        cust = (db.customers || []).find(c => cleanPhoneNumber(c.phone) === cleanPh) || null;
      }
      return res.json({
        success: true,
        session: auth,
        refreshedToken: mintSlidingToken({ role: 'customer', phone: cleanPh }),
        user: cust || null
      });
    }
    return res.json({
      success: true,
      session: auth,
      refreshedToken: mintSlidingToken({ role: auth.role, phone: auth.phone, name: auth.name })
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= SECURE ONLINE PAYMENT GATEWAYS (RAZORPAY) =================
app.post('/api/payments/razorpay/create-order', requireAuth(['admin', 'customer']), async (req, res) => {
  try {
    const { amount, receipt, notes } = req.body || {};
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    const orderAmount = Math.round((Number(amount) || 100) * 100);

    if (keyId && keySecret && !keyId.includes('test_eatin')) {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const postData = JSON.stringify({
        amount: orderAmount,
        currency: 'INR',
        receipt: receipt || `rcpt_${Date.now()}`,
        notes: notes || { app: 'Eat.in Kodad' }
      });

      const options = {
        hostname: 'api.razorpay.com',
        port: 443,
        path: '/v1/orders',
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        }
      };

      const rzpReq = https.request(options, (rzpRes) => {
        let data = '';
        rzpRes.on('data', chunk => data += chunk);
        rzpRes.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.id) {
              return res.json({ success: true, orderId: parsed.id, amount: parsed.amount, currency: parsed.currency, keyId });
            }
            res.status(400).json({ success: false, message: 'Razorpay order creation failed', error: parsed });
          } catch (e) {
            res.status(500).json({ success: false, message: 'Invalid response from Razorpay' });
          }
        });
      });
      rzpReq.on('error', err => res.status(500).json({ success: false, message: err.message }));
      rzpReq.write(postData);
      rzpReq.end();
    } else {
      const simulatedOrderId = `order_sim_${Date.now()}_${crypto.randomInt(1000, 9999)}`;
      res.json({
        success: true,
        mode: 'SIMULATION',
        orderId: simulatedOrderId,
        amount: orderAmount,
        currency: 'INR',
        keyId: keyId || 'rzp_test_eatin_kodad'
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/payments/razorpay/verify', requireAuth(['admin', 'customer']), (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!razorpay_order_id || !razorpay_payment_id) {
      return res.status(400).json({ success: false, message: 'Missing order_id or payment_id' });
    }

    if (keySecret && !keySecret.includes('dummy')) {
      if (!razorpay_signature) {
        return res.status(400).json({ success: false, verified: false, message: 'Missing Razorpay signature.' });
      }
      const body = razorpay_order_id + '|' + razorpay_payment_id;
      const expectedSignature = crypto.createHmac('sha256', keySecret).update(body).digest('hex');
      if (!timingSafeCompare(expectedSignature, razorpay_signature)) {
        console.warn(`[Security Alert] ⚠️ Payment Signature Tampering Attempt! Order: ${razorpay_order_id}`);
        return res.status(400).json({ success: false, verified: false, message: 'Cryptographic Signature Mismatch! Payment Rejected.' });
      }
    }

    const paymentVerificationToken = signToken(
      { role: 'payment_verified', orderId: razorpay_order_id, paymentId: razorpay_payment_id },
      15 * 60 * 1000
    );

    res.json({
      success: true,
      verified: true,
      paymentVerificationToken,
      message: 'Payment verified securely',
      paymentId: razorpay_payment_id
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ================= SCOPED WEBSOCKET MANAGEMENT =================
io.on('connection', (socket) => {
  console.log('[WebSocket] Device connected:', socket.id);

  socket.on('AUTH_JOIN', (payload) => {
    const user = verifyToken(payload && payload.token);
    if (!user) return;
    socket.data.authUser = user;
    if (user.role === 'admin') {
      socket.join('role:admin');
    } else if (user.role === 'restaurant' && user.restId) {
      socket.join(`rest:${user.restId}`);
    } else if (user.role === 'captain' && user.captainId) {
      socket.join('role:captain');
      socket.join(`captain:${user.captainId}`);
    } else if (user.role === 'customer' && user.phone) {
      socket.join(`phone:${cleanPhoneNumber(user.phone)}`);
    }
  });

  socket.on('disconnect', () => {
    console.log('[WebSocket] Device disconnected:', socket.id);
  });
});

// Process-level resilience guards so transient async errors never take the live portal offline
process.on('unhandledRejection', (reason) => {
  console.error('[Process Guard] Unhandled promise rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Process Guard] Uncaught exception:', err?.message || err);
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    process.exit(1);
  }
});

// Start Server
if (require.main === module) {
  if (MONGODB_URI) {
    setInterval(() => {
      if (!isMongoConnected) connectToMongo();
    }, 30000).unref();
  }
  server.listen(PORT, () => {
    console.log(`
=====================================================
🛵 Eat.in Cloud Backend Running!
📍 Port: ${PORT}
🔐 Secret Admin Hub: ${ADMIN_PORTAL_PATH}
💾 Mode: ${isMongoConnected ? 'MongoDB Atlas' : 'Local Persistent Storage (database.json)'}
=====================================================
    `);
  });
}

module.exports = app;
