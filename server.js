const express = require('express');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Récompense par heure complète (60 minutes)
const REWARD_PER_HOUR = 0.50;
const ONE_HOUR_MS = 3600 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;

const users = new Map();
const sessions = new Map();

app.post('/api/session/start', (req, res) => {
  const wallet = String(req.body.wallet || '').trim();
  if (!wallet) {
    return res.status(400).json({ ok: false, error: 'Entrez votre adresse ou pseudo.' });
  }

  if (!users.has(wallet)) {
    users.set(wallet, { balance: 0 });
  }

  const sessionId = crypto.randomUUID();
  const now = Date.now();

  sessions.set(sessionId, {
    wallet,
    currentHourStartMs: now,
    lastHeartbeatMs: now,
    paidHours: 0,
    active: true
  });

  res.json({
    ok: true,
    sessionId,
    balance: users.get(wallet).balance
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

app.post('/api/session/claim-hour', (req, res) => {
  const { sessionId } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session || !session.active) {
    return res.status(400).json({ validated: false });
  }

  const now = Date.now();
  const elapsedMs = now - session.currentHourStartMs;

  if (elapsedMs < ONE_HOUR_MS - 3000) {
    return res.status(400).json({ validated: false });
  }

  const user = users.get(session.wallet);
  user.balance += REWARD_PER_HOUR;
  session.paidHours += 1;

  session.currentHourStartMs = now;
  session.lastHeartbeatMs = now;

  res.json({
    validated: true,
    paidHours: session.paidHours,
    balance: user.balance
  });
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