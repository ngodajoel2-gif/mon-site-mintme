const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const REWARD_USD_PER_HOUR = 0.002;
const ONE_HOUR_MS = 3600 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;

const FAUCETPAY_API_KEY = process.env.FAUCETPAY_API_KEY || '';
const FAUCETPAY_CURRENCY = process.env.FAUCETPAY_CURRENCY || 'TRX';
const CURRENCY_PRICE_USD = Number(process.env.CURRENCY_PRICE_USD || 0.259);

const statsByAddress = new Map(); // normalizedAddress -> { completedHours: number, totalPaidUsd: number }
const sessions = new Map();         // sessionId -> { address, deviceId, deviceFingerprint, currentHourStartMs, lastHeartbeatMs, active }
const invalidAddresses = new Set(); // adresses rejetées par FaucetPay

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function buildDeviceFingerprint(req) {
  const ip = getClientIp(req);
  const ua = String(req.headers['user-agent'] || '').trim().toLowerCase();
  const lang = String(req.headers['accept-language'] || '').trim().toLowerCase();
  const platform = String(req.headers['sec-ch-ua-platform'] || '').trim().toLowerCase();
  const raw = `${ip}|${ua}|${lang}|${platform}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function normalizeRecipient(raw) {
  return String(raw || '').trim().toLowerCase();
}

function cleanDeviceId(raw) {
  const val = String(raw || '').trim();
  return /^[a-zA-Z0-9_-]{12,128}$/.test(val) ? val : '';
}

function isValidEmailOrWallet(value) {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const trxRegex = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
  const evmRegex = /^0x[a-fA-F0-9]{40}$/;
  return emailRegex.test(value) || trxRegex.test(value) || evmRegex.test(value);
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [id, s] of sessions.entries()) {
    if (s.active && now - s.lastHeartbeatMs > HEARTBEAT_TIMEOUT_MS) {
      s.active = false;
    }
  }
}

function getUserStats(address) {
  if (!statsByAddress.has(address)) {
    statsByAddress.set(address, { completedHours: 0, totalPaidUsd: 0 });
  }
  return statsByAddress.get(address);
}

async function sendFaucetPayReward(address, amountUsd) {
  const coinAmount = amountUsd / CURRENCY_PRICE_USD;
  const satoshis = Math.max(1, Math.round(coinAmount * 1e8));

  if (!FAUCETPAY_API_KEY) {
    console.warn(`[SIMULATION] ${amountUsd.toFixed(4)} USD (${satoshis} satoshis ${FAUCETPAY_CURRENCY}) -> ${address}`);
    return { ok: true, simulated: true };
  }

  const params = new URLSearchParams();
  params.append('api_key', FAUCETPAY_API_KEY);
  params.append('amount', String(satoshis));
  params.append('to', address);
  params.append('currency', FAUCETPAY_CURRENCY);

  const response = await fetch('https://faucetpay.io/api/v1/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const data = await response.json();
  if (data.status !== 200) {
    const msg = String(data.message || 'Erreur FaucetPay');
    if (/not found|invalid|does not exist|user/i.test(msg)) {
      invalidAddresses.add(address);
    }
    throw new Error(msg);
  }
  return { ok: true, payoutId: data.payout_id || null };
}

app.post('/api/session/start', (req, res) => {
  cleanupExpiredSessions();

  const address = normalizeRecipient(req.body.address);
  const deviceId = cleanDeviceId(req.body.deviceId);
  const deviceFingerprint = buildDeviceFingerprint(req);

  if (!address || !isValidEmailOrWallet(address)) {
    return res.status(400).json({
      ok: false,
      error: 'Entrez un e-mail FaucetPay valide ou une adresse de portefeuille valide.'
    });
  }

  if (!deviceId) {
    return res.status(400).json({
      ok: false,
      error: 'Identifiant d’appareil invalide. Rechargez la page.'
    });
  }

  if (invalidAddresses.has(address)) {
    return res.status(400).json({
      ok: false,
      error: 'Cet e-mail ou cette adresse a déjà été refusé par FaucetPay.'
    });
  }

  // 1 seule session active par appareil (deviceId OU empreinte appareil)
  for (const s of sessions.values()) {
    if (s.active && (s.deviceId === deviceId || s.deviceFingerprint === deviceFingerprint)) {
      return res.status(429).json({
        ok: false,
        error: 'Une session est déjà active sur cet appareil. Fermez l’autre fenêtre ou navigateur.'
      });
    }
  }

  // 1 seule session active par adresse/e-mail
  for (const s of sessions.values()) {
    if (s.active && s.address === address) {
      return res.status(409).json({
        ok: false,
        error: 'Une session est déjà active pour cet e-mail/adresse.'
      });
    }
  }

  const stats = getUserStats(address);
  const sessionId = crypto.randomUUID();
  const now = Date.now();

  sessions.set(sessionId, {
    address,
    deviceId,
    deviceFingerprint,
    currentHourStartMs: now,
    lastHeartbeatMs: now,
    active: true
  });

  res.json({
    ok: true,
    sessionId,
    completedHours: stats.completedHours,
    totalPaidUsd: stats.totalPaidUsd
  });
});

app.post('/api/session/heartbeat', (req, res) => {
  const { sessionId } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session || !session.active) {
    return res.json({ ok: false });
  }

  const now = Date.now();
  if (now - session.lastHeartbeatMs > HEARTBEAT_TIMEOUT_MS) {
    session.active = false;
    return res.json({ ok: false });
  }

  session.lastHeartbeatMs = now;
  res.json({ ok: true });
});

app.post('/api/session/claim-hour', async (req, res) => {
  const { sessionId } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session || !session.active) {
    return res.status(400).json({ validated: false, error: 'Session inactive' });
  }

  const now = Date.now();
  const elapsedMs = now - session.currentHourStartMs;

  if (elapsedMs < ONE_HOUR_MS - 3000) {
    return res.status(400).json({ validated: false, error: 'Heure non terminée' });
  }

  try {
    await sendFaucetPayReward(session.address, REWARD_USD_PER_HOUR);

    const stats = getUserStats(session.address);
    stats.completedHours += 1;
    stats.totalPaidUsd = Number((stats.totalPaidUsd + REWARD_USD_PER_HOUR).toFixed(4));

    session.currentHourStartMs = now;
    session.lastHeartbeatMs = now;

    res.json({
      validated: true,
      completedHours: stats.completedHours,
      totalPaidUsd: stats.totalPaidUsd
    });
  } catch (err) {
    session.active = false;
    res.status(400).json({
      validated: false,
      error: err.message || 'Paiement refusé par FaucetPay'
    });
  }
});

app.post('/api/session/cancel', express.text({ type: '*/*' }), (req, res) => {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const session = sessions.get(body.sessionId);
    if (session) {
      session.active = false;
    }
  } catch (e) {}
  res.sendStatus(204);
});

app.listen(PORT, () => {
  console.log(`Serveur démarré sur le port ${PORT}`);
});