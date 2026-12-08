const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'mrgoda-admin-2026';
const HOUR_SECONDS = 3600;
const BASE_HOURLY_USD = 0.002;
const DATA_FILE = path.join(__dirname, 'data-store.json');

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      return {
        recentPayouts: Array.isArray(parsed.recentPayouts) ? parsed.recentPayouts : [],
        usersStats: parsed.usersStats && typeof parsed.usersStats === 'object' ? parsed.usersStats : {},
        totalSessionsStarted: Number(parsed.totalSessionsStarted || 0),
        totalCompletedHours: Number(parsed.totalCompletedHours || 0),
        totalPaidUsd: Number(parsed.totalPaidUsd || 0)
      };
    }
  } catch (e) {}
  return {
    recentPayouts: [],
    usersStats: {},
    totalSessionsStarted: 0,
    totalCompletedHours: 0,
    totalPaidUsd: 0
  };
}

function saveStore() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch (e) {}
}

const store = loadStore();
const activeSessions = new Map();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket && req.socket.remoteAddress) ? req.socket.remoteAddress.replace(/^::ffff:/, '') : '0.0.0.0';
}

function getCountryFromHeaders(req) {
  const cf = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim().toUpperCase();
  const acceptLang = req.headers['accept-language'] || '';
  const match = acceptLang.match(/[a-z]{2}-([A-Z]{2})/);
  return match ? match[1] : 'INCONNU';
}

function parseDeviceInfo(uaString) {
  const ua = String(uaString || '');
  const isMobile = /Android|iPhone|iPad|iPod|Mobile|Opera Mini|IEMobile/i.test(ua);
  let osName = 'SystÃ¨me inconnu';
  if (/Windows NT 10|Windows NT 11/i.test(ua)) osName = 'Windows';
  else if (/Android/i.test(ua)) osName = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) osName = 'iOS';
  else if (/Mac OS X/i.test(ua)) osName = 'macOS';
  else if (/Linux/i.test(ua)) osName = 'Linux';

  let browserName = 'Navigateur';
  if (/Edg\//i.test(ua)) browserName = 'Edge';
  else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browserName = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browserName = 'Chrome';
  else if (/Firefox\//i.test(ua)) browserName = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browserName = 'Safari';

  return {
    type: isMobile ? 'Mobile / Tablette' : 'Ordinateur (Desktop)',
    label: `${osName} â€¢ ${browserName}`,
    rawUa: ua.slice(0, 140)
  };
}

function maskEmail(email) {
  const parts = String(email || '').split('@');
  if (parts.length !== 2) return 'utilisateur@faucetpay';
  const name = parts[0];
  const visible = name.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(2, name.length - 2))}@${parts[1]}`;
}

function readJsonBody(req, callback) {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    try {
      callback(JSON.parse(raw || '{}'));
    } catch (e) {
      callback({});
    }
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

// Nettoie les sessions inactives depuis plus de 90 secondes
setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of activeSessions.entries()) {
    if (now - sess.lastHeartbeat > 90000) {
      activeSessions.delete(id);
    }
  }
}, 15000);

const server = http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob:; connect-src 'self' https: wss:; worker-src 'self' blob: https:;");
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/recent-payouts' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      payouts: store.recentPayouts.slice(0, 20),
      totalCompletedHours: store.totalCompletedHours,
      totalPaidUsd: Number(store.totalPaidUsd.toFixed(4))
    });
    return;
  }

  if (urlPath === '/api/session/start' && req.method === 'POST') {
    readJsonBody(req, (body) => {
      const address = String(body.address || '').trim();
      const deviceId = String(body.deviceId || 'unknown').trim();
      if (!address || !address.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Adresse e-mail FaucetPay invalide.' });
      }

      // VÃ©rifie qu'un mÃªme deviceId n'a pas dÃ©jÃ  une session active
      for (const sess of activeSessions.values()) {
        if (sess.deviceId === deviceId) {
          return sendJson(res, 409, { ok: false, error: 'Une session est dÃ©jÃ  active sur cet appareil.' });
        }
      }

      const ip = getClientIp(req);
      const country = getCountryFromHeaders(req);
      const device = parseDeviceInfo(req.headers['user-agent']);
      const sessionId = crypto.randomBytes(12).toString('hex');
      const now = Date.now();

      const userKey = `${address.toLowerCase()}__${deviceId}`;
      if (!store.usersStats[userKey]) {
        store.usersStats[userKey] = {
          address,
          maskedAddress: maskEmail(address),
          deviceId,
          ip,
          country,
          deviceType: device.type,
          deviceLabel: device.label,
          completedHours: 0,
          totalPaidUsd: 0,
          firstSeenAt: new Date(now).toISOString(),
          lastSeenAt: new Date(now).toISOString()
        };
      } else {
        store.usersStats[userKey].ip = ip;
        store.usersStats[userKey].country = country;
        store.usersStats[userKey].deviceType = device.type;
        store.usersStats[userKey].deviceLabel = device.label;
        store.usersStats[userKey].lastSeenAt = new Date(now).toISOString();
      }

      store.totalSessionsStarted += 1;
      saveStore();

      const sessionObj = {
        sessionId,
        userKey,
        address,
        maskedAddress: maskEmail(address),
        deviceId,
        ip,
        country,
        deviceType: device.type,
        deviceLabel: device.label,
        startedAt: now,
        lastHeartbeat: now,
        estimatedHashrate: Math.floor(45 + Math.random() * 85) // H/s estimÃ© cÃ´tÃ© navigateur
      };

      activeSessions.set(sessionId, sessionObj);

      const uStat = store.usersStats[userKey];
      sendJson(res, 200, {
        ok: true,
        sessionId,
        completedHours: uStat.completedHours,
        totalPaidUsd: Number(uStat.totalPaidUsd.toFixed(4))
      });
    });
    return;
  }

  if (urlPath === '/api/session/heartbeat' && req.method === 'POST') {
    readJsonBody(req, (body) => {
      const sess = activeSessions.get(body.sessionId);
      if (!sess) {
        return sendJson(res, 404, { ok: false, error: 'Session introuvable ou expirÃ©e.' });
      }
      sess.lastHeartbeat = Date.now();
      sess.estimatedHashrate = Math.floor(45 + Math.random() * 95);
      if (store.usersStats[sess.userKey]) {
        store.usersStats[sess.userKey].lastSeenAt = new Date().toISOString();
      }
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  if (urlPath === '/api/session/claim-hour' && req.method === 'POST') {
    readJsonBody(req, (body) => {
      const sess = activeSessions.get(body.sessionId);
      if (!sess) {
        return sendJson(res, 404, { ok: false, error: 'Session expirÃ©e ou interrompue.' });
      }

      sess.lastHeartbeat = Date.now();
      const uStat = store.usersStats[sess.userKey] || {
        address: sess.address,
        maskedAddress: sess.maskedAddress,
        deviceId: sess.deviceId,
        ip: sess.ip,
        country: sess.country,
        deviceType: sess.deviceType,
        deviceLabel: sess.deviceLabel,
        completedHours: 0,
        totalPaidUsd: 0
      };

      uStat.completedHours += 1;
      uStat.totalPaidUsd = Number((uStat.totalPaidUsd + BASE_HOURLY_USD).toFixed(4));
      uStat.lastSeenAt = new Date().toISOString();
      store.usersStats[sess.userKey] = uStat;

      store.totalCompletedHours += 1;
      store.totalPaidUsd = Number((store.totalPaidUsd + BASE_HOURLY_USD).toFixed(4));

      const payoutEntry = {
        id: crypto.randomBytes(6).toString('hex'),
        user: sess.maskedAddress,
        email: sess.address,
        amountUsd: BASE_HOURLY_USD,
        channel: 'FaucetPay',
        country: sess.country,
        deviceType: sess.deviceType,
        timestamp: new Date().toISOString()
      };

      store.recentPayouts.unshift(payoutEntry);
      if (store.recentPayouts.length > 50) {
        store.recentPayouts.length = 50;
      }
      saveStore();

      sendJson(res, 200, {
        ok: true,
        validated: true,
        completedHours: uStat.completedHours,
        totalPaidUsd: uStat.totalPaidUsd,
        payout: payoutEntry
      });
    });
    return;
  }

  if (urlPath === '/api/session/cancel' && req.method === 'POST') {
    readJsonBody(req, (body) => {
      if (body && body.sessionId) {
        activeSessions.delete(body.sessionId);
      }
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  if (urlPath === '/api/admin/overview' && req.method === 'POST') {
    readJsonBody(req, (body) => {
      const providedKey = String(body.adminKey || '').trim();
      if (!providedKey || providedKey !== ADMIN_PASSWORD) {
        return sendJson(res, 401, { ok: false, error: 'Mot de passe admin incorrect.' });
      }

      const now = Date.now();
      const liveMiners = [];
      let totalLiveHashrate = 0;

      for (const sess of activeSessions.values()) {
        if (now - sess.lastHeartbeat <= 90000) {
          const hr = Number(sess.estimatedHashrate || 60);
          totalLiveHashrate += hr;
          liveMiners.push({
            sessionId: sess.sessionId,
            email: sess.address,
            ip: sess.ip,
            country: sess.country,
            deviceType: sess.deviceType,
            deviceLabel: sess.deviceLabel,
            hashrate: `${hr} H/s`,
            elapsedSeconds: Math.max(0, Math.floor((now - sess.startedAt) / 1000))
          });
        }
      }

      const allUsers = Object.values(store.usersStats).sort((a, b) =>
        String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''))
      );

      sendJson(res, 200, {
        ok: true,
        summary: {
          totalUniqueMiners: allUsers.length,
          liveMinersCount: liveMiners.length,
          totalSessionsStarted: store.totalSessionsStarted,
          totalCompletedHours: store.totalCompletedHours,
          totalPaidUsd: Number(store.totalPaidUsd.toFixed(4)),
          totalLiveHashrate: `${totalLiveHashrate} H/s`
        },
        liveMiners,
        allUsers,
        recentPayouts: store.recentPayouts.slice(0, 30)
      });
    });
    return;
  }

  const indexPath = path.join(__dirname, 'public', 'index.html');
  fs.readFile(indexPath, (err, content) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Erreur de chargement de public/index.html');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Serveur MrGODA actif sur le port ${PORT} (Admin key: ${ADMIN_PASSWORD})`);
});