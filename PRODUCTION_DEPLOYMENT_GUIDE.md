# 🚀 Eat.in Kodad - 24/7 Production, Paid Render, Paid SMS & Security Blueprint

This guide documents everything built into **Eat.in Kodad** so you can manage your **entire business, prices, menus, photos, categories, banners, coupons, captains, UPI QR codes, and security** directly from the Admin Portal without developer involvement.

---

## 🔐 1. Secret Admin Portal Access (Hidden & Locked)

* **Public links removed:** `/admin`, `/admin.html`, `/owner-hub`, `/admin-ops`, `/.env`, `/database.json`, `/server.js`, and `/private/*` ALL return **404 Not Found**.
* **Secret Admin URL Path:** `https://your-render-domain/hq-kodad-9640-ops`
  *(You can change this path anytime via the Render Environment Variable `ADMIN_PORTAL_PATH` — e.g. `/my-secret-ops-99` — and redeploy without touching any code.)*
* **Authorized Owner Phones:** `9640103505`, `9182348241` *(configurable via `ADMIN_PHONES` in Render)*.
* **Admin Security Passcode:** `Kodad@3505` *(CHANGE this immediately via `ADMIN_PASSCODE` in Render Environment Variables after first login!)*.
* **Brute-force Protection:** Failed Admin / Partner PIN attempts lock automatically by IP after repeated failures.

---

## 🛠️ 2. Paid Render.com Setup ($7/month Starter — 24/7 Live)

1. Go to [render.com](https://render.com) ➔ **New +** ➔ **Web Service**.
2. Connect your GitHub repository containing `kodad-eats` (or upload the project files cleanly).
3. Configure Service Details:
   * **Name:** `eatin-kodad`
   * **Region:** `Singapore` (lowest latency for Telangana / Kodad)
   * **Branch:** `main`
   * **Runtime:** `Node`
   * **Build Command:** `npm install`
   * **Start Command:** `npm start` *(runs `node server.js`)*
   * **Instance Type:** **Starter ($7/month)** — required so WebSockets (Kitchen & Admin Sirens, Rider Alerts, Instant Catalog Sync) NEVER sleep!
   * **Health Check Path:** `/api/health`

4. **Set ALL Required Environment Variables in Render ➔ Environment:**
   | Variable | Value / Example | Purpose |
   |---|---|---|
   | `NODE_ENV` | `production` | Production mode |
   | `PORT` | `3000` | Server port |
   | `MONGODB_URI` | `mongodb+srv://kodadeatsadmin:...@cluster0.au8wsnf.mongodb.net/kodadeats?retryWrites=true&w=majority` | Permanent cloud database for orders, images, menus & CMS |
   | `ADMIN_PORTAL_PATH` | `/hq-kodad-9640-ops` | Your private Admin Portal URL path |
   | `ADMIN_PASSCODE` | *(Choose strong secret passcode!)* | Admin login passcode |
   | `ADMIN_PHONES` | `9640103505,9182348241` | Allowed Owner phone numbers (comma-separated) |
   | `SESSION_SECRET` | *(Generate 64-char random hex)* | Signs HMAC SHA-256 auth tokens |
   | `FAST2SMS_API_KEY` | *(Your Fast2SMS API Key)* | Real SMS OTP delivery in India |
   | `FAST2SMS_ROUTE` | `q` (quick start) OR `dlt` OR `otp` | Choose Fast2SMS route (`q` works immediately after recharge; `dlt` once DLT approved) |
   | `FAST2SMS_SENDER_ID` | *(Optional, for `dlt` route)* | 6-char DLT Header (e.g., `EATINK`) |
   | `FAST2SMS_TEMPLATE_ID` | *(Optional, for `dlt` route)* | Approved DLT Template ID |
   | `RAZORPAY_KEY_ID` | `rzp_live_...` | Live UPI / Card payments |
   | `RAZORPAY_KEY_SECRET` | `...` | HMAC signature payment verification |

> **Important MongoDB Atlas Step:** Log into [cloud.mongodb.com](https://cloud.mongodb.com) ➔ **Network Access** ➔ Ensure `0.0.0.0/0` (Allow Access from Anywhere) is enabled so Render servers can read/write to MongoDB Atlas 24/7!

---

## 📲 3. Paid SMS OTP Setup (Fast2SMS India)

1. Sign up on [fast2sms.com](https://www.fast2sms.com) and complete KYC + wallet recharge.
2. Copy your **API Authorization Key** from Fast2SMS ➔ **Dev API**.
3. **Fastest Launch Option (`FAST2SMS_ROUTE=q`):**
   * Set `FAST2SMS_API_KEY=<your key>` and `FAST2SMS_ROUTE=q` in Render Environment Variables. Quick Transactional route sends real OTPs immediately while your TRAI DLT approval is in progress (~₹5/SMS on Quick route).
4. **Lowest-Cost Production Option (`FAST2SMS_ROUTE=dlt` or `otp`):**
   * Register on JIO TrueConnect / Airtel DLT (~₹0.11–₹0.25 per SMS), approve OTP template (`Your Eat.in Kodad verification OTP is {#var#}. Valid for 5 minutes.`), then set `FAST2SMS_ROUTE=dlt`, `FAST2SMS_SENDER_ID`, and `FAST2SMS_TEMPLATE_ID` in Render.
5. **1-Click Live Test inside Admin Portal:**
   * Open your Secret Admin Portal ➔ **⚙️ Ops, UPI, Security & Backup** ➔ **Security Monitor & Live OTP Desk** ➔ enter your phone number ➔ click **Send Test SMS**!
   * Even if SMS balance ever runs low, OTPs remain visible strictly inside **Admin Security Monitor ➔ Live Pending OTP Support Desk**, and Kitchen/Captain partners can always use their **Partner PIN**.

---

## 🎛️ 4. Everything You Control in Admin Portal (Zero Developer Needed)

1. **Stores & Hubs (Tab 2):** Add/Edit/Delete restaurants, upload permanent store photos directly to MongoDB Cloud DB (`/api/images/:id`), change Open/Closed status, Partner PIN, phone, timings, category, and GPS coordinates.
2. **Menu & Dishes (Tab 2):** Upload real dish photos from phone/PC to Cloud DB, edit price/MRP/veg/category/stock, or **Bulk Import** menus in seconds. Changes push via WebSockets to Customer & Kitchen portals immediately.
3. **Home Banners, Cravings, Categories, Coupons & Landmarks (Tab 3 CMS):**
   * Publish promotional hero banners (linking to any store, category, or search).
   * Manage "What's on your mind?" craving circles, top food Categories strip, Promo Coupons (including 0-order welcome offers), and Kodad Delivery Landmarks.
4. **Captains Fleet & Payouts (Tab 4):** Register riders, assign **Rider Security PINs**, toggle duty status, inspect completed trips & payouts.
5. **Town Ops, UPI QR & Backup Center (Tab 6):**
   * Configure Delivery Fee, Platform Fee, Captain Payout, Minimum Order Value, Maintenance Mode (`isServiceActive`), Announcement Ticker, Helpline numbers, UPI ID, and upload GPay / PhonePe QR images.
   * **Download Full Backup (.json)** weekly or restore anytime with 1 click.

---

## ✅ 5. End-to-End Real-Time Flow Verification Checklist (Before Launch)

1. **Customer Portal (`/`):** New customer enters phone ➔ receives real 6-digit SMS OTP ➔ sets Kodad landmark & address ➔ browses live stores & dishes ➔ applies valid coupon ➔ places COD or verified Razorpay order ➔ receives **4-digit Delivery OTP**.
2. **Kitchen Portal (`/restaurant.html`):** Registered restaurant logs in via Phone OTP or **Admin-assigned Partner PIN** ➔ loud KOT siren rings on incoming order ➔ accepts order (`ACCEPTED`) ➔ toggles item `In Stock` / `Out of Stock` cleanly.
3. **Captain Portal (`/captain.html`):** Rider logs in via Phone OTP or **Rider PIN** ➔ gets loud trip alert ➔ accepts trip ➔ sees 2-stage map & pickup/drop routes ➔ marks `PICKED_UP` ➔ enters Customer's **4-digit Delivery OTP** to close `DELIVERED` (server rejects wrong OTP or spoofed delivery).
4. **Admin Command Hub (`/hq-kodad-9640-ops`):** Receives live order siren + autonomous 15-min prep/delivery delay SLA siren + live issue/bug incident siren (`/api/system-alert`).
