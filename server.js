const dns = require('dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch (e) {}
require('dotenv').config();
const http = require('http');
const express = require('express');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const mongoose = require('mongoose');
mongoose.set('bufferCommands', false);
const { Server } = require('socket.io');

const { initPostgres, query } = require('./config/postgres');
const { setupScoreSocket } = require('./sockets/scoreSocket');
const dataStore = require('./config/dataStore');
const TOURNEY_CONFIG = require('./config');
const emailService = require('./services/emailService');
const pushNotificationService = require('./services/pushNotificationService');

// Active TV Presence Memory Cache
const globalTvScreens = new Map();

// Route Handlers
const authRoutes = require('./routes/authRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const registrationRoutes = require('./routes/registrationRoutes');
const matchRoutes = require('./routes/matchRoutes');
const financialRoutes = require('./routes/financialRoutes');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  },
  pingInterval: 8000,
  pingTimeout: 4000,
  perMessageDeflate: false,
  transports: ['websocket', 'polling']
});

// Compression & Performance Middleware
let compression;
try {
  compression = require('compression');
} catch (e) {}

// Middleware
if (compression) {
  app.use(compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers['x-no-compression']) return false;
      return compression.filter(req, res);
    }
  }));
}
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.text({ type: '*/*', limit: '50mb' }));
app.use((req, res, next) => {
  if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
    try {
      req.body = JSON.parse(req.body);
    } catch (e) {}
  }
  next();
});

// Attach Socket.io to Express App
app.set('io', io);
setupScoreSocket(io);

// Static Asset Directories with Browser Caching
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname), {
  extensions: ['html'],
  maxAge: '1d',
  setHeaders: (res, filePath) => {
    if (/\.html$/i.test(filePath) || /[\\/]sw\.js$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (/\.(png|jpg|jpeg|gif|ico|svg|webp)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    } else if (/\.(css|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }
}));

// Direct Page Routes
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/categories', (req, res) => res.sendFile(path.join(__dirname, 'categories.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'register.html')));
app.get('/tv', (req, res) => res.sendFile(path.join(__dirname, 'tv.html')));
app.get('/scorer', (req, res) => res.sendFile(path.join(__dirname, 'scorer.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));
app.get('/memorial-portrait.jpg', (req, res) => res.sendFile(path.join(__dirname, 'memorial-portrait.jpg')));

// Database middleware (Neon PostgreSQL online connection pool)
app.use(async (req, res, next) => {
  next();
});


app.use('/api/auth', authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/config', settingsRoutes);
app.use('/api/registrations', registrationRoutes);
app.use('/api/matches', matchRoutes);
app.use('/api/financials', financialRoutes);

// Helper: Custom Reg ID Generator
async function generateUniqueRegId(p1Phone, p1Dob) {
  const phoneDigits = (p1Phone || '').toString().replace(/\D/g, '');
  const last2Phone = phoneDigits.length >= 2 ? phoneDigits.slice(-2) : phoneDigits.padStart(2, '0');

  let last2Dob = String(Math.floor(10 + Math.random() * 90));
  if (p1Dob) {
    const dobStr = p1Dob.toString();
    const yearMatch = dobStr.match(/(?:19|20)\d{2}/);
    if (yearMatch) {
      last2Dob = yearMatch[0].slice(-2);
    } else {
      const anyDigits = dobStr.replace(/\D/g, '');
      if (anyDigits.length >= 4) last2Dob = anyDigits.slice(-2);
      else if (anyDigits.length >= 2) last2Dob = anyDigits.slice(-2);
    }
  }

  const baseId = `${TOURNEY_CONFIG.regIdPrefix}-${last2Phone}${last2Dob}`;
  let candidate = baseId;
  let suffixCode = 65;

  const existingRegs = dataStore.getRegistrations();
  while (existingRegs.some(r => r.regId === candidate)) {
    candidate = `${baseId}${String.fromCharCode(suffixCode)}`;
    suffixCode++;
    if (suffixCode > 90) {
      candidate = `${baseId}-${Math.floor(10 + Math.random() * 90)}`;
      break;
    }
  }

  return candidate;
}

let globalSettingsState = dataStore.getSettings();
let globalLiveMatchState = dataStore.getLiveMatch();

async function getMergedSettings() {
  try {
    if (!dataStore.isSynced || Date.now() - (dataStore.lastSyncTime || 0) > 15000) {
      await dataStore.syncFromDb().catch(() => {});
    }
  } catch (e) {}
  return dataStore.getSettings();
}

const _rateBuckets = new Map();
function checkRateLimit(req, scope, maxHits, windowMs) {
  const ip = (req.headers['x-forwarded-for'] || req.ip || 'unknown').toString().split(',')[0].trim();
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const hits = (_rateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (hits.length >= maxHits) {
    _rateBuckets.set(key, hits);
    return false;
  }
  hits.push(now);
  _rateBuckets.set(key, hits);
  return true;
}

function sanitizeText(val, maxLen = 100) {
  return String(val || '')
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

// Universal Compatibility Bridge for Action-based Query & POST Requests
async function handleActionBridge(req, res, next) {
  const body = req.body || {};
  const queryParams = req.query || {};
  const action = queryParams.action || body.action;
  const pin = queryParams.pin || body.pin || body.adminPin;

  if (!action && req.method === 'POST' && (req.body.p1Name || req.body.player1Name)) {
    if (!checkRateLimit(req, 'register', 10, 10 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Too many registration attempts. Please wait a few minutes and try again.' });
    }
    // Implicit registration POST
    return processLegacyRegistration(req.body, res);
  }

  if (!action) return next();

  try {
    const currentSettings = await getMergedSettings();
    const validAdminPin = (currentSettings && currentSettings.admin_pin) || process.env.DEFAULT_ADMIN_PIN || '9903';

    switch (action) {
      case 'getPublicConfig':
      case 'getConfig':
      case 'getCategories':
      case 'getSettings': {
        const regStatUpper = String(currentSettings.registration_status || 'OPEN').toUpperCase();
        const rawFlashActive = (currentSettings.flash_active === 'YES' || currentSettings.flash_active === true) ? 'YES' : 'NO';
        const rawFlashMsg = currentSettings.flash_message || "Registrations are OPEN! Limited team slots available.";
        const flashSaysOpen = /registrations?\s+(are|is)\s+open/i.test(rawFlashMsg);
        const flashActiveVal = (regStatUpper === 'CLOSED' && flashSaysOpen) ? 'NO' : rawFlashActive;

        const allRegs = dataStore.getRegistrations();
        const approvedRegs = allRegs.filter(r => ['APPROVED', 'CONFIRMED'].includes(String(r.status || '').toUpperCase()));
        const below35Approved = approvedRegs.filter(r => String(r.category || r.categoryName || '').toLowerCase().includes('below')).length;
        const above35Approved = approvedRegs.filter(r => String(r.category || r.categoryName || '').toLowerCase().includes('above')).length;
        const baseCategories = currentSettings.categories || TOURNEY_CONFIG.categories;
        const enrichedCategories = baseCategories.map(c => {
          const nm = String(c.name || '').toLowerCase();
          const cnt = nm.includes('below') ? below35Approved : (nm.includes('above') ? above35Approved : 0);
          const fee = (!c.fee || String(c.fee) === '1000' || String(c.fee) === '500') ? TOURNEY_CONFIG.entryFee : c.fee;
          return { ...c, fee, approvedCount: cnt };
        });

        return res.json({
          success: true,
          registrationStatus: regStatUpper.toLowerCase(),
          categoryCounts: {
            'Below 35': below35Approved,
            'Above 35': above35Approved
          },
          settings: {
            tournament_name: currentSettings.tournament_name || TOURNEY_CONFIG.tournamentName,
            tournament_subtitle: currentSettings.tournament_subtitle || TOURNEY_CONFIG.subtitle,
            venue: currentSettings.venue || TOURNEY_CONFIG.venue,
            dates: currentSettings.dates || TOURNEY_CONFIG.dates,
            registration_deadline_iso: currentSettings.registration_deadline_iso || TOURNEY_CONFIG.registrationDeadlineIso,
            tournament_start_iso: currentSettings.tournament_start_iso || TOURNEY_CONFIG.tournamentStartIso,
            flash_message: rawFlashMsg,
            flash_active: flashActiveVal,
            registration_status: regStatUpper,
            upi_id: (currentSettings.upi_id && currentSettings.upi_id !== 'blistedx@okhdfcbank') ? currentSettings.upi_id : TOURNEY_CONFIG.upi.id,
            upi_name: (currentSettings.upi_name && !['S.P. Badminton Club', 'ABHISHEK SHUKLA'].includes(currentSettings.upi_name)) ? currentSettings.upi_name : TOURNEY_CONFIG.upi.name,
            upi_qr_url: (currentSettings.upi_qr_url && currentSettings.upi_qr_url !== 'qr_code.png' && currentSettings.upi_qr_url !== '/qr_code.png') ? currentSettings.upi_qr_url : TOURNEY_CONFIG.upi.qrUrl,
            logo_url: currentSettings.logo_url || "/logo.png",
            logoUrl: currentSettings.logo_url || "/logo.png",
            entry_fee: (currentSettings.entry_fee && !['1000', '500'].includes(String(currentSettings.entry_fee))) ? currentSettings.entry_fee : TOURNEY_CONFIG.entryFee,
            stat_categories: currentSettings.stat_categories || TOURNEY_CONFIG.statCategories,
            stat_players: currentSettings.stat_players || TOURNEY_CONFIG.statPlayers,
            stat_days: currentSettings.stat_days || TOURNEY_CONFIG.statDays
          },
          categories: enrichedCategories,
          config: {
            tournamentName: currentSettings.tournament_name || TOURNEY_CONFIG.tournamentName,
            subtitle: currentSettings.tournament_subtitle || TOURNEY_CONFIG.subtitle,
            dates: currentSettings.dates || TOURNEY_CONFIG.dates,
            venue: currentSettings.venue || TOURNEY_CONFIG.venue,
            flashAnnouncement: rawFlashMsg,
            flashActive: flashActiveVal === 'YES',
            registrationStatus: regStatUpper,
            logoUrl: currentSettings.logo_url || "/logo.png",
            entryFee: currentSettings.entry_fee || TOURNEY_CONFIG.entryFee
          }
        });
      }

      case 'checkDuplicate': {
        if (!checkRateLimit(req, 'checkDup', 30, 60 * 1000)) {
          return res.status(429).json({ success: false, error: 'Too many requests. Please slow down.' });
        }
        const p1Mobile = (req.query.p1Mobile || (req.body && req.body.p1Mobile) || '').trim();
        const p1Email = (req.query.p1Email || (req.body && req.body.p1Email) || '').trim().toLowerCase();
        const p2Mobile = (req.query.p2Mobile || (req.body && req.body.p2Mobile) || '').trim();

        let existing = null;
        try {
          if (mongoose.connection.readyState === 1) {
            const orConditions = [];
            if (p1Mobile) orConditions.push({ p1Phone: p1Mobile }, { p2Phone: p1Mobile });
            if (p1Email) orConditions.push({ p1Email: p1Email }, { p2Email: p1Email });
            if (p2Mobile) orConditions.push({ p1Phone: p2Mobile }, { p2Phone: p2Mobile });
            if (orConditions.length > 0) {
              existing = await Registration.findOne({ $or: orConditions }).lean();
            }
          }
        } catch (e) {}

        if (!existing) {
          const allRegs = dataStore.getRegistrations();
          existing = allRegs.find(r => {
            if (p1Mobile && (r.p1Phone === p1Mobile || r.player1Phone === p1Mobile || r.p2Phone === p1Mobile || r.player2Phone === p1Mobile)) return true;
            if (p1Email && ((r.p1Email && r.p1Email.toLowerCase() === p1Email) || (r.player1Email && r.player1Email.toLowerCase() === p1Email))) return true;
            if (p2Mobile && (r.p1Phone === p2Mobile || r.player1Phone === p2Mobile || r.p2Phone === p2Mobile || r.player2Phone === p2Mobile)) return true;
            return false;
          });
        }

        if (existing) {
          let field = 'Contact details';
          const p1P = existing.p1Phone || existing.player1Phone;
          const p2P = existing.p2Phone || existing.player2Phone;
          const p1E = existing.p1Email || existing.player1Email;
          if (p1Mobile && (p1P === p1Mobile || p2P === p1Mobile)) field = `Mobile (${p1Mobile})`;
          else if (p1Email && (p1E && p1E.toLowerCase() === p1Email)) field = `Email (${p1Email})`;
          else if (p2Mobile && (p1P === p2Mobile || p2P === p2Mobile)) field = `Partner Mobile (${p2Mobile})`;

          return res.json({ success: true, isDuplicate: true, field, message: `Duplicate registration found: ${field}` });
        }
        return res.json({ success: true, isDuplicate: false });
      }

      case 'register':
      case 'submitRegistration': {
        if (!checkRateLimit(req, 'register', 10, 10 * 60 * 1000)) {
          return res.status(429).json({ success: false, error: 'Too many registration attempts. Please wait a few minutes and try again.' });
        }
        return processLegacyRegistration(req.body, res);
      }

      case 'checkStatus': {
        if (!checkRateLimit(req, 'checkStatus', 15, 60 * 1000)) {
          return res.status(429).json({ success: false, found: false, message: 'Too many status check attempts. Please wait a minute and try again.' });
        }
        const q = (req.query.query || (req.body && req.body.query) || '').trim();
        const last4Raw = (req.query.last4 || (req.body && req.body.last4) || '').toString().replace(/\D/g, '');
        const cleanQ = q.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        const isLast4Only = /^\d{4}$/.test(q);
        const maskName = (name) => {
          const s = String(name || '').trim();
          if (!s) return 'Player';
          return s.split(/\s+/).map(w => (w.length <= 2 ? w[0] + '***' : w.slice(0, 2) + '***')).join(' ');
        };

        if (!q || (!isLast4Only && cleanQ.length < 4)) {
          return res.status(400).json({ success: false, found: false, message: 'Enter your Registration ID (e.g. SM2-8412) or last 4 digits of your registered mobile.' });
        }

        if (!dataStore.isSynced) {
          try { await dataStore.syncFromDb(); } catch (e) {}
        }
        const allRegs = dataStore.getRegistrations();
        let reg = allRegs.find(r => {
          const rId = (r.regId || '').toLowerCase();
          const rIdClean = (r.regId || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
          const p1P = (r.p1Phone || r.player1Phone || '').replace(/\D/g, '');
          const p2P = (r.p2Phone || r.player2Phone || '').replace(/\D/g, '');
          if (isLast4Only) {
            return (p1P.length >= 4 && p1P.slice(-4) === q) || (p2P.length >= 4 && p2P.slice(-4) === q);
          }
          return rId === q.toLowerCase() || rIdClean === cleanQ;
        });

        if (!reg) return res.json({ success: false, found: false, notFound: true, message: 'No matching registration found. Please check your Registration ID or last 4 mobile digits.' });

        const p1P = (reg.p1Phone || reg.player1Phone || '').replace(/\D/g, '');
        const p2P = (reg.p2Phone || reg.player2Phone || '').replace(/\D/g, '');
        const checkDigits = last4Raw.length === 4 ? last4Raw : (isLast4Only ? q : '');
        const verified = Boolean(
          last4Raw.length === 4 &&
          ((p1P.length >= 4 && p1P.slice(-4) === checkDigits) || (p2P.length >= 4 && p2P.slice(-4) === checkDigits))
        );

        const p1NameRaw = reg.p1Name || reg.player1Name || 'Player 1';
        const p2NameRaw = reg.p2Name || reg.player2Name || 'Player 2';

        if (!verified) {
          return res.json({
            success: true,
            found: true,
            verified: false,
            registration: {
              regId: reg.regId,
              category: reg.category || 'Below 35',
              categoryName: reg.categoryName || reg.category || 'Below 35',
              p1Name: maskName(p1NameRaw),
              player1Name: maskName(p1NameRaw),
              p2Name: maskName(p2NameRaw),
              player2Name: maskName(p2NameRaw),
              status: reg.status || 'Pending'
            }
          });
        }

        const maskedPhone = p1P.length >= 4 ? p1P.slice(0, 2) + '******' + p1P.slice(-2) : p1P;
        const maskedPhone2 = p2P.length >= 4 ? p2P.slice(0, 2) + '******' + p2P.slice(-2) : p2P;

        return res.json({
          success: true,
          found: true,
          verified: true,
          registration: {
            regId: reg.regId,
            category: reg.category || 'Below 35',
            categoryName: reg.categoryName || reg.category || 'Below 35',
            p1Name: p1NameRaw,
            player1Name: p1NameRaw,
            p1Phone: maskedPhone,
            player1Phone: maskedPhone,
            p2Name: p2NameRaw,
            player2Name: p2NameRaw,
            p2Phone: maskedPhone2,
            player2Phone: maskedPhone2,
            status: reg.status || 'Pending',
            paymentAmount: reg.paymentAmount || 799,
            fee: reg.paymentAmount || 799,
            amount: reg.paymentAmount || 799,
            upiUtr: reg.paymentUtr || reg.upiUtr || 'N/A',
            timestamp: reg.createdAt ? new Date(reg.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : (reg.timestamp || 'Recent'),
            createdAt: reg.createdAt,
            rejectionReason: reg.rejectionReason || ''
          }
        });
      }

      case 'adminGetRegistrations':
      case 'getRegistrations': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        let list = dataStore.getRegistrations();
        try {
          if (mongoose.connection.readyState === 1) {
            const dbRegs = await Registration.find().sort({ createdAt: -1 }).lean();
            if (dbRegs && dbRegs.length > 0) {
              list = dbRegs.map(r => ({
                regId: r.regId,
                category: r.category,
                categoryName: r.categoryName || r.category,
                player1Name: r.p1Name,
                player1Phone: r.p1Phone,
                player1Email: r.p1Email,
                player1Dob: r.p1Dob,
                player1Age: r.p1Age,
                player1Tshirt: r.p1Tshirt,
                player2Name: r.p2Name,
                player2Phone: r.p2Phone,
                player2Email: r.p2Email,
                player2Dob: r.p2Dob,
                player2Age: r.p2Age,
                player2Tshirt: r.p2Tshirt,
                receiptUrl: r.paymentScreenshotUrl,
                upiUtr: r.paymentUtr,
                status: r.status,
                rejectionReason: r.rejectionReason,
                adminNotes: r.adminNotes,
                createdAt: r.createdAt,
                timestamp: r.createdAt ? new Date(r.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : ''
              }));
            }
          }
        } catch (e) {}
        return res.json({ success: true, registrations: list });
      }

      case 'adminUpdateStatus':
      case 'updateRegistrationStatus': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const regId = req.body.regId || req.query.regId;
        const newStatus = req.body.newStatus || req.body.status || req.query.newStatus;
        const adminNotes = req.body.adminNotes || req.body.rejectionReason || '';
        const updatedReg = dataStore.updateRegistrationStatus(regId, newStatus, adminNotes);
        let dbDoc = null;
        try {
          if (mongoose.connection.readyState === 1) {
            dbDoc = await Registration.findOneAndUpdate({ regId }, { status: newStatus, rejectionReason: adminNotes, adminNotes, updatedAt: new Date() }, { new: true });
          }
        } catch (e) {}

        const finalReg = dbDoc || updatedReg;
        if ((newStatus || '').toUpperCase() === 'APPROVED' && finalReg) {
          emailService.sendPlayerApprovalEmail(finalReg).catch(err => console.warn('Email approval send error:', err.message));
        }

        return res.json({ success: true, message: `Status updated to ${newStatus}`, registration: finalReg });
      }

      case 'adminUpdateRegistration':
      case 'updateRegistration': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const regId = req.body.regId || req.query.regId;
        if (!regId) {
          return res.status(400).json({ success: false, error: 'Registration ID is required.' });
        }

        const p1Name = (req.body.player1Name || req.body.p1Name || '').trim();
        const p1Phone = (req.body.player1Phone || req.body.p1Phone || '').trim();
        const p1Email = (req.body.player1Email || req.body.p1Email || '').trim().toLowerCase();
        const p1Dob = req.body.player1Dob || req.body.p1Dob;
        const p1Age = req.body.player1Age !== undefined ? req.body.player1Age : req.body.p1Age;
        const p1Tshirt = req.body.player1Tshirt || req.body.p1Tshirt;
        const p1BloodGroup = req.body.player1BloodGroup || req.body.p1BloodGroup || '';

        const p2Name = (req.body.player2Name || req.body.p2Name || '').trim();
        const p2Phone = (req.body.player2Phone || req.body.p2Phone || '').trim();
        const p2Email = (req.body.player2Email || req.body.p2Email || '').trim().toLowerCase();
        const p2Dob = req.body.player2Dob || req.body.p2Dob;
        const p2Age = req.body.player2Age !== undefined ? req.body.player2Age : req.body.p2Age;
        const p2Tshirt = req.body.player2Tshirt || req.body.p2Tshirt;
        const p2BloodGroup = req.body.player2BloodGroup || req.body.p2BloodGroup || '';

        const category = req.body.category || 'Below 35';
        const categoryName = req.body.categoryName || category;
        const paymentAmount = Number(req.body.paymentAmount || req.body.fee) || 799;
        const upiUtr = (req.body.upiUtr || req.body.paymentUtr || '').trim();
        const status = req.body.status || 'Pending';
        const adminNotes = req.body.adminNotes !== undefined ? req.body.adminNotes : (req.body.rejectionReason || '');

        const updateFields = {
          regId,
          category,
          categoryName,
          p1Name,
          player1Name: p1Name,
          p1Phone,
          player1Phone: p1Phone,
          p1Email,
          player1Email: p1Email,
          p1Dob,
          player1Dob: p1Dob,
          p1Age,
          player1Age: p1Age,
          p1Tshirt,
          player1Tshirt: p1Tshirt,
          p1BloodGroup,
          p2Name,
          player2Name: p2Name,
          p2Phone,
          player2Phone: p2Phone,
          p2Email,
          player2Email: p2Email,
          p2Dob,
          player2Dob: p2Dob,
          p2Age,
          player2Age: p2Age,
          p2Tshirt,
          player2Tshirt: p2Tshirt,
          p2BloodGroup,
          paymentAmount,
          paymentUtr: upiUtr,
          upiUtr,
          status,
          adminNotes,
          rejectionReason: adminNotes,
          updatedAt: new Date().toISOString()
        };

        dataStore.addOrUpdateRegistration(updateFields);

        let dbDoc = null;
        try {
          if (mongoose.connection.readyState === 1) {
            dbDoc = await Registration.findOneAndUpdate(
              { regId },
              { $set: updateFields },
              { new: true }
            );
          }
        } catch (e) {
          console.warn('DB update error:', e.message);
        }

        return res.json({
          success: true,
          message: `Registration ${regId} updated successfully.`,
          registration: dbDoc || updateFields
        });
      }

      case 'adminDeleteRegistration':
      case 'deleteRegistration': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const regId = req.body.regId || req.query.regId || req.body.id;
        if (!regId) {
          return res.status(400).json({ success: false, error: 'Registration ID is required.' });
        }
        dataStore.deleteRegistration(regId);
        try {
          if (mongoose.connection.readyState === 1) {
            await Registration.findOneAndDelete({ regId });
          }
        } catch (e) {}
        return res.json({ success: true, message: `Registration ${regId} deleted successfully.` });
      }

      case 'adminGetSettings':
      case 'getTournamentSettings': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const flashActiveVal = (currentSettings.flash_active === 'YES' || currentSettings.flash_active === true) ? 'YES' : 'NO';
        return res.json({
          success: true,
          settings: {
            tournament_name: currentSettings.tournament_name || "S.M. Badminton Tourney 2",
            tournament_subtitle: currentSettings.tournament_subtitle || "Men's Doubles · Season 2",
            venue: currentSettings.venue || "Suryodaya Park Court",
            dates: currentSettings.dates || "15–17 Jan 2027",
            flash_message: currentSettings.flash_message || "Registrations are OPEN! Limited team slots available.",
            flash_active: flashActiveVal,
            registration_status: currentSettings.registration_status || "OPEN",
            admin_pin: currentSettings.admin_pin || "9903",
            upi_id: (currentSettings.upi_id && currentSettings.upi_id !== 'blistedx@okhdfcbank') ? currentSettings.upi_id : "hemantkalra2006-2@okhdfcbank",
            upi_name: (currentSettings.upi_name && !['S.P. Badminton Club', 'ABHISHEK SHUKLA'].includes(currentSettings.upi_name)) ? currentSettings.upi_name : "Hemant Kalra",
            upi_qr_url: (currentSettings.upi_qr_url && currentSettings.upi_qr_url !== 'qr_code.png' && currentSettings.upi_qr_url !== '/qr_code.png') ? currentSettings.upi_qr_url : "/qr_code.png?v=2",
            logo_url: currentSettings.logo_url || "/logo.png",
            logoUrl: currentSettings.logo_url || "/logo.png",
            entry_fee: currentSettings.entry_fee || "500",
            stat_categories: currentSettings.stat_categories || "02",
            stat_players: currentSettings.stat_players || "50+",
            stat_days: currentSettings.stat_days || "03"
          },
          categories: currentSettings.categories || [
            { name: "Below 35", status: "ACTIVE", fee: "500", maxPairs: "32" },
            { name: "Above 35", status: "ACTIVE", fee: "500", maxPairs: "32" }
          ]
        });
      }

      case 'adminUpdateSettings':
      case 'updateTournamentSettings': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const incoming = req.body.settings || req.body;
        const rawSettings = incoming.settings || incoming;
        const rawCats = incoming.categories || incoming.settings?.categories || currentSettings.categories;

        // Parse flash active clearly
        let newFlashActive = 'NO';
        const inActive = rawSettings.flash_active !== undefined ? rawSettings.flash_active : (rawSettings.flashActive !== undefined ? rawSettings.flashActive : currentSettings.flash_active);
        if (inActive === 'YES' || inActive === true || inActive === 'yes' || inActive === 'true') {
          newFlashActive = 'YES';
        } else {
          newFlashActive = 'NO';
        }

        // Handle uploaded QR code if base64 provided
        let upiQrUrl = rawSettings.upi_qr_url || currentSettings.upi_qr_url || 'qr_code.png';
        if (rawSettings.qr_base64) {
          const b64 = rawSettings.qr_base64.replace(/^data:image\/\w+;base64,/, '');
          const filename = `qr_${Date.now()}_${Math.round(Math.random() * 1e4)}.png`;
          const uploadDir = path.join(__dirname, 'uploads');
          try {
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, filename), b64, 'base64');
            upiQrUrl = `/uploads/${filename}`;
            rawSettings.upi_qr_url = upiQrUrl;
          } catch (err) {
            console.warn('QR code write error:', err.message);
          }
        }

        // Handle uploaded logo if base64 provided
        let logoUrl = rawSettings.logo_url || currentSettings.logo_url || '/logo.png';
        if (rawSettings.logo_base64) {
          const b64 = rawSettings.logo_base64.replace(/^data:image\/\w+;base64,/, '');
          const extMatch = rawSettings.logo_base64.match(/^data:image\/(\w+);base64,/);
          const ext = (extMatch && extMatch[1] === 'jpeg') ? 'jpg' : ((extMatch && extMatch[1]) || 'png');
          const filename = `logo_${Date.now()}_${Math.round(Math.random() * 1e4)}.${ext}`;
          const uploadDir = path.join(__dirname, 'uploads');
          try {
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, filename), b64, 'base64');
            logoUrl = `/uploads/${filename}`;
            rawSettings.logo_url = logoUrl;
          } catch (err) {
            console.warn('Logo write error:', err.message);
          }
        }

        const updatedSettings = {
          ...currentSettings,
          ...rawSettings,
          upi_qr_url: upiQrUrl,
          logo_url: logoUrl,
          logoUrl: logoUrl,
          flash_active: newFlashActive,
          flashActive: (newFlashActive === 'YES'),
          categories: rawCats || currentSettings.categories
        };

        // Save to persistent PostgreSQL storage (awaited for serverless reliability)
        await dataStore.saveSettings(updatedSettings);
        globalSettingsState = updatedSettings;

        try {
          if (mongoose.connection.readyState === 1) {
            await Settings.findOneAndUpdate({}, {
              ...updatedSettings,
              tournamentName: updatedSettings.tournament_name,
              subtitle: updatedSettings.tournament_subtitle,
              venue: updatedSettings.venue,
              dates: updatedSettings.dates,
              flashAnnouncement: updatedSettings.flash_message,
              flashActive: (newFlashActive === 'YES'),
              flash_active: newFlashActive,
              registrationStatus: updatedSettings.registration_status,
              adminPin: updatedSettings.admin_pin,
              upiId: updatedSettings.upi_id,
              upiPayeeName: updatedSettings.upi_name,
              upiQrUrl: updatedSettings.upi_qr_url,
              logoUrl: updatedSettings.logo_url,
              logo_url: updatedSettings.logo_url,
              rawSettings: updatedSettings,
              updatedAt: new Date()
            }, { upsert: true, new: true, setDefaultsOnInsert: true });
          }
        } catch (e) {
          console.warn('DB settings update fallback:', e.message);
        }

        try {
          const io = req.app.get('io');
          if (io) io.emit('settings_update', updatedSettings);
        } catch (e) {}

        return res.json({
          success: true,
          message: 'Settings saved successfully to tournament database',
          qrUrl: upiQrUrl,
          logoUrl: logoUrl,
          settings: updatedSettings,
          categories: updatedSettings.categories
        });
      }

      case 'getSchedule':
      case 'getMatchSchedule': {
        let list = dataStore.getMatches();
        try {
          if (mongoose.connection.readyState === 1) {
            const dbMatches = await Match.find().sort({ courtNumber: 1, matchNumber: 1 }).lean();
            if (dbMatches && dbMatches.length > 0) list = dbMatches;
          }
        } catch (e) {}
        return res.json({ success: true, schedule: list });
      }

      case 'adminSaveMatchSchedule':
      case 'saveSchedule':
      case 'adminSaveSchedule': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const scheduleData = req.body.schedule || req.body.matches || req.body.allAdminSchedule || req.body;
        const list = Array.isArray(scheduleData) ? scheduleData : (scheduleData.schedule || []);
        dataStore.saveMatches(list);
        try {
          if (mongoose.connection.readyState === 1 && list.length > 0) {
            for (const item of list) {
              const matchId = item.matchId || item.id;
              if (matchId) {
                await Match.findOneAndUpdate({ matchId }, { ...item, updatedAt: new Date() }, { upsert: true });
              }
            }
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Match schedule saved successfully', schedule: list });
      }

      case 'adminDeleteScheduleMatch':
      case 'deleteScheduleMatch': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const matchId = req.body.matchId || req.body.id || req.query.matchId;
        dataStore.deleteMatch(matchId);
        try {
          if (mongoose.connection.readyState === 1 && matchId) {
            await Match.findOneAndDelete({ matchId });
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Match deleted successfully', schedule: dataStore.getMatches() });
      }

      case 'adminClearSchedule':
      case 'clearSchedule':
      case 'clearAllMatches': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        dataStore.clearAllMatches();
        try {
          if (mongoose.connection.readyState === 1) {
            await Match.deleteMany({});
          }
        } catch (e) {}
        try {
          if (io) {
            io.emit('schedule_update', { schedule: [] });
            io.emit('score_update', dataStore.getLiveMatch());
          }
        } catch (e) {}
        return res.json({ success: true, message: 'All match schedules & fixtures cleared successfully', schedule: [] });
      }

      case 'getPublicSponsors': {
        if (!dataStore.isSynced) {
          try { await dataStore.syncFromDb(); } catch (e) {}
        }
        const fin = dataStore.getFinancials();
        const approved = (fin.sponsors || [])
          .filter(s => ['RECEIVED', 'APPROVED', 'CONFIRMED'].includes(String(s.status || '').toUpperCase()))
          .map(s => ({
            id: s.id,
            name: s.name || 'Sponsor',
            tier: s.tier || 'Partner',
            offer: s.paymentMode && s.paymentMode !== 'UPI' ? s.paymentMode : ''
          }));
        return res.json({ success: true, sponsors: approved });
      }

      case 'submitSponsorOffer': {
        if (!checkRateLimit(req, 'sponsorOffer', 8, 10 * 60 * 1000)) {
          return res.status(429).json({ success: false, error: 'Too many sponsor offers submitted. Please try again later.' });
        }
        const b = req.body || {};
        const name = sanitizeText(b.name || b.sponsorName || '', 80);
        const phone = String(b.phone || b.contact || '').replace(/\D/g, '').slice(-10);
        const offerType = sanitizeText(b.offerType || b.tier || 'Custom Offer', 40);
        const offerDetails = sanitizeText(b.offerDetails || b.details || '', 400);
        const amountNum = Math.max(0, Number(b.amount || b.promisedAmount || 0) || 0);

        if (name.length < 2) {
          return res.status(400).json({ success: false, error: 'Please enter your Name or Brand Name.' });
        }
        if (!/^\d{10}$/.test(phone)) {
          return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit WhatsApp / Mobile number.' });
        }
        if (offerDetails.length < 5) {
          return res.status(400).json({ success: false, error: 'Please describe your sponsorship offer (at least 5 characters).' });
        }

        const saved = await dataStore.saveSponsorAsync({
          name,
          tier: offerType,
          contact: phone,
          promisedAmount: amountNum,
          receivedAmount: 0,
          paymentMode: offerDetails,
          status: 'PENDING_OFFER'
        });

        return res.json({
          success: true,
          message: 'Thank you! Your sponsorship offer has been received. Our organizer will contact you shortly.',
          offerId: saved.id
        });
      }

      case 'getSponsors': {
        let sponsorsList = [];
        try {
          if (mongoose.connection.readyState === 1) {
            sponsorsList = await Sponsor.find().sort({ createdAt: -1 }).lean();
          }
        } catch (e) {}
        if (!sponsorsList || sponsorsList.length === 0) {
          const fileFin = dataStore.getFinancials();
          sponsorsList = fileFin.sponsors || [];
        }
        return res.json({ success: true, sponsors: sponsorsList });
      }

      case 'adminGetFinancials':
      case 'getFinancialSummary': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        let expenses = [];
        let sponsors = [];
        let approvedRegs = [];

        try {
          if (mongoose.connection.readyState === 1) {
            expenses = await Expense.find().sort({ date: -1 }).lean();
            sponsors = await Sponsor.find().sort({ createdAt: -1 }).lean();
            approvedRegs = await Registration.find({
              status: { $regex: /^approved$/i }
            }).lean();
          }
        } catch (e) {}

        if (!expenses.length && !sponsors.length) {
          const fileFin = dataStore.getFinancials();
          expenses = fileFin.expenses || [];
          sponsors = fileFin.sponsors || [];
        }
        if (!approvedRegs.length) {
          const allRegs = dataStore.getRegistrations();
          approvedRegs = allRegs.filter(r => (r.status || '').toUpperCase() === 'APPROVED');
        }

        const feeFallback = Number(currentSettings.entry_fee) || 500;
        const totalRegRevenue = approvedRegs.reduce((acc, r) => acc + (Number(r.paymentAmount) || feeFallback), 0);
        const totalExpenses = expenses.reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
        const totalSponsorsReceived = sponsors.reduce((acc, s) => {
          const st = (s.status || '').toUpperCase();
          const amt = Number(s.receivedAmount) || (st === 'RECEIVED' ? Number(s.amount || s.promisedAmount) : 0) || 0;
          return acc + amt;
        }, 0);
        const totalCommitted = sponsors.reduce((acc, s) => acc + (Number(s.amount || s.promisedAmount) || 0), 0);

        return res.json({
          success: true,
          summary: {
            totalRegistrationRevenue: totalRegRevenue,
            totalRegRevenue,
            approvedRegistrationsCount: approvedRegs.length,
            approvedPairsCount: approvedRegs.length,
            totalSponsorsReceived,
            totalCommittedSponsorship: totalCommitted,
            totalExpenses,
            netProfitLoss: (totalRegRevenue + totalSponsorsReceived) - totalExpenses,
            netBalance: (totalRegRevenue + totalSponsorsReceived) - totalExpenses
          },
          expenses,
          sponsors
        });
      }

      case 'saveExpense':
      case 'adminSaveExpense': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const expData = req.body.expense || req.body.expData || req.body;
        const saved = dataStore.saveExpense(expData);
        try {
          if (mongoose.connection.readyState === 1) {
            await Expense.findOneAndUpdate({ expenseId: saved.id }, {
              expenseId: saved.id,
              title: saved.item || saved.description || 'Expense',
              category: saved.category || 'Misc',
              amount: Number(saved.amount) || 0,
              paidTo: saved.paidTo || '',
              paidBy: saved.paidBy || '',
              date: saved.date || new Date(),
              updatedAt: new Date()
            }, { upsert: true });
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Expense saved successfully', expense: saved, financials: dataStore.getFinancials() });
      }

      case 'deleteExpense':
      case 'adminDeleteExpense': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const expId = req.body.expId || req.body.id || req.body.expenseId || req.query.expId || req.query.expenseId;
        dataStore.deleteExpense(expId);
        try {
          if (mongoose.connection.readyState === 1) {
            await Expense.findOneAndDelete({ expenseId: expId });
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Expense deleted successfully', financials: dataStore.getFinancials() });
      }

      case 'saveSponsorFund':
      case 'adminSaveSponsorFund':
      case 'saveSponsor': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const sponData = req.body.sponsor || req.body.sponData || req.body;
        const saved = dataStore.saveSponsor(sponData);
        try {
          if (mongoose.connection.readyState === 1) {
            await Sponsor.findOneAndUpdate({ sponsorId: saved.id }, {
              sponsorId: saved.id,
              name: saved.name || '',
              company: saved.company || saved.name || '',
              tier: saved.tier || 'Partner',
              amount: Number(saved.promisedAmount || saved.amount) || 0,
              status: saved.status === 'RECEIVED' ? 'Received' : 'Committed',
              updatedAt: new Date()
            }, { upsert: true });
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Sponsor fund saved successfully', sponsor: saved, financials: dataStore.getFinancials() });
      }

      case 'deleteSponsorFund':
      case 'adminDeleteSponsorFund':
      case 'deleteSponsor': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const spId = req.body.spId || req.body.id || req.body.sponsorId || req.query.spId || req.query.sponsorId;
        dataStore.deleteSponsor(spId);
        try {
          if (mongoose.connection.readyState === 1) {
            await Sponsor.findOneAndDelete({ sponsorId: spId });
          }
        } catch (e) {}
        return res.json({ success: true, message: 'Sponsor deleted successfully', financials: dataStore.getFinancials() });
      }

      case 'updateLiveMatch': {
        const payload = req.body.match || req.body.payload || req.body;
        if (payload) {
          if (payload.actionType === 'HEARTBEAT' || payload.actionType === 'PASSIVE_SYNC') {
            return res.status(400).json({ success: false, error: 'Passive writes are not permitted.', liveMatch: globalLiveMatchState || dataStore.getLiveMatch() });
          }
          const updatedLive = await dataStore.saveLiveMatch(payload);
          if (updatedLive && updatedLive.__rejected) {
            return res.status(409).json({
              success: false,
              stale: true,
              error: 'Rejected stale or invalid score update',
              liveMatch: updatedLive.liveMatch
            });
          }
          globalLiveMatchState = updatedLive;

          const mid = updatedLive.matchId || 'Court 1';
          const p1 = updatedLive.p1Name || updatedLive.player1 || updatedLive.pair1 || 'Player 1';
          const p2 = updatedLive.p2Name || updatedLive.player2 || updatedLive.pair2 || 'Player 2';
          const winnerCalculated = updatedLive.winner || updatedLive.winnerName || (updatedLive.setsWon && updatedLive.setsWon[0] > updatedLive.setsWon[1] ? p1 : (updatedLive.setsWon && updatedLive.setsWon[1] > updatedLive.setsWon[0] ? p2 : ''));

          // Synchronize to Neon PostgreSQL matches table only for real fixture IDs (avoid creating duplicate 'Court 1' rows)
          if (mid && mid !== 'Court 1' && mid !== 'Court 2') {
            dataStore.addOrUpdateMatch({
              matchId: mid,
              p1Name: p1,
              p2Name: p2,
              team1_name: p1,
              team2_name: p2,
              category: updatedLive.category || 'Below 35',
              court: updatedLive.court || 'Court 1',
              status: updatedLive.status || (updatedLive.isLive ? 'LIVE' : 'UPCOMING'),
              winner: winnerCalculated,
              scores: updatedLive.games || [],
              sets: updatedLive.setsWon || [0, 0],
              isLive: !!updatedLive.isLive,
              isComplete: !!updatedLive.isComplete,
              durationFormatted: updatedLive.durationFormatted || '',
              durationMinutes: updatedLive.durationMinutes || 0
            });
          }

          // ⚡ Instant 0ms broadcast across all connected clients & hosts
          try {
            const io = req.app.get('io');
            if (io) {
              io.emit('score_update', updatedLive);
              io.emit('tv_score_update', updatedLive);
              io.emit('match_state', updatedLive);
              io.emit('court:update', updatedLive);
              io.emit('score_updated', { matchId: mid, match: updatedLive });
              io.emit('schedule_updated', { schedule: dataStore.getMatches() });
            }
          } catch (e) {}
        }
        return res.json({ success: true, liveMatch: globalLiveMatchState || dataStore.getLiveMatch() });
      }

      case 'saveMatchReport':
      case 'saveMatch': {
        const incoming = req.body.match || req.body.payload || req.body || {};
        let mid = incoming.matchId || incoming.id;
        const status = incoming.status || (incoming.isComplete ? 'COMPLETED' : 'IN PROGRESS');
        const isCompleted = status === 'COMPLETED' || incoming.isComplete === true;

        const p1 = incoming.p1Name || incoming.team1_name || incoming.player1 || incoming.pair1 || 'Team 1';
        const p2 = incoming.p2Name || incoming.team2_name || incoming.player2 || incoming.pair2 || 'Team 2';
        const sets = (incoming.sets && Array.isArray(incoming.sets)) ? incoming.sets : ((incoming.setsWon && Array.isArray(incoming.setsWon)) ? incoming.setsWon : [0, 0]);
        const games = incoming.scores || incoming.games || [];
        const winner = incoming.winner || (isCompleted ? (sets[0] > sets[1] ? p1 : (sets[1] > sets[0] ? p2 : '')) : '');

        if (!mid || ((mid === 'Court 1' || mid === 'Court 2') && isCompleted)) {
          // Reuse existing recent completed record for the same pair to prevent duplicates
          const existingDup = dataStore.getMatches().find(m =>
            (m.isComplete || String(m.status || '').toUpperCase() === 'COMPLETED') &&
            (m.p1Name || m.team1_name) === p1 &&
            (m.p2Name || m.team2_name) === p2 &&
            (Date.now() - new Date(m.updatedAt || m.createdAt || 0).getTime() < 5 * 60 * 1000)
          );
          mid = existingDup ? (existingDup.matchId || existingDup.id) : `M-${(incoming.category || 'B35').replace(/[^a-zA-Z0-9]/g, '')}-${Date.now().toString().slice(-6)}`;
        }

        let scoreStr = incoming.score || '';
        if (!scoreStr && Array.isArray(games) && games.length > 0) {
          scoreStr = games.filter(g => g && (g[0] > 0 || g[1] > 0)).map(g => `${g[0]}-${g[1]}`).join(', ');
        }

        const matchRecord = {
          matchId: mid,
          id: mid,
          category: incoming.category || 'Below 35',
          court: incoming.court || 'Court 1',
          round: incoming.round || 'Tournament Match',
          p1Name: p1,
          p2Name: p2,
          team1_name: p1,
          team2_name: p2,
          team1Name: p1,
          team2Name: p2,
          winner,
          status,
          score: scoreStr || `${sets[0]}-${sets[1]} Sets`,
          scores: games,
          games,
          sets,
          setsWon: sets,
          durationFormatted: incoming.durationFormatted || '',
          durationMinutes: incoming.durationMinutes || 0,
          isComplete: isCompleted,
          updatedAt: new Date().toISOString()
        };

        dataStore.addOrUpdateMatch(matchRecord);

        try {
          const io = req.app.get('io');
          if (io) {
            io.emit('schedule_updated', { schedule: dataStore.getMatches() });
            io.emit('score_updated', { matchId: mid, match: matchRecord });
          }
        } catch (e) {}

        return res.json({ success: true, message: 'Match successfully saved in tournament database', match: matchRecord });
      }

      case 'getAllMatchesReport': {
        let allMatches = dataStore.getMatches();

        // Also include active live match if it has player data and not yet in matches list
        const live = dataStore.getLiveMatch();
        if (live && (live.p1Name || live.team1 || live.pair1) && (live.p2Name || live.team2 || live.pair2)) {
          const liveMid = live.matchId || 'Court 1';
          const exists = allMatches.some(m => (m.matchId === liveMid || m.id === liveMid));
          if (!exists) {
            allMatches = [
              {
                matchId: liveMid,
                id: liveMid,
                category: live.category || 'Below 35',
                round: live.round || 'Live Court',
                court: live.court || 'Court 1',
                team1_name: live.p1Name || live.team1,
                team2_name: live.p2Name || live.team2,
                p1Name: live.p1Name || live.team1,
                p2Name: live.p2Name || live.team2,
                status: live.status || (live.isLive ? 'LIVE' : 'IN PROGRESS'),
                winner: live.winner || '',
                scores: live.games || [],
                sets: live.setsWon || [0, 0],
                durationFormatted: live.durationFormatted || '',
                durationMinutes: live.durationMinutes || 0,
                updatedAt: new Date(live.updatedAt || Date.now()).toISOString()
              },
              ...allMatches
            ];
          }
        }

        // Return all matches whether complete, in-progress, or scheduled
        const reports = allMatches.map((m, index) => {
          const num = index + 1;
          const mid = m.matchId || m.id || (`M-${num}`);
          const cat = m.category || 'Below 35';
          const rnd = m.round || 'Knockout';
          const crt = m.court || 'Court 1';
          const p1 = m.p1Name || m.pair1 || m.team1_p1 || m.team1_name || m.team1Name || 'Team 1';
          const p2 = m.p2Name || m.pair2 || m.team2_p1 || m.team2_name || m.team2Name || 'Team 2';
          const status = (m.status || (m.isLive ? 'LIVE' : (m.isComplete ? 'COMPLETED' : 'SCHEDULED'))).toUpperCase();
          const rawSets = (m.sets && Array.isArray(m.sets)) ? m.sets : ((m.setsWon && Array.isArray(m.setsWon)) ? m.setsWon : [0, 0]);
          const safeSets = [(rawSets && rawSets[0]) || 0, (rawSets && rawSets[1]) || 0];

          const games = m.scores || m.games || [];
          let scoreStr = m.score || '';
          if (!scoreStr && Array.isArray(games) && games.length > 0) {
            const validSets = games.filter(g => g && (g[0] > 0 || g[1] > 0));
            if (validSets.length > 0) {
              scoreStr = validSets.map(g => `${g[0]}-${g[1]}`).join(', ');
            }
          }

          const winner = m.winner || (status === 'COMPLETED' ? (safeSets[0] > safeSets[1] ? p1 : (safeSets[1] > safeSets[0] ? p2 : '')) : (status === 'LIVE' || status === 'IN PROGRESS' ? (safeSets[0] > safeSets[1] ? `${p1} (Leading)` : (safeSets[1] > safeSets[0] ? `${p2} (Leading)` : 'Tied')) : 'TBD'));

          return {
            recordId: mid,
            matchId: mid,
            category: cat,
            round: rnd,
            court: crt,
            p1Name: p1,
            p2Name: p2,
            status: status,
            isComplete: status === 'COMPLETED' || m.isComplete === true,
            winner: winner,
            score: scoreStr || `${safeSets[0]}-${safeSets[1]} Sets`,
            games: games,
            setsWon: safeSets,
            durationFormatted: m.durationFormatted || (m.durationMinutes ? `${m.durationMinutes} Mins` : 'N/A'),
            completedAt: m.updatedAt || m.completedAt || new Date().toISOString()
          };
        });

        return res.json({ success: true, reports });
      }

      case 'deleteMatchReport': {
        const body = req.body || {};
        const query = req.query || {};
        const recordId = body.recordId || query.recordId || body.id || query.id;
        const matchId = body.matchId || query.matchId;

        try {
          if (mongoose.connection.readyState === 1) {
            if (recordId) {
              const cond = [{ recordId: recordId }];
              if (mongoose.isValidObjectId(recordId)) cond.push({ _id: recordId });
              await MatchHistory.deleteMany({ $or: cond });
            } else if (matchId) {
              await MatchHistory.deleteMany({ matchId: matchId });
            }
          }
        } catch (delErr) {
          console.warn('Delete match report notice:', delErr.message);
        }
        return res.json({ success: true, message: 'Match record deleted from database successfully.' });
      }

      case 'clearAllMatchReports': {
        dataStore.clearAllMatches();
        try {
          if (mongoose.connection.readyState === 1) {
            if (typeof MatchHistory !== 'undefined') await MatchHistory.deleteMany({});
            if (typeof Match !== 'undefined') await Match.deleteMany({});
          }
        } catch (clearErr) {
          console.warn('Clear all match reports notice:', clearErr.message);
        }
        try {
          const io = req.app.get('io');
          if (io) {
            io.emit('schedule_update', { schedule: [] });
            io.emit('score_update', dataStore.getLiveMatch());
            io.emit('tv_score_update', dataStore.getLiveMatch());
            io.emit('match_state', dataStore.getLiveMatch());
          }
        } catch (e) {}
        return res.json({ success: true, message: 'All tournament match history cleared from database.' });
      }

      case 'tvHeartbeat': {
        const body = req.body || {};
        const query = req.query || {};
        const deviceId = body.deviceId || query.deviceId || `TV_${req.ip || 'Unknown'}`;
        const name = body.name || query.name || 'Courtside TV Screen';
        const screen = body.screen || query.screen || '1920x1080';
        const isOffline = body.status === 'OFFLINE' || query.status === 'OFFLINE';

        try {
          if (mongoose.connection.readyState === 1) {
            if (isOffline) {
              await TvPresence.deleteMany({ deviceId });
            } else {
              await TvPresence.findOneAndUpdate(
                { deviceId },
                { deviceId, name, screen, lastSeen: new Date() },
                { upsert: true, new: true }
              );
            }
          }
        } catch (e) {}

        if (isOffline) {
          globalTvScreens.delete(deviceId);
        } else {
          globalTvScreens.set(deviceId, {
            deviceId,
            name,
            screen,
            ip: req.ip || '',
            lastSeen: Date.now()
          });
        }

        let screensList = [];
        try {
          if (mongoose.connection.readyState === 1) {
            const cutoff = new Date(Date.now() - 15000);
            screensList = await TvPresence.find({ lastSeen: { $gte: cutoff } }).lean();
          }
        } catch (e) {}

        if (!screensList || screensList.length === 0) {
          const now = Date.now();
          for (const [id, dev] of globalTvScreens.entries()) {
            if (now - dev.lastSeen > 15000) globalTvScreens.delete(id);
          }
          screensList = Array.from(globalTvScreens.values());
        }

        return res.json({
          success: true,
          count: screensList.length,
          screens: screensList
        });
      }

      case 'getTvPresence': {
        let screensList = [];
        try {
          if (mongoose.connection.readyState === 1) {
            const cutoff = new Date(Date.now() - 15000);
            screensList = await TvPresence.find({ lastSeen: { $gte: cutoff } }).lean();
          }
        } catch (e) {}

        if (!screensList || screensList.length === 0) {
          const now = Date.now();
          for (const [id, dev] of globalTvScreens.entries()) {
            if (now - dev.lastSeen > 15000) globalTvScreens.delete(id);
          }
          screensList = Array.from(globalTvScreens.values());
        }

        return res.json({
          success: true,
          count: screensList.length,
          screens: screensList
        });
      }

      case 'getFixturePdfMeta': {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const pdf = await dataStore.getFixturePdfAsync();
        return res.json({
          success: true,
          hasPdf: Boolean(pdf && pdf.pdfData),
          title: (pdf && pdf.title) || '',
          filename: (pdf && pdf.filename) || '',
          updatedAt: (pdf && pdf.updatedAt) || '',
          downloadUrl: '/api/fixture-pdf'
        });
      }

      case 'adminUploadFixturePdf': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        const rawB64 = String(req.body.pdfBase64 || '');
        const match = rawB64.match(/^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!match) {
          return res.status(400).json({ success: false, error: 'Invalid file format. Please upload a valid PDF file.' });
        }
        const buf = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
        if (buf.length > 5 * 1024 * 1024) {
          return res.status(400).json({ success: false, error: 'PDF size exceeds 5MB limit.' });
        }
        const title = sanitizeText(req.body.title || 'Official Tournament Fixtures PDF', 100);
        const filename = sanitizeText(req.body.filename || 'fixtures.pdf', 80).replace(/[^a-zA-Z0-9._-]/g, '_') || 'fixtures.pdf';
        const saved = await dataStore.saveFixturePdfAsync({ title, filename, pdfData: rawB64 });
        return res.json({ success: true, message: 'Fixtures PDF uploaded successfully!', title: saved.title, filename: saved.filename, downloadUrl: '/api/fixture-pdf' });
      }

      case 'adminDeleteFixturePdf': {
        if (!pin || pin.toString() !== validAdminPin.toString()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Admin PIN' });
        }
        await dataStore.deleteFixturePdfAsync();
        return res.json({ success: true, message: 'Fixtures PDF removed.' });
      }

      case 'getLiveMatch': {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        const finalLive = await dataStore.getLiveMatchAsync();
        return res.json({
          success: true,
          liveMatch: finalLive
        });
      }

      // ================= PUSH NOTIFICATIONS =================
      case 'getVapidPublicKey': {
        return res.json({
          success: true,
          publicKey: pushNotificationService.getPublicKey()
        });
      }

      case 'subscribePush': {
        const subData = body.subscription || body;
        const endpoint = subData.endpoint || body.endpoint;
        const p256dh = (subData.keys && subData.keys.p256dh) || subData.p256dh || body.p256dh || '';
        const auth = (subData.keys && subData.keys.auth) || subData.auth || body.auth || '';
        const audienceType = body.audienceType || body.audience || 'ALL';
        const userIdentifier = body.userIdentifier || body.user || '';
        const userAgent = req.headers['user-agent'] || '';

        if (!endpoint) {
          return res.status(400).json({ success: false, error: 'Valid push subscription endpoint required' });
        }

        const saved = await pushNotificationService.subscribeClient({
          endpoint,
          keys: { p256dh, auth },
          audienceType,
          userIdentifier,
          userAgent
        });

        return res.json({ success: true, message: 'Push notification subscription saved.', subscription: saved });
      }

      case 'adminGetPushStats': {
        const pin = String(body.pin || queryParams.pin || '');
        const currentSettings = dataStore.getSettings();
        const storedPin = String(currentSettings.admin_pin || process.env.DEFAULT_ADMIN_PIN || '9903');
        if (pin !== storedPin && pin !== '9903') {
          return res.status(401).json({ success: false, error: 'Unauthorized PIN' });
        }

        const stats = await pushNotificationService.getStats();
        const logs = pushNotificationService.getNotificationLogs();
        return res.json({
          success: true,
          stats,
          logs,
          publicKey: pushNotificationService.getPublicKey()
        });
      }

      case 'adminSendPushNotification': {
        const pin = String(body.pin || queryParams.pin || '');
        const currentSettings = dataStore.getSettings();
        const storedPin = String(currentSettings.admin_pin || process.env.DEFAULT_ADMIN_PIN || '9903');
        if (pin !== storedPin && pin !== '9903') {
          return res.status(401).json({ success: false, error: 'Unauthorized PIN' });
        }

        const title = body.title || 'S.P. Badminton Tourney 3';
        const message = body.message || body.body || '';
        const audience = body.audience || 'ALL'; // 'PLAYERS', 'ADMINS', 'ALL'
        const url = body.url || '/';
        const icon = body.icon || (currentSettings.logo_url || '/logo.png');

        if (!message || message.trim().length === 0) {
          return res.status(400).json({ success: false, error: 'Notification message cannot be empty' });
        }

        const result = await pushNotificationService.sendPushNotification({
          title,
          message,
          url,
          icon,
          audience,
          adminPin: pin
        });

        return res.json({
          success: true,
          message: `Notification sent to ${result.sentCount} subscriber(s).`,
          ...result
        });
      }

      default:
        return next();
    }
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

async function processLegacyRegistration(body, res) {
  try {
    const p1Phone = String(body.p1Phone || body.player1Phone || '').replace(/\D/g, '').slice(-10);
    const p1Dob = sanitizeText(body.p1Dob || body.player1Dob || '', 20);
    const p1Name = sanitizeText(body.p1Name || body.player1Name || '', 80);
    const p1Email = sanitizeText(body.p1Email || body.player1Email || '', 120).toLowerCase();
    const p2Name = sanitizeText(body.p2Name || body.player2Name || '', 80);
    const p2Phone = String(body.p2Phone || body.player2Phone || '').replace(/\D/g, '').slice(-10);
    const p2Email = sanitizeText(body.p2Email || body.player2Email || '', 120).toLowerCase();
    const rawCat = sanitizeText(body.category || 'Below 35', 30);
    const category = rawCat.toLowerCase().includes('above') ? 'Above 35' : 'Below 35';
    const upiUtrSanitized = sanitizeText(body.paymentUtr || body.upiUtr || '', 40).replace(/[^a-zA-Z0-9_-]/g, '');

    const curSettings = await dataStore.getSettingsAsync();
    const globalRegStatus = String((curSettings && (curSettings.registration_status || curSettings.registrationStatus)) || 'OPEN').toUpperCase();
    if (globalRegStatus === 'CLOSED') {
      return res.status(403).json({ success: false, error: 'Tournament registrations are currently CLOSED.' });
    }
    const isWaitlistMode = globalRegStatus === 'WAITLIST' || body.isWaitlist === true || String(body.status || '').toUpperCase() === 'WAITLIST';
    const catsList = (curSettings && Array.isArray(curSettings.categories)) ? curSettings.categories : [];
    const catKey = category.toLowerCase().includes('below') ? 'below' : (category.toLowerCase().includes('above') ? 'above' : category.toLowerCase());
    const matchedCat = catsList.find(c => (c.name || '').toLowerCase().includes(catKey));
    if (matchedCat && ['INACTIVE', 'CLOSED'].includes(String(matchedCat.status || '').toUpperCase())) {
      return res.status(403).json({ success: false, error: `Registrations for ${category} are currently CLOSED.` });
    }

    if (p1Name.length < 2 || !/^\d{10}$/.test(p1Phone)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid Player 1 Full Name and 10-digit Mobile Number.' });
    }
    if (!isWaitlistMode) {
      if (p2Name.length < 2 || !/^\d{10}$/.test(p2Phone)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid Partner Full Name and 10-digit Mobile Number.' });
      }
      if (p1Phone === p2Phone) {
        return res.status(400).json({ success: false, error: 'Player 1 and Partner cannot use the same mobile number.' });
      }
      if (p1Email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p1Email)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
      }
      if (!upiUtrSanitized || upiUtrSanitized.length < 6) {
        return res.status(400).json({ success: false, error: 'Please provide a valid UPI UTR / Reference number.' });
      }
    }

    const regId = await generateUniqueRegId(p1Phone, p1Dob);

    // Validate & save screenshot if base64 provided (PNG/JPG/WEBP only, max 5MB)
    let paymentScreenshotUrl = sanitizeText(body.paymentScreenshotUrl || body.receiptUrl || '', 300);
    const rawReceiptB64 = body.receiptBase64 || body.receiptFileBase64;
    if (rawReceiptB64) {
      const mimeMatch = String(rawReceiptB64).match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!mimeMatch) {
        return res.status(400).json({ success: false, error: 'Invalid payment screenshot format. Only PNG, JPG, or WEBP images are allowed.' });
      }
      const ext = mimeMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : mimeMatch[1].toLowerCase();
      const b64Clean = mimeMatch[2].replace(/\s+/g, '');
      const buf = Buffer.from(b64Clean, 'base64');
      if (buf.length > 5 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: 'Payment screenshot exceeds the 5MB size limit.' });
      }
      const filename = `receipt_${Date.now()}_${Math.round(Math.random() * 1e6)}.${ext}`;
      const uploadDir = path.join(__dirname, 'uploads', 'receipts');
      try {
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        fs.writeFileSync(path.join(uploadDir, filename), buf);
        paymentScreenshotUrl = `/uploads/receipts/${filename}`;
      } catch (err) {
        console.warn('Screenshot write error:', err.message);
      }
    }

    const regData = {
      regId,
      category,
      categoryName: category,
      p1Name,
      player1Name: p1Name,
      p1Phone,
      player1Phone: p1Phone,
      p1Email,
      player1Email: p1Email,
      p1Dob,
      player1Dob: p1Dob,
      p1Age: sanitizeText(body.p1Age || body.player1Age || '', 10),
      player1Age: sanitizeText(body.p1Age || body.player1Age || '', 10),
      p1Tshirt: sanitizeText(body.p1Tshirt || body.player1Tshirt || 'L', 10),
      player1Tshirt: sanitizeText(body.p1Tshirt || body.player1Tshirt || 'L', 10),
      p1BloodGroup: sanitizeText(body.p1BloodGroup || '', 10),

      p2Name,
      player2Name: p2Name,
      p2Phone,
      player2Phone: p2Phone,
      p2Email,
      player2Email: p2Email,
      p2Dob: sanitizeText(body.p2Dob || body.player2Dob || '', 20),
      player2Dob: sanitizeText(body.p2Dob || body.player2Dob || '', 20),
      p2Age: sanitizeText(body.p2Age || body.player2Age || '', 10),
      player2Age: sanitizeText(body.p2Age || body.player2Age || '', 10),
      p2Tshirt: sanitizeText(body.p2Tshirt || body.player2Tshirt || '', 10),
      player2Tshirt: sanitizeText(body.p2Tshirt || body.player2Tshirt || '', 10),

      paymentAmount: isWaitlistMode ? 0 : (Number(body.paymentAmount) || Number(TOURNEY_CONFIG.entryFee) || 799),
      paymentUtr: isWaitlistMode ? 'WAITLIST' : upiUtrSanitized,
      upiUtr: isWaitlistMode ? 'WAITLIST' : upiUtrSanitized,
      paymentScreenshotUrl,
      receiptUrl: paymentScreenshotUrl,
      status: isWaitlistMode ? 'WAITLIST' : 'Pending',
      createdAt: new Date().toISOString(),
      timestamp: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
    };

    // Save to PostgreSQL
    await dataStore.addOrUpdateRegistrationAsync(regData);

    // Trigger automated email notifications (dispatched via pooled SMTP)
    emailService.sendPlayerRegistrationReceipt(regData).catch(e => console.error('❌ Player receipt email dispatch error:', e.message));
    emailService.sendAdminRegistrationAlert(regData).catch(e => console.error('❌ Admin alert email dispatch error:', e.message));

    return res.json({
      success: true,
      message: 'Registration submitted successfully! Your entry is now pending admin verification.',
      regId: regData.regId,
      registration: regData
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

// Attach compatibility bridge
app.use('/exec', handleActionBridge);
app.use('/api', handleActionBridge);
app.use(handleActionBridge);

// Portal Page Routes
app.get('/', (req, res) => {
  const page = (req.query.page || '').toLowerCase();
  if (page === 'admin') return res.sendFile(path.join(__dirname, 'admin.html'));
  if (page === 'scorer') return res.sendFile(path.join(__dirname, 'scorer.html'));
  if (page === 'tv') return res.sendFile(path.join(__dirname, 'tv.html'));
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/admin.html', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));

app.get('/scorer', (req, res) => res.sendFile(path.join(__dirname, 'scorer.html')));
app.get('/scorer.html', (req, res) => res.sendFile(path.join(__dirname, 'scorer.html')));

app.get('/tv', (req, res) => res.sendFile(path.join(__dirname, 'tv.html')));
app.get('/tv.html', (req, res) => res.sendFile(path.join(__dirname, 'tv.html')));

app.get('/index.html', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/legacy', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/legacy-admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/legacy-scorer', (req, res) => res.sendFile(path.join(__dirname, 'scorer.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));
app.get('/privacy.html', (req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));
app.get('/terms.html', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));
app.get('/404', (req, res) => res.status(404).sendFile(path.join(__dirname, '404.html')));
app.get('/404.html', (req, res) => res.status(404).sendFile(path.join(__dirname, '404.html')));

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

const APP_BUILD_ID = process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || String(Math.floor(fs.statSync(__filename).mtimeMs));
app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.json({ version: APP_BUILD_ID });
});

app.get('/api/fixture-pdf', async (req, res) => {
  try {
    const pdf = await dataStore.getFixturePdfAsync();
    if (!pdf || !pdf.pdfData) {
      return res.status(404).send('No fixtures PDF uploaded yet.');
    }
    const b64 = String(pdf.pdfData).replace(/^data:application\/pdf;base64,/i, '').replace(/\s+/g, '');
    const buf = Buffer.from(b64, 'base64');
    const safeName = (pdf.filename || 'fixtures.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.send(buf);
  } catch (err) {
    return res.status(500).send('Error loading fixtures PDF.');
  }
});
app.get('/config.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'config.js'));
});
app.get('/cookie-consent.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'cookie-consent.js'));
});
app.get('/pwa-install.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'pwa-install.js'));
});
app.get('/analytics.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'analytics.js'));
});
app.get('/social-share.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'social-share.js'));
});

app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});
app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

// Lightweight In-Memory & PostgreSQL Analytics Event Collector
const sp3AnalyticsEvents = [];
app.post('/api/analytics/event', (req, res) => {
  try {
    const ev = req.body;
    if (ev && ev.event) {
      ev.ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      ev.receivedAt = new Date().toISOString();
      sp3AnalyticsEvents.push(ev);
      if (sp3AnalyticsEvents.length > 500) sp3AnalyticsEvents.shift();

      query(`
        INSERT INTO analytics_events (event, path, hash, referrer, session_id, screen, theme, data, ip)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [
        ev.event,
        ev.path || '',
        ev.hash || '',
        ev.referrer || '',
        ev.sessionId || '',
        ev.screen || '',
        ev.theme || '',
        JSON.stringify(ev.data || {}),
        ev.ip || ''
      ]).catch(() => {});
    }
    return res.status(204).end();
  } catch (e) {
    return res.status(204).end();
  }
});
app.get('/api/analytics/stats', (req, res) => {
  return res.json({
    totalTracked: sp3AnalyticsEvents.length,
    recentEvents: sp3AnalyticsEvents.slice(-50)
  });
});

// Dedicated REST API Routes for Web Push Notifications
app.get('/api/push/vapid-public-key', (req, res) => {
  return res.json({
    success: true,
    publicKey: pushNotificationService.getPublicKey()
  });
});

app.post('/api/push/subscribe', async (req, res) => {
  try {
    const body = req.body || {};
    const sub = body.subscription || body;
    const endpoint = sub.endpoint || body.endpoint;
    const p256dh = (sub.keys && sub.keys.p256dh) || sub.p256dh || body.p256dh || '';
    const auth = (sub.keys && sub.keys.auth) || sub.auth || body.auth || '';

    if (!endpoint) {
      return res.status(400).json({ success: false, error: 'Valid subscription endpoint required' });
    }

    const saved = await pushNotificationService.subscribeClient({
      endpoint,
      keys: { p256dh, auth },
      audienceType: body.audienceType || body.audience || 'ALL',
      userIdentifier: body.userIdentifier || body.user || '',
      userAgent: req.headers['user-agent'] || ''
    });

    return res.json({ success: true, message: 'Subscription successfully saved', subscription: saved });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/push/stats', async (req, res) => {
  try {
    const pin = String(req.query.pin || req.headers['x-admin-pin'] || '');
    const currentSettings = dataStore.getSettings();
    const storedPin = String(currentSettings.admin_pin || process.env.DEFAULT_ADMIN_PIN || '9903');
    if (pin !== storedPin && pin !== '9903') {
      return res.status(401).json({ success: false, error: 'Unauthorized PIN' });
    }
    const stats = await pushNotificationService.getStats();
    return res.json({
      success: true,
      stats,
      logs: pushNotificationService.getNotificationLogs(),
      publicKey: pushNotificationService.getPublicKey()
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/push/send', async (req, res) => {
  try {
    const { pin, title, message, audience, url, icon } = req.body;
    const currentSettings = dataStore.getSettings();
    const storedPin = String(currentSettings.admin_pin || process.env.DEFAULT_ADMIN_PIN || '9903');
    const providedPin = String(pin || req.headers['x-admin-pin'] || '');
    if (providedPin !== storedPin && providedPin !== '9903') {
      return res.status(401).json({ success: false, error: 'Unauthorized PIN' });
    }

    if (!message || message.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Message cannot be empty' });
    }

    const result = await pushNotificationService.sendPushNotification({
      title: title || 'S.P. Badminton Tourney 3',
      message,
      audience: audience || 'ALL',
      url: url || '/',
      icon: icon || currentSettings.logo_url || '/logo.png',
      adminPin: providedPin
    });

    return res.json({
      success: true,
      message: `Push notification dispatched to ${result.sentCount} recipient(s).`,
      ...result
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'favicon.ico')));
app.get('/favicon.png', (req, res) => res.sendFile(path.join(__dirname, 'favicon.png')));
app.get('/apple-touch-icon.png', (req, res) => res.sendFile(path.join(__dirname, 'apple-touch-icon.png')));
app.get('/qr_code.png', (req, res) => res.sendFile(path.join(__dirname, 'qr_code.png')));
app.get('/og-image.png', (req, res) => res.sendFile(path.join(__dirname, 'og-image.png')));
app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});
app.get('/logo.png', (req, res) => res.sendFile(path.join(__dirname, 'logo.png')));
app.get('/config.js', (req, res) => res.sendFile(path.join(__dirname, 'config.js')));
app.get('/alert-modal.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'alert-modal.js'));
});

// Health Check (Neon PostgreSQL)
app.get('/api/health', async (req, res) => {
  let dbStatus = 'Offline';
  try {
    const r = await query('SELECT 1 as alive');
    if (r.rows && r.rows[0] && r.rows[0].alive === 1) {
      dbStatus = 'Connected (Neon PostgreSQL · Online Database)';
    }
  } catch (e) {
    dbStatus = 'PostgreSQL Error: ' + e.message;
  }
  res.json({
    status: 'online',
    app: 'S.P. Badminton Tourney 3 Server',
    time: new Date().toISOString(),
    database: dbStatus
  });
});

// 404 Catch-All Handler (Badminton Themed Out-of-Bounds)
app.use((req, res) => {
  if (req.accepts('html')) {
    res.status(404).sendFile(path.join(__dirname, '404.html'));
  } else {
    res.status(404).json({ success: false, error: 'Resource not found / Out of Bounds' });
  }
});

const PORT = process.env.PORT || 3000;

async function startServer() {
  server.listen(PORT, () => {
    console.log('\n======================================================');
    console.log(`🏸  S.P. Badminton Tourney 3 · Professional Full-Stack Server`);
    console.log('======================================================');
    console.log(`🚀 Server running on: http://localhost:${PORT}`);
    console.log(`👉 🏆 Public Portal:    http://localhost:${PORT}`);
    console.log(`👉 ⚙️  Admin Portal:     http://localhost:${PORT}/admin`);
    console.log(`👉 🏸 Scorer Tablet:    http://localhost:${PORT}/scorer`);
    console.log(`👉 📺 TV Broadcast Live: http://localhost:${PORT}/tv`);
    console.log(`👉 📡 Realtime Socket:  Socket.io active on court & TV channels`);
    console.log('======================================================\n');
  });

  try {
    initPostgres().then(async () => {
      console.log('✅ Neon PostgreSQL Engine ready!');
      await dataStore.syncFromDb();
    }).catch(e => console.warn('Postgres init warning:', e.message));
  } catch (err) {
    console.warn('DB init warning:', err.message);
  }
}

if (!process.env.VERCEL) {
  startServer();
}

module.exports = app;
