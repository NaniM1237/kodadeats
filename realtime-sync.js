/**
 * Eat.in (KodadEats) - Realtime Event Bus, Security Auth & Cloud Delta Sync v5.0
 * Connects Customer, Restaurant Partner, Captain Rider & Secret Admin Ops Hub
 */

const RealtimeBus = (function() {
  const CHANNEL_NAME = 'kodadeats_realtime_channel';
  const STORAGE_KEY_ORDERS = 'kodadeats_orders';
  const STORAGE_KEY_CUSTOMERS = 'kodadeats_customers';
  const STORAGE_KEY_ACTIVE_ORDER = 'kodadeats_current_order_id';
  const STORAGE_KEY_CURRENT_USER = 'kodadeats_current_user';
  const STORAGE_KEY_SERVER_URL = 'kodadeats_server_url';
  const STORAGE_KEY_CAPTAINS = 'kodadeats_captains';
  const STORAGE_KEY_CURRENT_CAPTAIN = 'kodadeats_current_captain';
  const STORAGE_KEY_ADMIN_AUTH = 'kodadeats_admin_auth';
  const STORAGE_KEY_INSTALLS = 'kodadeats_installs_count';

  // Delta Override Storage Keys (Prevents 5MB localStorage quota overflow)
  const STORAGE_KEY_REST_OVERRIDES = 'kodadeats_rest_overrides_v5';
  const STORAGE_KEY_PROD_OVERRIDES = 'kodadeats_prod_overrides_v5';
  const STORAGE_KEY_REST_STATUS = 'eatin_restaurant_status';
  const STORAGE_KEY_TOWN_SETTINGS = 'kodadeats_town_settings';
  const STORAGE_KEY_CMS_CONFIG = 'kodadeats_cms_config_v5';
  const STORAGE_KEY_DELETED_PRODUCT_IDS = 'kodadeats_deleted_product_ids';
  const STORAGE_KEY_DELETED_REST_IDS = 'kodadeats_deleted_rest_ids';

  // Role-Scoped HMAC Auth Tokens
  const STORAGE_KEY_ADMIN_TOKEN = 'kodadeats_admin_token';
  const STORAGE_KEY_REST_TOKEN = 'kodadeats_restaurant_token';
  const STORAGE_KEY_CAPTAIN_TOKEN = 'kodadeats_captain_token';
  const STORAGE_KEY_CUSTOMER_TOKEN = 'kodadeats_customer_token';

  const DEFAULT_TOWN_SETTINGS = {
    deliveryFee: 25,
    platformFee: 5,
    captainPayout: 30,
    minOrderValue: 99,
    townName: 'Kodad',
    isServiceActive: true,
    announcement: {
      enabled: false,
      text: '⚡ Fast delivery active across all Kodad landmarks!',
      type: 'info'
    },
    helplinePrimary: '9640103505',
    helplineSecondary: '9182348241',
    upiConfig: {
      upiId: 'manda.nani07-2@okaxis',
      merchantName: 'Nani Manda (Eat.in)',
      businessLabel: 'Eat.in Kodad Official',
      gpayQrImage: 'upi-gpay-qr.jpg',
      phonePeQrImage: 'upi-phonepe-qr.jpg'
    }
  };

  // Pending write guard to prevent in-flight cloud polling from overwriting fresh local edits
  const pendingWrites = new Map();
  function markPendingWrite(key) {
    pendingWrites.set(key, Date.now() + 8000);
  }
  function isPendingWrite(key) {
    const exp = pendingWrites.get(key);
    if (!exp) return false;
    if (Date.now() > exp) {
      pendingWrites.delete(key);
      return false;
    }
    return true;
  }

  // Safe HTML Escaping Helper (XSS Prevention)
  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Safe JSON LocalStorage helpers
  function readJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function writeJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      console.warn('[Storage] Write failed for', key, e.message);
      return false;
    }
  }

  // Cleanup legacy bloated full-catalog keys once so localStorage stays ultra-light
  try {
    if (localStorage.getItem('kodadeats_dynamic_products')) {
      localStorage.removeItem('kodadeats_dynamic_products');
    }
    if (localStorage.getItem('kodadeats_dynamic_restaurants')) {
      localStorage.removeItem('kodadeats_dynamic_restaurants');
    }
  } catch (e) {}

  // ================= AUTH TOKEN CONTEXT & API DISPATCHER =================
  let serverUrl = '';
  try {
    serverUrl = localStorage.getItem(STORAGE_KEY_SERVER_URL) || '';
  } catch (e) {}

  function getAuthToken(preferredRole) {
    try {
      if (preferredRole === 'admin') return localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      if (preferredRole === 'restaurant') return localStorage.getItem(STORAGE_KEY_REST_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      if (preferredRole === 'captain') return localStorage.getItem(STORAGE_KEY_CAPTAIN_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      if (preferredRole === 'customer') return localStorage.getItem(STORAGE_KEY_CUSTOMER_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';

      const p = (typeof window !== 'undefined' && window.location && window.location.pathname) ? window.location.pathname.toLowerCase() : '';
      if (p.includes('restaurant')) return localStorage.getItem(STORAGE_KEY_REST_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      if (p.includes('captain')) return localStorage.getItem(STORAGE_KEY_CAPTAIN_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      if (p.includes('hq-kodad') || p.includes('admin')) return localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
      return localStorage.getItem(STORAGE_KEY_CUSTOMER_TOKEN) || localStorage.getItem(STORAGE_KEY_ADMIN_TOKEN) || '';
    } catch (e) {
      return '';
    }
  }

  function setAuthToken(role, token) {
    try {
      const keyMap = {
        admin: STORAGE_KEY_ADMIN_TOKEN,
        restaurant: STORAGE_KEY_REST_TOKEN,
        captain: STORAGE_KEY_CAPTAIN_TOKEN,
        customer: STORAGE_KEY_CUSTOMER_TOKEN
      };
      const k = keyMap[role];
      if (!k) return;
      if (token) localStorage.setItem(k, token);
      else localStorage.removeItem(k);
      joinSocketAuthRoom();
    } catch (e) {}
  }

  function getApiUrl(endpoint) {
    const isHttp = typeof window !== 'undefined' && window.location && window.location.protocol && window.location.protocol.startsWith('http');
    if (isHttp) return endpoint;
    const base = serverUrl || 'https://kodadeats-2.onrender.com';
    return `${base}${endpoint}`;
  }

  function sendApiRequest(endpoint, options = {}, preferredRole) {
    try {
      const token = getAuthToken(preferredRole);
      const headers = { ...(options.headers || {}) };
      if (token && !headers.Authorization) {
        headers.Authorization = `Bearer ${token}`;
      }
      const timeoutMs = Number(options.timeoutMs) || 18000;
      const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      const fetchOpts = { ...options, headers };
      if (controller && !fetchOpts.signal) fetchOpts.signal = controller.signal;
      return fetch(getApiUrl(endpoint), fetchOpts)
        .then(r => { if (timer) clearTimeout(timer); return r; })
        .catch(err => {
          if (timer) clearTimeout(timer);
          console.warn('[Cloud API] Offline / fallback active:', err.message);
          return null;
        });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  async function apiJson(endpoint, options = {}, preferredRole) {
    const res = await sendApiRequest(endpoint, options, preferredRole);
    if (!res) {
      return {
        success: false,
        offline: true,
        message: 'Server did not respond in time (waking up or offline). Wait 10 seconds and try again.'
      };
    }
    try {
      const data = await res.json();
      if (!res.ok) {
        return { success: false, status: res.status, ...data };
      }
      return data;
    } catch (e) {
      return { success: false, status: res.status, message: `Server returned HTTP ${res.status}` };
    }
  }

  // ================= AUDIO SYNTHESIZER =================
  let audioCtx = null;
  function getAudioContext() {
    if (!audioCtx && typeof window !== 'undefined') {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) audioCtx = new AudioContextClass();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  const Sounds = {
    playIncomingOrderSiren: function() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        [0, 0.3, 0.6, 0.9].forEach((startTime, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(idx % 2 === 0 ? 880 : 660, now + startTime);
          gain.gain.setValueAtTime(0.4, now + startTime);
          gain.gain.exponentialRampToValueAtTime(0.001, now + startTime + 0.28);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + startTime);
          osc.stop(now + startTime + 0.3);
        });
      } catch (e) {}
    },
    playIncidentAlertSiren: function() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        [0, 0.16, 0.32, 0.48, 0.64, 0.80].forEach((startTime, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(idx % 2 === 0 ? 1350 : 850, now + startTime);
          osc.frequency.linearRampToValueAtTime(idx % 2 === 0 ? 1500 : 750, now + startTime + 0.14);
          gain.gain.setValueAtTime(0.65, now + startTime);
          gain.gain.exponentialRampToValueAtTime(0.01, now + startTime + 0.15);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + startTime);
          osc.stop(now + startTime + 0.16);
        });
      } catch (e) {}
    },
    playSuccessChime: function() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        [523.25, 659.25, 783.99, 1046.50].forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + (idx * 0.12));
          gain.gain.setValueAtTime(0.3, now + (idx * 0.12));
          gain.gain.exponentialRampToValueAtTime(0.001, now + (idx * 0.12) + 0.35);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + (idx * 0.12));
          osc.stop(now + (idx * 0.12) + 0.38);
        });
      } catch (e) {}
    },
    playRiderAlert: function() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        [0, 0.15, 0.3].forEach((startTime) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'square';
          osc.frequency.setValueAtTime(1050, now + startTime);
          gain.gain.setValueAtTime(0.25, now + startTime);
          gain.gain.exponentialRampToValueAtTime(0.001, now + startTime + 0.1);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + startTime);
          osc.stop(now + startTime + 0.12);
        });
      } catch (e) {}
    },
    playBell: function() {
      try {
        const ctx = getAudioContext();
        if (!ctx) return;
        const now = ctx.currentTime;
        [880, 1174.66].forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + (idx * 0.12));
          gain.gain.setValueAtTime(0.2, now + (idx * 0.12));
          gain.gain.exponentialRampToValueAtTime(0.001, now + (idx * 0.12) + 0.3);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + (idx * 0.12));
          osc.stop(now + (idx * 0.12) + 0.35);
        });
      } catch (e) {}
    }
  };

  // ================= BROADCAST CHANNEL & STORAGE SYNC =================
  let broadcastChannel = null;
  if (typeof BroadcastChannel !== 'undefined') {
    broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
  }
  const listeners = [];

  function notifyLocalListeners(message) {
    listeners.forEach(fn => {
      try { fn(message); } catch (e) {}
    });
  }

  function emit(eventType, payload) {
    const message = { type: eventType, payload, timestamp: Date.now() };
    if (broadcastChannel) {
      try { broadcastChannel.postMessage(message); } catch (e) {}
    } else {
      writeJsonStorage('kodadeats_last_event', message);
    }
    notifyLocalListeners(message);
  }

  if (broadcastChannel) {
    broadcastChannel.onmessage = (event) => {
      if (event && event.data) notifyLocalListeners(event.data);
    };
  }

  if (!broadcastChannel && typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('storage', (e) => {
      if (e.key === 'kodadeats_last_event' && e.newValue) {
        try {
          const msg = JSON.parse(e.newValue);
          notifyLocalListeners(msg);
        } catch (err) {}
      }
    });
  }

  // ================= NOTIFICATIONS =================
  function requestNotificationPermission() {
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }

  function notifyUser(title, body, icon = 'icon-192.png') {
    try {
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        navigator.vibrate([200, 100, 200]);
      }
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, icon, badge: icon, tag: 'kodadeats_live_alert' });
      }
    } catch (e) {}
  }

  // ================= REALTIME WEBSOCKET CONNECTION =================
  let activeSocket = null;

  function joinSocketAuthRoom() {
    if (!activeSocket || !activeSocket.connected) return;
    const token = getAuthToken();
    if (token) {
      activeSocket.emit('AUTH_JOIN', { token });
    }
  }

  function bindSocketListeners() {
    if (typeof io === 'undefined' || activeSocket) return;
    try {
      const socket = io();
      activeSocket = socket;

      socket.on('connect', () => {
        console.log('[Socket.io] Connected to 24/7 Kodad Engine');
        joinSocketAuthRoom();
        emit('CONNECTION_STATUS', { online: true });
      });

      socket.on('disconnect', () => {
        emit('CONNECTION_STATUS', { online: false });
      });

      socket.on('ORDER_PLACED', (order) => {
        const local = getAllOrders();
        if (!local.find(o => o.id === order.id)) {
          local.unshift(order);
          saveAllOrders(local);
          notifyLocalListeners({ type: 'ORDER_PLACED', payload: order, timestamp: Date.now() });
        }
      });

      socket.on('ORDER_UPDATED', (order) => {
        const local = getAllOrders();
        const idx = local.findIndex(o => o.id === order.id);
        if (idx !== -1) local[idx] = order;
        else local.unshift(order);
        saveAllOrders(local);
        notifyLocalListeners({ type: 'ORDER_UPDATED', payload: order, timestamp: Date.now() });
        notifyLocalListeners({ type: order.status, payload: order, timestamp: Date.now() });
      });

      socket.on('DELIVERED', (order) => {
        notifyLocalListeners({ type: 'ORDER_DELIVERED', payload: order, timestamp: Date.now() });
      });

      socket.on('RESTAURANT_SAVED', (rest) => {
        if (!rest || !rest.id || isPendingWrite(`rest:${rest.id}`)) return;
        applyRestaurantOverrideLocally(rest);
        notifyLocalListeners({ type: 'RESTAURANT_SAVED', payload: rest, timestamp: Date.now() });
      });

      socket.on('RESTAURANT_STATUS_CHANGED', (data) => {
        if (!data || !data.restId || isPendingWrite(`status:${data.restId}`)) return;
        const map = readJsonStorage(STORAGE_KEY_REST_STATUS, {});
        map[data.restId] = !!data.isOpen;
        writeJsonStorage(STORAGE_KEY_REST_STATUS, map);
        notifyLocalListeners({ type: 'RESTAURANT_STATUS_CHANGED', payload: data, timestamp: Date.now() });
      });

      socket.on('RESTAURANT_DELETED', (data) => {
        if (!data || !data.id) return;
        applyRestaurantDeleteLocally(data.id);
        notifyLocalListeners({ type: 'RESTAURANT_DELETED', payload: data, timestamp: Date.now() });
      });

      socket.on('PRODUCT_SAVED', (prod) => {
        if (!prod || !prod.id || isPendingWrite(`prod:${prod.id}`)) return;
        applyProductOverrideLocally(prod);
        notifyLocalListeners({ type: 'PRODUCT_SAVED', payload: prod, timestamp: Date.now() });
      });

      socket.on('PRODUCT_DELETED', (data) => {
        if (!data || !data.id) return;
        applyProductDeleteLocally([data.id]);
        notifyLocalListeners({ type: 'PRODUCT_DELETED', payload: data, timestamp: Date.now() });
      });

      socket.on('PRODUCTS_DELETED', (data) => {
        if (data && Array.isArray(data.ids)) {
          applyProductDeleteLocally(data.ids);
          notifyLocalListeners({ type: 'PRODUCTS_DELETED', payload: data, timestamp: Date.now() });
        }
      });

      socket.on('CONFIG_UPDATED', () => {
        syncCloudCatalog();
      });

      socket.on('CAPTAINS_UPDATED', (caps) => {
        if (Array.isArray(caps)) {
          writeJsonStorage(STORAGE_KEY_CAPTAINS, caps);
          notifyLocalListeners({ type: 'CAPTAINS_UPDATED', payload: caps, timestamp: Date.now() });
        }
      });

      socket.on('ADMIN_INCIDENT_ALERT', (alertPayload) => {
        if (alertPayload) {
          notifyLocalListeners({ type: 'ADMIN_INCIDENT_ALERT', payload: alertPayload, timestamp: Date.now() });
        }
      });
    } catch (e) {
      console.warn('[Socket.io] Fallback to cloud polling:', e);
    }
  }

  // Dynamically load Socket.io client when running on HTTP/Node server if not already loaded
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (typeof io !== 'undefined') {
      bindSocketListeners();
    } else if (window.location && window.location.protocol && window.location.protocol.startsWith('http')) {
      try {
        const s = document.createElement('script');
        s.src = '/socket.io/socket.io.js';
        s.async = true;
        s.onload = () => bindSocketListeners();
        s.onerror = () => {};
        document.head.appendChild(s);
      } catch (e) {}
    }
  }

  // ================= METRICS =================
  function recordAppInstall() {
    try {
      const hasRecorded = localStorage.getItem('kodadeats_install_recorded');
      let count = parseInt(localStorage.getItem(STORAGE_KEY_INSTALLS) || '0', 10);
      if (!hasRecorded) {
        count++;
        localStorage.setItem(STORAGE_KEY_INSTALLS, count.toString());
        localStorage.setItem('kodadeats_install_recorded', 'true');
      }
    } catch (e) {}
  }
  recordAppInstall();

  function getTotalInstalls() {
    const stored = parseInt(localStorage.getItem(STORAGE_KEY_INSTALLS) || '0', 10) || 0;
    const registered = getRegisteredCustomers().length;
    return Math.max(stored, registered, 1);
  }

  function getTodayMetrics() {
    const orders = getAllOrders();
    const todayDateStr = new Date().toDateString();
    const todayOrders = orders.filter(o => {
      const d = o.createdAt ? new Date(o.createdAt).toDateString() : todayDateStr;
      return d === todayDateStr;
    });
    const todayDelivered = todayOrders.filter(o => o.status === 'DELIVERED').length;
    const todayRevenue = todayOrders.reduce((sum, o) => sum + (o.total || 0), 0);
    return {
      todayCount: todayOrders.length,
      todayDelivered,
      todayRevenue,
      totalOrders: orders.length,
      totalInstalls: getTotalInstalls()
    };
  }

  // ================= TOWN SETTINGS & DYNAMIC CMS CONFIG =================
  function getCmsConfig() {
    return readJsonStorage(STORAGE_KEY_CMS_CONFIG, {});
  }

  function updateCmsConfigLocal(key, value) {
    const cfg = getCmsConfig();
    cfg[key] = value;
    writeJsonStorage(STORAGE_KEY_CMS_CONFIG, cfg);
  }

  function getTownSettings() {
    const baseUpi = (typeof KODAD_DATA !== 'undefined' && KODAD_DATA.upiConfig) ? KODAD_DATA.upiConfig : DEFAULT_TOWN_SETTINGS.upiConfig;
    const stored = readJsonStorage(STORAGE_KEY_TOWN_SETTINGS, null);
    if (stored) {
      return {
        ...DEFAULT_TOWN_SETTINGS,
        ...stored,
        announcement: { ...DEFAULT_TOWN_SETTINGS.announcement, ...(stored.announcement || {}) },
        upiConfig: { ...baseUpi, ...(stored.upiConfig || {}) }
      };
    }
    return { ...DEFAULT_TOWN_SETTINGS, upiConfig: { ...baseUpi } };
  }

  async function saveTownSettings(newSettings) {
    const current = getTownSettings();
    const merged = {
      ...current,
      ...newSettings,
      announcement: { ...current.announcement, ...(newSettings.announcement || {}) },
      upiConfig: { ...current.upiConfig, ...(newSettings.upiConfig || {}) },
      updatedAt: Date.now()
    };
    markPendingWrite('config:townSettings');
    writeJsonStorage(STORAGE_KEY_TOWN_SETTINGS, merged);
    if (typeof KODAD_DATA !== 'undefined') {
      KODAD_DATA.upiConfig = merged.upiConfig;
    }
    emit('TOWN_SETTINGS_UPDATED', merged);
    emit('CONFIG_UPDATED', { key: 'townSettings', value: merged });

    const res = await apiJson('/api/catalog-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'townSettings', value: merged })
    }, 'admin');
    return { ...res, settings: merged };
  }

  async function saveCatalogConfig(key, value) {
    markPendingWrite(`config:${key}`);
    if (key === 'townSettings') return saveTownSettings(value);
    updateCmsConfigLocal(key, value);
    if (typeof KODAD_DATA !== 'undefined') {
      KODAD_DATA[key] = value;
    }
    emit('CONFIG_UPDATED', { key, value });
    return await apiJson('/api/catalog-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, value })
    }, 'admin');
  }

  function getBanners() {
    const cfg = getCmsConfig();
    if (Array.isArray(cfg.banners)) return cfg.banners;
    return (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.banners)) ? KODAD_DATA.banners : [];
  }
  function saveBanners(list) { return saveCatalogConfig('banners', list); }

  function getCravings() {
    const cfg = getCmsConfig();
    if (Array.isArray(cfg.cravingsShowcase)) return cfg.cravingsShowcase;
    return (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.cravingsShowcase)) ? KODAD_DATA.cravingsShowcase : [];
  }
  function saveCravings(list) { return saveCatalogConfig('cravingsShowcase', list); }

  function getCategories() {
    const cfg = getCmsConfig();
    if (Array.isArray(cfg.categories)) return cfg.categories;
    return (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.categories)) ? KODAD_DATA.categories : [];
  }
  function saveCategories(list) { return saveCatalogConfig('categories', list); }

  function getLandmarks() {
    const cfg = getCmsConfig();
    if (Array.isArray(cfg.landmarks)) return cfg.landmarks;
    return (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.landmarks)) ? KODAD_DATA.landmarks : [];
  }
  function saveLandmarks(list) { return saveCatalogConfig('landmarks', list); }

  function getCoupons() {
    const cfg = getCmsConfig();
    if (Array.isArray(cfg.coupons)) return cfg.coupons;
    return (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.coupons)) ? KODAD_DATA.coupons : [];
  }
  function saveCoupons(list) { return saveCatalogConfig('coupons', list); }

  // ================= CLOUD IMAGE UPLOAD =================
  async function uploadImageToCloud(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string') return { success: false, message: 'No image data' };
    if (!dataUrl.startsWith('data:image/')) {
      return { success: true, url: dataUrl };
    }
    const res = await apiJson('/api/upload-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataUrl })
    });
    if (res && res.success && res.url) {
      return { success: true, url: res.url, id: res.id };
    }
    // Offline fallback only
    return { success: false, offlineFallback: true, url: dataUrl, message: res?.message || 'Upload fallback' };
  }

  // ================= USER AUTH, SERVER OTP & ADMIN GATE =================
  function getCurrentUser() {
    return readJsonStorage(STORAGE_KEY_CURRENT_USER, null);
  }

  function setCurrentUser(user) {
    writeJsonStorage(STORAGE_KEY_CURRENT_USER, user);
    emit('USER_LOGGED_IN', user);
  }

  function logoutUser() {
    try {
      localStorage.removeItem(STORAGE_KEY_CURRENT_USER);
      localStorage.removeItem(STORAGE_KEY_ORDERS);
      localStorage.removeItem(STORAGE_KEY_ACTIVE_ORDER);
      setAuthToken('customer', '');
      emit('USER_LOGGED_OUT', null);
    } catch (e) {}
  }

  async function generateOtp(phone) {
    if (!phone) return { success: false, message: 'Phone number required' };
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10) return { success: false, message: 'Enter valid 10-digit mobile number' };

    const res = await apiJson('/api/auth/send-otp-sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: cleanPhone }),
      timeoutMs: 40000
    });

    if (res && res.code) {
      showOtpBanner(cleanPhone, res.code);
    }
    return {
      success: !!(res && res.success),
      phone: cleanPhone,
      offline: !!(res && res.offline),
      smsDelivered: !!(res && res.smsDelivered),
      smsGatewayConfigured: !!(res && res.smsGatewayConfigured),
      smsError: res?.smsError || '',
      message: res?.message || 'Could not reach verification server.'
    };
  }

  function listenForWebOtp(inputElementId, onOtpReceived) {
    if (typeof window !== 'undefined' && 'OTPCredential' in window && navigator.credentials) {
      const ac = new AbortController();
      navigator.credentials.get({
        otp: { transport: ['sms'] },
        signal: ac.signal
      }).then(otp => {
        if (otp && otp.code) {
          const input = document.getElementById(inputElementId);
          if (input) input.value = otp.code;
          if (typeof onOtpReceived === 'function') onOtpReceived(otp.code);
        }
      }).catch(() => {});
    }
  }

  async function verifyOtp(phone, inputOtp, extra = {}) {
    if (!phone || !inputOtp) {
      return { success: false, message: 'Please enter mobile number and 6-digit OTP' };
    }
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const res = await apiJson('/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: cleanPhone,
        code: String(inputOtp).trim(),
        role: extra.role || 'customer',
        name: extra.name,
        vehicle: extra.vehicle,
        landmark: extra.landmark,
        address: extra.address,
        restId: extra.restId
      }),
      timeoutMs: 30000
    });

    if (res && res.success && res.token) {
      const role = extra.role || 'customer';
      setAuthToken(role, res.token);
      if (role === 'customer' && res.user) {
        saveCustomerProfile(res.user);
      } else if (role === 'captain' && res.captain) {
        setCurrentCaptain(res.captain);
      }
      return res;
    }
    return { success: false, message: res?.message || 'Incorrect or expired OTP!' };
  }

  async function loginWithPartnerPin(payload) {
    const res = await apiJson('/api/auth/partner-pin-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 30000
    });
    if (res && res.success && res.token) {
      setAuthToken(payload.role || 'restaurant', res.token);
      if (payload.role === 'captain' && res.captain) {
        setCurrentCaptain(res.captain);
      }
    }
    return res;
  }

  async function selectKitchenAccount(restId) {
    if (!restId) return { success: false, message: 'Kitchen selection required.' };
    const res = await apiJson('/api/auth/select-kitchen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restId }),
      timeoutMs: 25000
    }, 'restaurant');
    if (res && res.success && res.token) {
      setAuthToken('restaurant', res.token);
      try {
        localStorage.setItem('kodadeats_restaurant_id', res.restId || restId);
        localStorage.removeItem(STORAGE_KEY_ORDERS);
      } catch (e) {}
      syncCloudOrders();
    }
    return res;
  }

  function clearRoleSession(role = 'customer') {
    setAuthToken(role, '');
    try { localStorage.removeItem(STORAGE_KEY_ORDERS); } catch (e) {}
    if (role === 'customer') {
      try {
        localStorage.removeItem(STORAGE_KEY_CURRENT_USER);
        localStorage.removeItem(STORAGE_KEY_ACTIVE_ORDER);
      } catch (e) {}
    } else if (role === 'captain') {
      try { localStorage.removeItem(STORAGE_KEY_CURRENT_CAPTAIN); } catch (e) {}
    } else if (role === 'restaurant') {
      try { localStorage.removeItem('kodadeats_restaurant_id'); } catch (e) {}
    }
  }

  async function verifySession(preferredRole = 'customer') {
    const token = getAuthToken(preferredRole);
    if (!token) return { valid: false, reason: 'missing_token' };
    const res = await sendApiRequest('/api/auth/session', { method: 'GET', timeoutMs: 12000 }, preferredRole);
    if (!res) {
      // Offline / cold-start: accept syntactically valid signed token locally so returning users stay logged in
      return { valid: token.includes('.'), offline: true };
    }
    if (res.status === 401 || res.status === 403) {
      clearRoleSession(preferredRole);
      return { valid: false, reason: 'unauthorized' };
    }
    if (!res.ok) {
      return { valid: token.includes('.'), fallback: true };
    }
    try {
      const data = await res.json();
      if (data && data.success && data.session) {
        if (data.refreshedToken) {
          setAuthToken(preferredRole, data.refreshedToken);
        }
        if (preferredRole === 'customer' && data.user) {
          writeJsonStorage(STORAGE_KEY_CURRENT_USER, { ...data.user, isLoggedIn: true });
        } else if (preferredRole === 'captain' && data.captain) {
          setCurrentCaptain(data.captain);
        }
        return {
          valid: true,
          session: data.session,
          user: data.user,
          captain: data.captain,
          restaurant: data.restaurant,
          ownedRestaurants: data.ownedRestaurants
        };
      }
    } catch (e) {}
    return { valid: token.includes('.') };
  }

  function showOtpBanner(phone, code) {
    if (typeof document === 'undefined' || !code) return;
    const existing = document.getElementById('kodadOtpToast');
    if (existing) existing.remove();

    const banner = document.createElement('div');
    banner.id = 'kodadOtpToast';
    banner.className = 'fixed top-4 inset-x-4 sm:inset-x-auto sm:right-4 z-[200] max-w-sm bg-slate-950 text-white p-4 rounded-3xl shadow-2xl border-2 border-emerald-500 space-y-2.5 font-sans';
    banner.innerHTML = `
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2">
          <div class="w-8 h-8 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center text-base">💬</div>
          <div>
            <span class="text-[10px] font-black uppercase tracking-wider text-emerald-400 block">Dev SMS Verification</span>
            <h5 class="text-xs font-bold text-slate-200">OTP for +91 ${escapeHtml(phone)}</h5>
          </div>
        </div>
        <button onclick="this.parentElement.parentElement.remove()" class="text-slate-400 hover:text-white text-xs w-6 h-6 rounded-full bg-slate-800 flex items-center justify-center">✕</button>
      </div>
      <div class="bg-slate-900/90 p-3 rounded-2xl border border-slate-800 text-center">
        <span class="text-3xl font-black text-amber-300 tracking-widest block select-all font-mono py-0.5">${escapeHtml(code)}</span>
      </div>
    `;
    document.body.appendChild(banner);
    Sounds.playBell();
    setTimeout(() => { if (banner && banner.parentElement) banner.remove(); }, 15000);
  }

  // Server-Verified Admin Session
  async function adminLogin(phone, passcode) {
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    const res = await apiJson('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: cleanPhone, passcode: String(passcode || '') }),
      timeoutMs: 25000
    });
    if (res && res.success && res.token) {
      setAuthToken('admin', res.token);
      writeJsonStorage(STORAGE_KEY_ADMIN_AUTH, {
        ...res.admin,
        loginTime: new Date().toISOString()
      });
      try { emit('ADMIN_LOGGED_IN', res.admin); } catch (e) {}
      try { syncCloudOrders(); } catch (e) {}
      try { syncCloudCatalog(); } catch (e) {}
    }
    return res;
  }

  async function verifyAdminSession() {
    const token = getAuthToken('admin');
    if (!token) return { success: false };
    const res = await apiJson('/api/admin/verify-session', {}, 'admin');
    if (!res || !res.success) {
      if (res && (res.status === 401 || res.status === 403)) {
        logoutAdmin();
      }
      return { success: false };
    }
    return res;
  }

  function getAdminSession() {
    const token = getAuthToken('admin');
    if (!token) return null;
    return readJsonStorage(STORAGE_KEY_ADMIN_AUTH, null);
  }

  function logoutAdmin() {
    try {
      localStorage.removeItem(STORAGE_KEY_ADMIN_AUTH);
      setAuthToken('admin', '');
      emit('ADMIN_LOGGED_OUT', null);
    } catch (e) {}
  }

  // ================= CUSTOMERS CRM =================
  function getRegisteredCustomers() {
    return readJsonStorage(STORAGE_KEY_CUSTOMERS, []);
  }

  function getCustomerByPhone(phone) {
    if (!phone) return null;
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    return getRegisteredCustomers().find(c => c.phone === cleanPhone) || null;
  }

  function getLastPortal() {
    try { return localStorage.getItem('kodadeats_last_portal') || ''; } catch (e) { return ''; }
  }

  function setLastPortal(portal = '') {
    try {
      if (portal) localStorage.setItem('kodadeats_last_portal', portal);
      else localStorage.removeItem('kodadeats_last_portal');
    } catch (e) {}
  }

  function saveCustomerProfile(profile) {
    if (!profile || !profile.phone) return null;
    const cleanPhone = profile.phone.replace(/\D/g, '').slice(-10);
    const customers = getRegisteredCustomers();
    const idx = customers.findIndex(c => c.phone === cleanPhone);
    const fullProfile = {
      phone: cleanPhone,
      name: profile.name || 'Customer (' + cleanPhone.slice(-4) + ')',
      email: profile.email || `${cleanPhone}@kodadeats.com`,
      address: profile.address || 'Kodad',
      landmark: profile.landmark || 'Balaji Nagar, Kodad',
      role: 'customer',
      isLoggedIn: true,
      lastActive: new Date().toISOString()
    };
    if (idx >= 0) customers[idx] = { ...customers[idx], ...fullProfile };
    else customers.push(fullProfile);
    writeJsonStorage(STORAGE_KEY_CUSTOMERS, customers);
    setCurrentUser(fullProfile);
    if (getAuthToken('customer')) {
      apiJson('/api/auth/customer-profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: fullProfile.name,
          address: fullProfile.address,
          landmark: fullProfile.landmark,
          email: fullProfile.email
        }),
        timeoutMs: 15000
      }, 'customer').catch(() => {});
    }
    return fullProfile;
  }

  // ================= CAPTAINS MANAGEMENT =================
  function getCaptains() {
    return readJsonStorage(STORAGE_KEY_CAPTAINS, []);
  }

  function saveCaptains(captains) {
    writeJsonStorage(STORAGE_KEY_CAPTAINS, captains);
    emit('CAPTAINS_UPDATED', captains);
  }

  async function registerCaptain(data) {
    const cleanPhone = (data.phone || '').replace(/\D/g, '').slice(-10);
    const res = await apiJson('/api/captains', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...data, phone: cleanPhone })
    }, 'admin');

    if (res && res.success && res.data) {
      const list = getCaptains();
      const idx = list.findIndex(c => c.id === res.data.id);
      if (idx >= 0) list[idx] = res.data;
      else list.push(res.data);
      saveCaptains(list);
      return res.data;
    }

    if (res && !res.offline) {
      return { error: true, status: res.status, message: res.message || 'Could not save captain.' };
    }

    // Fallback offline registration
    const captains = getCaptains();
    let cap = captains.find(c => c.phone === cleanPhone);
    if (!cap) {
      let nextNum = 1001;
      const existingNums = captains.map(c => parseInt((c.id || '').replace(/\D/g, ''), 10)).filter(n => !isNaN(n) && n >= 1000);
      if (existingNums.length > 0) nextNum = Math.max(...existingNums) + 1;
      cap = {
        id: 'CAP-' + nextNum,
        name: data.name || `Captain ${nextNum}`,
        phone: cleanPhone,
        vehicle: data.vehicle || 'Hero Splendor (Kodad)',
        rating: 5.0,
        ordersCompleted: 0,
        earningsTotal: 0,
        isOnDuty: true,
        registeredAt: new Date().toISOString()
      };
      captains.push(cap);
    } else {
      Object.assign(cap, data);
    }
    saveCaptains(captains);
    return cap;
  }

  async function setCaptainDutyStatus(captainId, isOnDuty) {
    const captains = getCaptains();
    const cap = captains.find(c => c.id === captainId);
    if (cap) {
      cap.isOnDuty = !!isOnDuty;
      saveCaptains(captains);
      const current = getCurrentCaptain();
      if (current && current.id === captainId) {
        current.isOnDuty = !!isOnDuty;
        setCurrentCaptain(current);
      }
    }
    await apiJson(`/api/captains/${captainId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isOnDuty: !!isOnDuty })
    });
    return cap;
  }

  async function deleteCaptain(captainId) {
    const list = getCaptains().filter(c => c.id !== captainId);
    saveCaptains(list);
    await apiJson(`/api/captains/${captainId}`, { method: 'DELETE' }, 'admin');
    return true;
  }

  function getCurrentCaptain() {
    try {
      const tabCapId = sessionStorage.getItem('kodadeats_tab_captain_id');
      if (tabCapId) {
        const cap = getCaptains().find(c => c.id === tabCapId);
        if (cap) return cap;
      }
      return readJsonStorage(STORAGE_KEY_CURRENT_CAPTAIN, null);
    } catch (e) {
      return null;
    }
  }

  function setCurrentCaptain(captain) {
    try {
      if (captain) {
        sessionStorage.setItem('kodadeats_tab_captain_id', captain.id);
        writeJsonStorage(STORAGE_KEY_CURRENT_CAPTAIN, captain);
      } else {
        sessionStorage.removeItem('kodadeats_tab_captain_id');
        localStorage.removeItem(STORAGE_KEY_CURRENT_CAPTAIN);
      }
      emit('CAPTAIN_LOGGED_IN', captain);
    } catch (e) {}
  }

  function logoutCaptain() {
    try {
      sessionStorage.removeItem('kodadeats_tab_captain_id');
      localStorage.removeItem(STORAGE_KEY_CURRENT_CAPTAIN);
      localStorage.removeItem(STORAGE_KEY_ORDERS);
      setAuthToken('captain', '');
      emit('CAPTAIN_LOGGED_OUT', null);
    } catch (e) {}
  }

  function getCaptainById(id) {
    return getCaptains().find(c => c.id === id) || null;
  }

  function getCaptainByPhone(phone) {
    const cleanPhone = (phone || '').replace(/\D/g, '').slice(-10);
    return getCaptains().find(c => c.phone === cleanPhone) || null;
  }

  function switchCaptain(idOrPhone) {
    const captains = getCaptains();
    const clean = String(idOrPhone || '').trim();
    const cleanPhone = clean.replace(/\D/g, '').slice(-10);
    const cap = captains.find(c => c.id === clean || (cleanPhone && c.phone === cleanPhone));
    if (cap) {
      setCurrentCaptain(cap);
      return cap;
    }
    return null;
  }

  // ================= DELTA OVERRIDES HELPERS (RESTAURANTS & PRODUCTS) =================
  function getDeletedRestIds() {
    const arr = readJsonStorage(STORAGE_KEY_DELETED_REST_IDS, []);
    return new Set(Array.isArray(arr) ? arr : []);
  }

  function getDeletedProductIds() {
    const arr = readJsonStorage(STORAGE_KEY_DELETED_PRODUCT_IDS, []);
    return new Set(Array.isArray(arr) ? arr : []);
  }

  function applyRestaurantOverrideLocally(rest) {
    if (!rest || !rest.id) return;
    const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
    overrides[rest.id] = { ...(overrides[rest.id] || {}), ...rest };
    writeJsonStorage(STORAGE_KEY_REST_OVERRIDES, overrides);

    const delSet = getDeletedRestIds();
    if (delSet.has(rest.id)) {
      delSet.delete(rest.id);
      writeJsonStorage(STORAGE_KEY_DELETED_REST_IDS, Array.from(delSet));
    }

    if (rest.isOpen !== undefined) {
      const statusMap = readJsonStorage(STORAGE_KEY_REST_STATUS, {});
      statusMap[rest.id] = !!rest.isOpen;
      writeJsonStorage(STORAGE_KEY_REST_STATUS, statusMap);
    }
  }

  function applyRestaurantDeleteLocally(id) {
    const delSet = getDeletedRestIds();
    delSet.add(id);
    writeJsonStorage(STORAGE_KEY_DELETED_REST_IDS, Array.from(delSet));

    const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
    if (overrides[id]) {
      delete overrides[id];
      writeJsonStorage(STORAGE_KEY_REST_OVERRIDES, overrides);
    }
  }

  function applyProductOverrideLocally(prod) {
    if (!prod || !prod.id) return;
    const overrides = readJsonStorage(STORAGE_KEY_PROD_OVERRIDES, {});
    overrides[prod.id] = { ...(overrides[prod.id] || {}), ...prod };
    writeJsonStorage(STORAGE_KEY_PROD_OVERRIDES, overrides);

    const delSet = getDeletedProductIds();
    if (delSet.has(prod.id)) {
      delSet.delete(prod.id);
      writeJsonStorage(STORAGE_KEY_DELETED_PRODUCT_IDS, Array.from(delSet));
    }
  }

  function applyProductDeleteLocally(ids) {
    const delSet = getDeletedProductIds();
    const overrides = readJsonStorage(STORAGE_KEY_PROD_OVERRIDES, {});
    ids.forEach(id => {
      delSet.add(id);
      if (overrides[id]) delete overrides[id];
    });
    writeJsonStorage(STORAGE_KEY_DELETED_PRODUCT_IDS, Array.from(delSet));
    writeJsonStorage(STORAGE_KEY_PROD_OVERRIDES, overrides);
  }

  // ================= RESTAURANTS CRUD =================
  function getRestaurantStatus(restId, defaultOpen = true) {
    const map = readJsonStorage(STORAGE_KEY_REST_STATUS, {});
    if (map[restId] !== undefined) return !!map[restId];
    return defaultOpen;
  }

  async function setRestaurantStatus(restId, isOpen) {
    markPendingWrite(`status:${restId}`);
    const map = readJsonStorage(STORAGE_KEY_REST_STATUS, {});
    map[restId] = !!isOpen;
    writeJsonStorage(STORAGE_KEY_REST_STATUS, map);

    const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
    if (overrides[restId]) {
      overrides[restId].isOpen = !!isOpen;
      overrides[restId].updatedAt = Date.now();
      writeJsonStorage(STORAGE_KEY_REST_OVERRIDES, overrides);
    }

    emit('RESTAURANT_STATUS_CHANGED', { restId, isOpen: !!isOpen });
    const res = await apiJson(`/api/restaurants/${restId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isOpen: !!isOpen })
    });
    return res;
  }

  function getRestaurants() {
    const baseList = (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.restaurants)) ? KODAD_DATA.restaurants : [];
    const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
    const deletedIds = getDeletedRestIds();
    const map = new Map();

    baseList.forEach(r => {
      if (!deletedIds.has(r.id)) map.set(r.id, { ...r });
    });

    Object.values(overrides).forEach(r => {
      if (r && r.id && !deletedIds.has(r.id)) {
        const base = map.get(r.id) || {};
        map.set(r.id, { ...base, ...r });
      }
    });

    return Array.from(map.values()).map(r => ({
      ...r,
      isOpen: getRestaurantStatus(r.id, r.isOpen !== false)
    }));
  }

  function saveRestaurant(data) {
    const list = getRestaurants();
    const existing = data.id ? (list.find(r => r.id === data.id) || {}) : {};
    const id = data.id || ('rest-kodad-' + Date.now());
    const now = Date.now();

    const newRest = {
      ...existing,
      ...data,
      id,
      name: data.name || existing.name || 'Partner Kitchen',
      category: data.category || existing.category || 'restaurants',
      location: data.location || existing.location || 'Kodad',
      phone: data.phone !== undefined ? data.phone : (existing.phone || '9640103505'),
      ownerName: data.ownerName || existing.ownerName || 'Partner Owner',
      cuisine: data.cuisine || existing.cuisine || 'Multi-Cuisine',
      timings: data.timings || existing.timings || '10:00 AM - 10:30 PM',
      rating: data.rating !== undefined ? Number(data.rating) : (existing.rating || 4.8),
      deliveryTime: data.deliveryTime || existing.deliveryTime || '20-25 mins',
      distance: data.distance || existing.distance || '1.0 km',
      badge: data.badge !== undefined ? data.badge : (existing.badge || 'Verified Partner'),
      isVeg: data.isVeg !== undefined ? !!data.isVeg : !!existing.isVeg,
      isOpen: data.isOpen !== undefined ? !!data.isOpen : (existing.isOpen !== false),
      image: data.image || existing.image || 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?auto=format&fit=crop&w=600&q=80',
      lat: data.lat !== undefined ? Number(data.lat) : (existing.lat || 16.9972),
      lng: data.lng !== undefined ? Number(data.lng) : (existing.lng || 79.9678),
      updatedAt: now
    };

    markPendingWrite(`rest:${id}`);
    applyRestaurantOverrideLocally(newRest);

    // Sync restName onto existing product overrides belonging to this restaurant
    const prodOverrides = readJsonStorage(STORAGE_KEY_PROD_OVERRIDES, {});
    let touchedProds = false;
    Object.values(prodOverrides).forEach(p => {
      if (p && p.restId === id) {
        p.restName = newRest.name;
        touchedProds = true;
      }
    });
    if (touchedProds) writeJsonStorage(STORAGE_KEY_PROD_OVERRIDES, prodOverrides);

    emit('RESTAURANT_SAVED', newRest);

    const syncPromise = apiJson('/api/restaurants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newRest)
    }, 'admin');

    newRest._syncPromise = syncPromise;
    return newRest;
  }

  async function saveRestaurantAsync(data) {
    const saved = saveRestaurant(data);
    const res = await saved._syncPromise;
    if (res && !res.success && !res.offline) {
      try {
        const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
        if (overrides[saved.id]) {
          delete overrides[saved.id];
          writeJsonStorage(STORAGE_KEY_REST_OVERRIDES, overrides);
        }
        syncCloudCatalog();
      } catch (e) {}
    }
    return { restaurant: saved, cloud: res };
  }

  async function deleteRestaurant(id) {
    markPendingWrite(`rest:${id}`);
    applyRestaurantDeleteLocally(id);
    emit('RESTAURANT_DELETED', { id });
    return await apiJson(`/api/restaurants/${id}`, { method: 'DELETE' }, 'admin');
  }

  // ================= PRODUCTS CRUD =================
  function getProducts() {
    const baseList = (typeof KODAD_DATA !== 'undefined' && Array.isArray(KODAD_DATA.products)) ? KODAD_DATA.products : [];
    const overrides = readJsonStorage(STORAGE_KEY_PROD_OVERRIDES, {});
    const deletedIds = getDeletedProductIds();
    const map = new Map();

    baseList.forEach(p => {
      if (!deletedIds.has(p.id)) map.set(p.id, { ...p });
    });

    Object.values(overrides).forEach(p => {
      if (p && p.id && !deletedIds.has(p.id)) {
        map.set(p.id, { ...(map.get(p.id) || {}), ...p });
      }
    });

    // Resolve dynamic restaurant names automatically
    const restLookup = new Map();
    try {
      getRestaurants().forEach(r => restLookup.set(r.id, r.name));
    } catch (e) {}

    return Array.from(map.values()).map(p => ({
      ...p,
      restName: restLookup.get(p.restId) || p.restName || 'Partner Kitchen'
    }));
  }

  function saveProduct(data) {
    const list = getProducts();
    const existing = data.id ? (list.find(p => p.id === data.id) || {}) : {};
    const id = data.id || ('dish-kodad-' + Date.now());
    const now = Date.now();

    const price = Number(data.price !== undefined ? data.price : existing.price) || 100;
    const origPrice = data.originalPrice !== undefined
      ? (data.originalPrice ? Number(data.originalPrice) : null)
      : (existing.originalPrice || null);

    const isVeg = data.isVeg !== undefined ? !!data.isVeg : (existing.isVeg !== undefined ? !!existing.isVeg : true);

    const newProd = {
      ...existing,
      ...data,
      id,
      restId: data.restId || existing.restId,
      restName: data.restName || existing.restName || 'Partner Kitchen',
      category: data.category || existing.category || 'biryani',
      name: data.name || existing.name || 'Dish Item',
      price,
      originalPrice: origPrice,
      isVeg,
      rating: data.rating !== undefined ? Number(data.rating) : (existing.rating || 4.8),
      isFrequentlyOrdered: data.isFrequentlyOrdered !== undefined ? !!data.isFrequentlyOrdered : !!existing.isFrequentlyOrdered,
      description: data.description !== undefined ? data.description : (existing.description || 'Freshly prepared hot & delicious.'),
      badge: data.badge !== undefined ? data.badge : (existing.badge || (isVeg ? 'Pure Veg' : 'Bestseller')),
      inStock: data.inStock !== undefined ? !!data.inStock : (existing.inStock !== false),
      image: data.image || existing.image || 'https://images.unsplash.com/photo-1546833999-b9f581a1996d?auto=format&fit=crop&w=600&q=80',
      updatedAt: now
    };

    markPendingWrite(`prod:${id}`);
    applyProductOverrideLocally(newProd);
    emit('PRODUCT_SAVED', newProd);

    const syncPromise = apiJson('/api/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newProd)
    });

    newProd._syncPromise = syncPromise;
    return newProd;
  }

  async function saveProductAsync(data) {
    const saved = saveProduct(data);
    const res = await saved._syncPromise;
    return { product: saved, cloud: res };
  }

  async function deleteProduct(id) {
    markPendingWrite(`prod:${id}`);
    applyProductDeleteLocally([id]);
    emit('PRODUCT_DELETED', { id });
    return await apiJson(`/api/products/${id}`, { method: 'DELETE' }, 'admin');
  }

  async function deleteProducts(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return { success: true };
    ids.forEach(id => markPendingWrite(`prod:${id}`));
    applyProductDeleteLocally(ids);
    emit('PRODUCTS_DELETED', { ids });
    return await apiJson('/api/products/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    }, 'admin');
  }

  // ================= ORDERS DATABASE & LIFECYCLE =================
  function getAllOrders() {
    return readJsonStorage(STORAGE_KEY_ORDERS, []);
  }

  function getOrderById(id) {
    return getAllOrders().find(o => o.id === id) || null;
  }

  function saveAllOrders(orders) {
    writeJsonStorage(STORAGE_KEY_ORDERS, orders);
  }

  function upsertOrder(order) {
    const orders = getAllOrders();
    const idx = orders.findIndex(o => o.id === order.id);
    if (idx >= 0) orders[idx] = order;
    else orders.unshift(order);
    saveAllOrders(orders);
    return order;
  }

  function placeOrder(orderData) {
    const orderId = 'KD-' + Math.floor(1000 + Math.random() * 9000);
    const deliveryOtp = orderData.deliveryOtp || Math.floor(1000 + Math.random() * 9000).toString();
    const town = getTownSettings();
    const delFee = orderData.deliveryFee !== undefined ? orderData.deliveryFee : town.deliveryFee;

    const newOrder = {
      id: orderId,
      deliveryOtp,
      createdAt: new Date().toISOString(),
      timeFormatted: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: 'PLACED',
      customer: orderData.customer,
      restaurant: orderData.restaurant,
      items: orderData.items,
      subtotal: orderData.subtotal,
      deliveryFee: delFee,
      packagingFee: 0,
      discount: orderData.discount || 0,
      couponCode: orderData.couponCode || '',
      total: orderData.total,
      paymentMethod: orderData.paymentMethod || 'Cash on Delivery (COD)',
      paymentStatus: orderData.paymentStatus || (orderData.paymentMethod === 'Cash on Delivery (COD)' ? 'Pending' : 'Paid Online (UPI)'),
      paymentId: orderData.paymentId,
      paymentVerificationToken: orderData.paymentVerificationToken,
      notes: orderData.notes || '',
      captain: null,
      history: [
        { status: 'PLACED', title: 'Order Received in Kodad', time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
      ]
    };

    upsertOrder(newOrder);
    try { localStorage.setItem(STORAGE_KEY_ACTIVE_ORDER, orderId); } catch (e) {}

    apiJson('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newOrder)
    }, 'customer').then(res => {
      if (res && res.success && res.order) {
        upsertOrder(res.order);
        try { localStorage.setItem(STORAGE_KEY_ACTIVE_ORDER, res.order.id); } catch (e) {}
        emit('ORDER_UPDATED', res.order);
      }
    });

    Sounds.playSuccessChime();
    emit('ORDER_PLACED', newOrder);
    return newOrder;
  }

  function updateOrderStatus(orderId, newStatus, extraData = {}) {
    const order = getOrderById(orderId);
    if (!order) return null;
    const oldStatus = order.status;
    order.status = newStatus;
    order.updatedAt = Date.now();
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: newStatus,
      title: extraData.title || `Status updated to ${newStatus.replace('_', ' ')}`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    Object.assign(order, extraData);
    upsertOrder(order);

    emit('ORDER_UPDATED', order);
    emit('ORDER_STATUS_CHANGED', { orderId, oldStatus, newStatus, order });
    emit(newStatus, order);

    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus, ...extraData })
    });
    return order;
  }

  function acceptOrder(orderId, prepTimeMinutes = 20) {
    const order = getOrderById(orderId);
    if (!order) return null;
    order.status = 'ACCEPTED';
    order.prepTime = prepTimeMinutes;
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'ACCEPTED',
      title: `Accepted by Kitchen (Prep: ~${prepTimeMinutes} mins)`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ACCEPTED', prepTime: prepTimeMinutes })
    });
    emit('ORDER_ACCEPTED', order);
    return order;
  }

  function assignCaptain(orderId, captainId) {
    const order = getOrderById(orderId);
    if (!order) return null;
    const captain = getCaptains().find(c => c.id === captainId);
    if (!captain) return null;
    order.status = 'CAPTAIN_ASSIGNED';
    order.captain = { id: captain.id, name: captain.name, phone: captain.phone, vehicle: captain.vehicle };
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'CAPTAIN_ASSIGNED',
      title: `Captain Assigned: ${captain.name} (${captain.vehicle})`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CAPTAIN_ASSIGNED', captain: order.captain })
    });
    Sounds.playRiderAlert();
    emit('CAPTAIN_ASSIGNED', order);
    return order;
  }

  function captainAcceptOrder(orderId, captain) {
    const order = getOrderById(orderId);
    if (!order) return null;
    order.status = 'CAPTAIN_ASSIGNED';
    order.captain = { id: captain.id, name: captain.name, phone: captain.phone, vehicle: captain.vehicle };
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'CAPTAIN_ASSIGNED',
      title: `Accepted by Captain: ${captain.name} (${captain.vehicle})`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CAPTAIN_ASSIGNED', captain: order.captain })
    }, 'captain');
    Sounds.playRiderAlert();
    emit('CAPTAIN_ASSIGNED', order);
    emit('ORDER_UPDATED', order);
    return order;
  }

  function captainDeclineOrder(orderId, captainId) {
    const order = getOrderById(orderId);
    if (!order) return null;
    if (!order.declinedCaptains) order.declinedCaptains = [];
    if (!order.declinedCaptains.includes(captainId)) order.declinedCaptains.push(captainId);
    upsertOrder(order);
    emit('ORDER_DECLINED_BY_CAPTAIN', { orderId, captainId });
    return order;
  }

  function markPickedUp(orderId) {
    const order = getOrderById(orderId);
    if (!order) return null;
    order.status = 'PICKED_UP';
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'PICKED_UP',
      title: 'Order Picked Up - Captain En Route to Customer',
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'PICKED_UP' })
    });
    Sounds.playRiderAlert();
    emit('ORDER_PICKED_UP', order);
    return order;
  }

  function markDelivered(orderId) {
    const order = getOrderById(orderId);
    if (!order) return null;
    const payout = getTownSettings().captainPayout || 30;
    order.status = 'DELIVERED';
    order.paymentStatus = 'Paid';
    order.deliveredAt = new Date().toISOString();
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'DELIVERED',
      title: 'Order Delivered Successfully to Customer!',
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });

    if (order.captain && order.captain.id) {
      const captains = getCaptains();
      const cap = captains.find(c => c.id === order.captain.id);
      if (cap) {
        cap.ordersCompleted = (cap.ordersCompleted || 0) + 1;
        cap.earningsTotal = (cap.earningsTotal || 0) + payout;
        saveCaptains(captains);
        const currentCap = getCurrentCaptain();
        if (currentCap && currentCap.id === cap.id) setCurrentCaptain(cap);
      }
    }

    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'DELIVERED' })
    }, 'admin');
    Sounds.playSuccessChime();
    emit('ORDER_DELIVERED', order);
    emit('ORDER_UPDATED', order);
    return order;
  }

  // Server-Enforced Doorstep Delivery Confirmation OTP
  async function verifyAndDeliverOrder(orderId, enteredOtp) {
    const res = await apiJson(`/api/orders/${orderId}/verify-delivery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ otp: String(enteredOtp || '').trim() })
    }, 'captain');

    if (res && res.offline) {
      // Fallback only if completely offline & local order exists with OTP
      const localOrder = getOrderById(orderId);
      if (!localOrder) return { success: false, message: 'Order not found' };
      if (localOrder.deliveryOtp && String(enteredOtp).trim() !== String(localOrder.deliveryOtp).trim()) {
        return { success: false, message: 'Incorrect Delivery OTP!' };
      }
      return { success: true, order: markDelivered(orderId) };
    }

    if (res && res.success && res.order) {
      upsertOrder(res.order);
      Sounds.playSuccessChime();
      emit('ORDER_DELIVERED', res.order);
      emit('ORDER_UPDATED', res.order);
      syncCloudCaptains();
      return { success: true, order: res.order };
    }
    return { success: false, message: res?.message || 'Invalid Delivery OTP! Ask customer to check their screen.' };
  }

  function canCancelOrder(orderId) {
    const order = getOrderById(orderId);
    if (!order) return { allowed: false, reason: 'Order not found' };
    if (order.status === 'DELIVERED') return { allowed: false, reason: 'Order has already been delivered.' };
    if (order.status === 'CANCELLED') return { allowed: false, reason: 'Order is already cancelled.' };
    const createdTime = order.createdAt ? new Date(order.createdAt).getTime() : Date.now();
    const elapsedMinutes = (Date.now() - createdTime) / (60 * 1000);
    if (elapsedMinutes > 5) {
      return {
        allowed: false,
        reason: 'Order has already been accepted and is being prepared in the kitchen! It can no longer be cancelled.'
      };
    }
    return { allowed: true, elapsedMinutes };
  }

  function cancelOrder(orderId, reason = 'Cancelled') {
    const order = getOrderById(orderId);
    if (!order) return null;
    order.status = 'CANCELLED';
    order.cancelReason = reason;
    if (!Array.isArray(order.history)) order.history = [];
    order.history.push({
      status: 'CANCELLED',
      title: `Order Cancelled: ${reason}`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    upsertOrder(order);
    sendApiRequest(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CANCELLED', cancelReason: reason })
    });
    emit('ORDER_CANCELLED', order);
    return order;
  }

  // ================= CLOUD SYNC ENGINES =================
  function syncCloudOrders() {
    if (!getAuthToken()) return;
    sendApiRequest('/api/orders')
      .then(res => (res && res.ok && res.json) ? res.json() : null)
      .then(data => {
        if (data && data.success && Array.isArray(data.data)) {
          const prevOrders = getAllOrders();
          const prevById = new Map(prevOrders.map(o => [o.id, o]));
          const serverIds = new Set(data.data.map(o => o.id));
          const mergedCloud = data.data.map(cloudOrder => {
            const prev = prevById.get(cloudOrder.id);
            if (!prev) {
              const ageMs = cloudOrder.createdAt ? (Date.now() - new Date(cloudOrder.createdAt).getTime()) : 0;
              if (cloudOrder.status === 'PLACED' && ageMs < 30 * 60 * 1000) {
                emit('ORDER_PLACED', cloudOrder);
              } else {
                emit('ORDER_UPDATED', cloudOrder);
              }
              return cloudOrder;
            }
            if (
              prev.status !== cloudOrder.status ||
              JSON.stringify(prev.captain) !== JSON.stringify(cloudOrder.captain) ||
              prev.paymentStatus !== cloudOrder.paymentStatus
            ) {
              const nextOrder = { ...prev, ...cloudOrder };
              emit('ORDER_UPDATED', nextOrder);
              emit(cloudOrder.status, nextOrder);
              if (cloudOrder.status === 'DELIVERED') emit('ORDER_DELIVERED', nextOrder);
              return nextOrder;
            }
            return { ...prev, ...cloudOrder };
          });
          // Replace local cache strictly with server's scoped list for this role/kitchen
          if (JSON.stringify(prevOrders) !== JSON.stringify(mergedCloud) || prevOrders.some(o => !serverIds.has(o.id))) {
            saveAllOrders(mergedCloud);
          }
        }
      })
      .catch(() => {});
  }

  function syncCloudCaptains() {
    const token = getAuthToken();
    if (!token) return;
    sendApiRequest('/api/captains')
      .then(res => (res && res.ok && res.json) ? res.json() : null)
      .then(data => {
        if (data && data.success && Array.isArray(data.data)) {
          const local = getCaptains();
          if (JSON.stringify(local) !== JSON.stringify(data.data)) {
            writeJsonStorage(STORAGE_KEY_CAPTAINS, data.data);
            emit('CAPTAINS_UPDATED', data.data);
          }
        }
      })
      .catch(() => {});
  }

  function canonicalStringify(val) {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return '[' + val.map(canonicalStringify).join(',') + ']';
    const keys = Object.keys(val)
      .filter(k => k !== '_id' && k !== '__v' && k !== 'updatedAt' && k !== 'partnerPin' && val[k] !== undefined)
      .sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(val[k])).join(',') + '}';
  }

  let lastCatalogSyncSignature = '';

  function syncCloudCatalog() {
    sendApiRequest('/api/catalog-sync')
      .then(res => (res && res.ok && res.json) ? res.json() : null)
      .then(data => {
        if (!data || !data.success) return;
        const sig = canonicalStringify({
          restaurants: data.restaurants,
          products: data.products,
          deletedRestaurantIds: data.deletedRestaurantIds,
          deletedProductIds: data.deletedProductIds,
          restaurantStatus: data.restaurantStatus,
          townSettings: data.townSettings,
          banners: data.banners,
          cravingsShowcase: data.cravingsShowcase,
          categories: data.categories,
          landmarks: data.landmarks,
          coupons: data.coupons
        });
        if (sig === lastCatalogSyncSignature) return;
        lastCatalogSyncSignature = sig;

        let restChanged = false;
        let prodChanged = false;
        let configChanged = false;

        // 1. Deleted Restaurant IDs
        if (Array.isArray(data.deletedRestaurantIds)) {
          const localDelR = readJsonStorage(STORAGE_KEY_DELETED_REST_IDS, []);
          if (canonicalStringify(localDelR) !== canonicalStringify(data.deletedRestaurantIds)) {
            writeJsonStorage(STORAGE_KEY_DELETED_REST_IDS, data.deletedRestaurantIds);
            restChanged = true;
          }
        }

        // 2. Deleted Product IDs
        if (Array.isArray(data.deletedProductIds)) {
          const localDelP = readJsonStorage(STORAGE_KEY_DELETED_PRODUCT_IDS, []);
          if (canonicalStringify(localDelP) !== canonicalStringify(data.deletedProductIds)) {
            writeJsonStorage(STORAGE_KEY_DELETED_PRODUCT_IDS, data.deletedProductIds);
            prodChanged = true;
          }
        }

        // 3. Restaurant Overrides (Canonical Diff + Timestamp Merge)
        if (Array.isArray(data.restaurants)) {
          const overrides = readJsonStorage(STORAGE_KEY_REST_OVERRIDES, {});
          const delRestSet = getDeletedRestIds();
          data.restaurants.forEach(cloudRest => {
            if (!cloudRest || !cloudRest.id || delRestSet.has(cloudRest.id)) return;
            if (isPendingWrite(`rest:${cloudRest.id}`)) return;
            const localOvr = overrides[cloudRest.id];
            const cloudTs = Number(cloudRest.updatedAt) || 0;
            const localTs = Number(localOvr?.updatedAt) || 0;
            if (!localOvr || cloudTs > localTs || (cloudTs === localTs && canonicalStringify(localOvr) !== canonicalStringify(cloudRest))) {
              overrides[cloudRest.id] = { ...cloudRest };
              restChanged = true;
            }
          });
          if (restChanged) {
            writeJsonStorage(STORAGE_KEY_REST_OVERRIDES, overrides);
          }
        }

        // 4. Product Overrides (Canonical Diff + Timestamp Merge)
        if (Array.isArray(data.products)) {
          const overrides = readJsonStorage(STORAGE_KEY_PROD_OVERRIDES, {});
          const delProdSet = getDeletedProductIds();
          data.products.forEach(cloudProd => {
            if (!cloudProd || !cloudProd.id || delProdSet.has(cloudProd.id)) return;
            if (isPendingWrite(`prod:${cloudProd.id}`)) return;
            const localOvr = overrides[cloudProd.id];
            const cloudTs = Number(cloudProd.updatedAt) || 0;
            const localTs = Number(localOvr?.updatedAt) || 0;
            if (!localOvr || cloudTs > localTs || (cloudTs === localTs && canonicalStringify(localOvr) !== canonicalStringify(cloudProd))) {
              overrides[cloudProd.id] = { ...cloudProd };
              prodChanged = true;
            }
          });
          if (prodChanged) {
            writeJsonStorage(STORAGE_KEY_PROD_OVERRIDES, overrides);
          }
        }

        // 5. Restaurant Status Map
        if (data.restaurantStatus && typeof data.restaurantStatus === 'object') {
          const localStatus = readJsonStorage(STORAGE_KEY_REST_STATUS, {});
          let statusChanged = false;
          Object.keys(data.restaurantStatus).forEach(k => {
            if (isPendingWrite(`status:${k}`)) return;
            if (localStatus[k] !== data.restaurantStatus[k]) {
              localStatus[k] = data.restaurantStatus[k];
              statusChanged = true;
            }
          });
          if (statusChanged) {
            writeJsonStorage(STORAGE_KEY_REST_STATUS, localStatus);
            notifyLocalListeners({ type: 'RESTAURANT_STATUS_CHANGED', payload: { multiple: true }, timestamp: Date.now() });
          }
        }

        // 6. Town Settings & UPI / Helpline Config
        if (data.townSettings && !isPendingWrite('config:townSettings')) {
          const localSettings = readJsonStorage(STORAGE_KEY_TOWN_SETTINGS, {});
          if (canonicalStringify(localSettings) !== canonicalStringify(data.townSettings)) {
            writeJsonStorage(STORAGE_KEY_TOWN_SETTINGS, data.townSettings);
            if (typeof KODAD_DATA !== 'undefined' && data.townSettings.upiConfig) {
              KODAD_DATA.upiConfig = data.townSettings.upiConfig;
            }
            notifyLocalListeners({ type: 'TOWN_SETTINGS_UPDATED', payload: data.townSettings, timestamp: Date.now() });
            configChanged = true;
          }
        }

        // 7. Dynamic CMS Collections
        ['banners', 'cravingsShowcase', 'categories', 'landmarks', 'coupons'].forEach(k => {
          if (Array.isArray(data[k]) && !isPendingWrite(`config:${k}`)) {
            const cfg = getCmsConfig();
            if (canonicalStringify(cfg[k]) !== canonicalStringify(data[k])) {
              updateCmsConfigLocal(k, data[k]);
              if (typeof KODAD_DATA !== 'undefined') KODAD_DATA[k] = data[k];
              configChanged = true;
            }
          }
        });

        if (restChanged) notifyLocalListeners({ type: 'RESTAURANT_SAVED', payload: { multiple: true }, timestamp: Date.now() });
        if (prodChanged) notifyLocalListeners({ type: 'PRODUCT_SAVED', payload: { multiple: true }, timestamp: Date.now() });
        if (configChanged) notifyLocalListeners({ type: 'CONFIG_UPDATED', payload: { synced: true }, timestamp: Date.now() });
      })
      .catch(() => {});
  }

  if (typeof window !== 'undefined') {
    setTimeout(() => {
      syncCloudCatalog();
      syncCloudOrders();
      syncCloudCaptains();
    }, 350);
    setInterval(syncCloudOrders, 3500);
    setInterval(syncCloudCatalog, 3500);
    setInterval(syncCloudCaptains, 8000);
    window.addEventListener('focus', () => {
      syncCloudOrders();
      syncCloudCatalog();
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          syncCloudOrders();
          syncCloudCatalog();
        }
      });
    }
  }

  // ================= ORDER HISTORY, COUPONS & WHATSAPP =================
  function getUserOrderHistory(phone = '') {
    const all = getAllOrders();
    if (!phone) return all;
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    return all.filter(o => {
      const oPhone = (o.customer?.phone || '').replace(/\D/g, '').slice(-10);
      return !cleanPhone || oPhone === cleanPhone;
    });
  }

  function getUserDeliveredCount(phone = '') {
    return getUserOrderHistory(phone).filter(o => o.status === 'DELIVERED').length;
  }

  function validateCoupon(code, subtotal, phone = '') {
    const cleanCode = (code || '').toUpperCase().trim();
    const couponsList = getCoupons();
    const couponObj = couponsList.find(c => (c.code || '').toUpperCase() === cleanCode);
    const deliveredCount = getUserDeliveredCount(phone);

    if (!couponObj) {
      return { valid: false, discount: 0, message: 'Invalid coupon code.' };
    }
    const reqOrders = couponObj.requiredOrders !== undefined ? Number(couponObj.requiredOrders) : 10;
    if (deliveredCount < reqOrders) {
      return {
        valid: false,
        discount: 0,
        message: `Coupon unlocks on order #${reqOrders + 1} (${deliveredCount}/${reqOrders} orders completed).`
      };
    }
    if (subtotal < (couponObj.minOrder || 0)) {
      return {
        valid: false,
        discount: 0,
        message: `${cleanCode} requires a minimum bill of ₹${couponObj.minOrder}.`
      };
    }
    return {
      valid: true,
      discount: Number(couponObj.discount) || 0,
      coupon: couponObj,
      message: `✓ ₹${couponObj.discount} Discount Applied!`
    };
  }

  function getUpiPaymentDetails(amount, orderId = 'KD-0000') {
    const settings = getTownSettings();
    const upi = settings.upiConfig || {};
    const upiId = upi.upiId || 'manda.nani07-2@okaxis';
    const merchantName = upi.merchantName || 'Nani Manda';
    const gpayQr = upi.gpayQrImage || 'upi-gpay-qr.jpg';
    const phonePeQr = upi.phonePeQrImage || 'upi-phonepe-qr.jpg';

    const note = encodeURIComponent('Eat.in Kodad Order #' + orderId);
    const upiUri = `upi://pay?pa=${upiId}&pn=${encodeURIComponent(merchantName)}&am=${amount}&cu=INR&tn=${note}`;
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(upiUri)}`;

    return {
      upiId,
      merchantName,
      amount,
      orderId,
      upiUri,
      qrUrl,
      gpayQrImage: gpayQr,
      phonePeQrImage: phonePeQr,
      intentPhonePe: `phonepe://pay?pa=${upiId}&pn=${encodeURIComponent(merchantName)}&am=${amount}&cu=INR&tn=${note}`,
      intentGPay: `tez://upi/pay?pa=${upiId}&pn=${encodeURIComponent(merchantName)}&am=${amount}&cu=INR&tn=${note}`,
      intentPaytm: `paytmmp://pay?pa=${upiId}&pn=${encodeURIComponent(merchantName)}&am=${amount}&cu=INR&tn=${note}`,
      intentUniversal: upiUri
    };
  }

  function createWhatsAppOrderMessage(order) {
    const itemsText = (order.items || []).map(i => `• ${i.quantity}x ${i.name} (₹${i.price * i.quantity})`).join('\n');
    const gpsLink = (order.customer.lat && order.customer.lng)
      ? `\n*Live House GPS:* https://www.google.com/maps/dir/?api=1&destination=${order.customer.lat},${order.customer.lng}`
      : '';
    return `🛵 *EAT.IN KODAD ORDER* 🛵
━━━━━━━━━━━━━━━━━━
*Order ID:* #${order.id}
*Restaurant:* ${order.restaurant?.name || 'Kitchen'}
*Time:* ${order.timeFormatted || 'Now'}

*ITEMS ORDERED:*
${itemsText}

*BILL DETAILS:*
Subtotal: ₹${order.subtotal}
Delivery Fee: ₹${order.deliveryFee}
*TOTAL AMOUNT:* ₹${order.total}
*Payment:* ${order.paymentMethod}

━━━━━━━━━━━━━━━━━━
*CUSTOMER:*
*Name:* ${order.customer.name}
*Phone:* ${order.customer.phone}
*Address:* ${order.customer.address}
*Landmark:* ${order.customer.landmark}${gpsLink}
━━━━━━━━━━━━━━━━━━`;
  }

  function getWhatsAppUrl(order, targetPhone = '') {
    const text = encodeURIComponent(createWhatsAppOrderMessage(order));
    const phoneParam = targetPhone ? `phone=91${targetPhone.replace(/\D/g, '').slice(-10)}&` : '';
    return `https://api.whatsapp.com/send?${phoneParam}text=${text}`;
  }

  async function reportSystemIssue(payload) {
    return apiJson('/api/system-alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
  }

  return {
    Sounds,
    emit,
    on: (cb) => listeners.push(cb),
    escapeHtml,
    apiJson,
    reportSystemIssue,
    getAuthToken,
    setAuthToken,
    uploadImageToCloud,
    getCurrentUser,
    setCurrentUser,
    logoutUser,
    recordAppInstall,
    getTotalInstalls,
    getTodayMetrics,
    generateOtp,
    verifyOtp,
    loginWithPartnerPin,
    selectKitchenAccount,
    verifySession,
    clearRoleSession,
    getLastPortal,
    setLastPortal,
    listenForWebOtp,
    showOtpBanner,
    adminLogin,
    verifyAdminSession,
    getAdminSession,
    logoutAdmin,
    getRegisteredCustomers,
    getCustomerByPhone,
    saveCustomerProfile,
    getCaptains,
    saveCaptains,
    setCaptainDutyStatus,
    deleteCaptain,
    getCurrentCaptain,
    setCurrentCaptain,
    logoutCaptain,
    getCaptainById,
    getCaptainByPhone,
    switchCaptain,
    registerCaptain,
    getTownSettings,
    saveTownSettings,
    saveCatalogConfig,
    getBanners,
    saveBanners,
    getCravings,
    saveCravings,
    getCategories,
    saveCategories,
    getLandmarks,
    saveLandmarks,
    getCoupons,
    saveCoupons,
    getRestaurants,
    saveRestaurant,
    saveRestaurantAsync,
    deleteRestaurant,
    getRestaurantStatus,
    setRestaurantStatus,
    getProducts,
    saveProduct,
    saveProductAsync,
    deleteProduct,
    deleteProducts,
    updateOrderStatus,
    captainAcceptOrder,
    captainDeclineOrder,
    getUserOrderHistory,
    getUserDeliveredCount,
    validateCoupon,
    getUpiPaymentDetails,
    getAllOrders,
    getOrderById,
    getActiveOrderId: () => {
      try { return localStorage.getItem(STORAGE_KEY_ACTIVE_ORDER); } catch (e) { return null; }
    },
    setActiveOrderId: (id) => {
      try { localStorage.setItem(STORAGE_KEY_ACTIVE_ORDER, id); } catch (e) {}
    },
    placeOrder,
    acceptOrder,
    assignCaptain,
    markPickedUp,
    markDelivered,
    verifyAndDeliverOrder,
    cancelOrder,
    canCancelOrder,
    getWhatsAppUrl,
    syncCatalog: syncCloudCatalog,
    syncOrders: syncCloudOrders,
    syncCaptains: syncCloudCaptains,
    requestNotificationPermission,
    notifyUser,
    setServerUrl: (url) => {
      serverUrl = url;
      try { localStorage.setItem(STORAGE_KEY_SERVER_URL, url); } catch (e) {}
    },
    getServerUrl: () => serverUrl
  };
})();

if (typeof window !== 'undefined') { window.RealtimeBus = RealtimeBus; }
if (typeof global !== 'undefined') { global.RealtimeBus = RealtimeBus; }
