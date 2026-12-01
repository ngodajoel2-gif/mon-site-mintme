const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Réglages du paiement automatique par heure complète
const REWARD_USD_PER_HOUR = 0.002;
const ONE_HOUR_MS = 3600 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;

// Variables d'environnement à configurer dans Railway
const FAUCETPAY_API_KEY = process.env.FAUCETPAY_API_KEY || '';
const FAUCETPAY_CURRENCY = process.env.FAUCETPAY_CURRENCY || 'LTC';
const CURRENCY_PRICE_USD = Number(process.env.CURRENCY_PRICE_USD || 80);

// Suivi en mémoire par adresse FaucetPay et par session
const statsByAddress = new Map(); // address -> { completedHours: number, totalPaidUsd: number }
const sessions = new Map();         // sessionId -> { address, currentHourStartMs, lastHeartbeatMs, active }

function getUserStats(address) {
  if (!statsByAddress.has(address)) {
    statsByAddress.set(address, { completedHours: 0, totalPaidUsd: 0 });
  }
  return statsByAddress.get(address);
}

// Envoi automatique vers FaucetPay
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
    throw new Error(data.message || 'Erreur FaucetPay');
  }
  return { ok: true, payoutId: data.payout_id || null };
}

// Démarrer une session avec une adresse FaucetPay
app.post('/api/session/start', (req, res) => {
  const address = String(req.body.address || '').trim();
  if (!address) {
    return res.status(400).json({ ok: false, error: 'Veuillez entrer votre adresse FaucetPay.' });
  }

  const stats = getUserStats(address);
  const sessionId = crypto.randomUUID();
  const now = Date.now();

  sessions.set(sessionId, {
    address,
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

// Vérifier que l'utilisateur est toujours actif sur la page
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

// Valider 1 heure complète (60 min) et envoyer 0.002 USD
app.post('/api/session/claim-hour', async (req, res) => {
  const { sessionId } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session || !session.active) {
    return res.status(400).json({ validated: false, error: 'Session inactive' });
  }

  const now = Date.now();
  const elapsedMs = now - session.currentHourStartMs;

  // Vérification stricte d'1 heure pleine (tolérance de 3 secondes)
  if (elapsedMs < ONE_HOUR_MS - 3000) {
    return res.status(400).json({ validated: false, error: 'Heure non terminée' });
  }

  try {
    await sendFaucetPayReward(session.address, REWARD_USD_PER_HOUR);

    const stats = getUserStats(session.address);
    stats.completedHours += 1;
    stats.totalPaidUsd = Number((stats.totalPaidUsd + REWARD_USD_PER_HOUR).toFixed(4));

    // Réinitialiser pour la tranche d'1 heure suivante
    session.currentHourStartMs = now;
    session.lastHeartbeatMs = now;

    res.json({
      validated: true,
      completedHours: stats.completedHours,
      totalPaidUsd: stats.totalPaidUsd
    });
  } catch (err) {
    res.status(500).json({ validated: false, error: err.message || 'Erreur paiement FaucetPay' });
  }
});

// Annuler la tranche en cours si la personne quitte avant la fin de l'heure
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