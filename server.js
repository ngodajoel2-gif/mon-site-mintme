const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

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
const DATABASE_URL = process.env.DATABASE_URL || '';

if (!DATABASE_URL) {
  console.error('ERREUR : la variable DATABASE_URL est manquante. Ajoutez PostgreSQL sur Railway.');
  process.exit(1);
}

const useSsl =
  process.env.PGSSLMODE === 'require' ||
  !/railway\.internal|localhost|127\.0\.0\.1/i.test(DATABASE_URL);

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false
});

const sessions = new Map(); // sessionId -> { address, deviceId, currentHourStartMs, lastHeartbeatMs, shares, active }

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_stats (
      address TEXT PRIMARY KEY,
      completed_hours INTEGER NOT NULL DEFAULT 0,
      total_paid_usd NUMERIC(12, 4) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS invalid_addresses (
      address TEXT PRIMARY KEY,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payout_history (
      id SERIAL PRIMARY KEY,
      address TEXT NOT NULL,
      amount_usd NUMERIC(12, 4) NOT NULL,
      satoshis BIGINT NOT NULL,
      currency TEXT NOT NULL,
      payout_id TEXT,
      simulated BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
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

async function isAddressInvalid(address) {
  const res = await pool.query('SELECT 1 FROM invalid_addresses WHERE address = $1', [address]);
  return res.rowCount > 0;
}

async function markAddressInvalid(address, reason) {
  await pool.query(
    `INSERT INTO invalid_addresses (address, reason)
     VALUES ($1, $2)
     ON CONFLICT (address) DO UPDATE SET reason = EXCLUDED.reason`,
    [address, reason]
  );
}

async function checkFaucetPayAddress(address) {
  if (!FAUCETPAY_API_KEY) {
    return { valid: true, simulated: true };
  }

  const params = new URLSearchParams();
  params.append('api_key', FAUCETPAY_API_KEY);
  params.append('address', address);
  params.append('currency', FAUCETPAY_CURRENCY);

  const response = await fetch('https://faucetpay.io/api/v1/checkaddress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });

  const data = await response.json();
  if (data.status === 200) {
    return { valid: true };
  }

  const msg = String(data.message || 'Adresse ou e-mail introuvable sur FaucetPay');
  console.warn(`[FAUCETPAY CHECKADDRESS REFUS] address=${address} status=${data.status} message=${msg}`);

  if (/not found|invalid|does not exist|user|address/i.test(msg)) {
    await markAddressInvalid(address, msg);
  }

  return { valid: false, message: msg };
}

async function getUserStats(address) {
  await pool.query(
    `INSERT INTO user_stats (address, completed_hours, total_paid_usd)
     VALUES ($1, 0, 0)
     ON CONFLICT (address) DO NOTHING`,
    [address]
  );
  const res = await pool.query(
    'SELECT completed_hours, total_paid_usd FROM user_stats WHERE address = $1',
    [address]
  );
  const row = res.rows[0] || { completed_hours: 0, total_paid_usd: 0 };
  return {
    completedHours: Number(row.completed_hours || 0),
    totalPaidUsd: Number(Number(row.total_paid_usd || 0).toFixed(4))
  };
}

async function sendFaucetPayReward(address, amountUsd) {
  const coinAmount = amountUsd / CURRENCY_PRICE_USD;
  const satoshis = Math.max(1, Math.round(coinAmount * 1e8));

  if (!FAUCETPAY_API_KEY) {
    console.warn(`[SIMULATION] ${amountUsd.toFixed(4)} USD (${satoshis} satoshis ${FAUCETPAY_CURRENCY}) -> ${address}`);
    return { ok: true, satoshis, payoutId: null, simulated: true };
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
    console.error(`[FAUCETPAY SEND ERREUR] address=${address} satoshis=${satoshis} currency=${FAUCETPAY_CURRENCY} status=${data.status} message=${msg}`);
    if (/not found|invalid|does not exist|user/i.test(msg)) {
      await markAddressInvalid(address, msg);
    }
    throw new Error(msg);
  }

  console.log(`[FAUCETPAY SEND OK] address=${address} satoshis=${satoshis} currency=${FAUCETPAY_CURRENCY} payout_id=${data.payout_id || 'n/a'}`);
  return { ok: true, satoshis, payoutId: data.payout_id || null, simulated: false };
}

app.post('/api/session/start', async (req, res) => {
  try {
    cleanupExpiredSessions();

    const address = normalizeRecipient(req.body.address);
    const deviceId = cleanDeviceId(req.body.deviceId);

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

    if (await isAddressInvalid(address)) {
      return res.status(400).json({
        ok: false,
        error: 'Cet e-mail ou cette adresse a déjà été refusé par FaucetPay.'
      });
    }

    for (const s of sessions.values()) {
      if (s.active && s.deviceId === deviceId) {
        return res.status(429).json({
          ok: false,
          noResources: true,
          error: 'Plus de ressources disponibles pour miner : une session est déjà active.'
        });
      }
    }

    for (const s of sessions.values()) {
      if (s.active && s.address === address) {
        return res.status(409).json({
          ok: false,
          noResources: true,
          error: 'Plus de ressources disponibles pour miner : cette adresse a déjà une session active.'
        });
      }
    }

    const check = await checkFaucetPayAddress(address);
    if (!check.valid) {
      return res.status(400).json({
        ok: false,
        error: `FaucetPay : ${check.message}`
      });
    }

    const stats = await getUserStats(address);
    const sessionId = crypto.randomUUID();
    const now = Date.now();

    sessions.set(sessionId, {
      address,
      deviceId,
      currentHourStartMs: now,
      lastHeartbeatMs: now,
      shares: 0,
      active: true
    });

    res.json({
      ok: true,
      sessionId,
      completedHours: stats.completedHours,
      totalPaidUsd: stats.totalPaidUsd
    });
  } catch (err) {
    console.error('Erreur /api/session/start :', err);
    res.status(500).json({
      ok: false,
      error: 'Erreur base de données ou serveur.'
    });
  }
});

app.post('/api/session/heartbeat', (req, res) => {
  const { sessionId, shares } = req.body || {};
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
  if (typeof shares === 'number' && Number.isFinite(shares) && shares >= session.shares) {
    session.shares = shares;
  }
  res.json({ ok: true });
});

app.post('/api/session/claim-hour', async (req, res) => {
  const { sessionId, shares } = req.body || {};
  const session = sessions.get(sessionId);

  if (!session || !session.active) {
    return res.status(400).json({ validated: false, error: 'Session inactive' });
  }

  const now = Date.now();
  const elapsedMs = now - session.currentHourStartMs;

  if (elapsedMs < ONE_HOUR_MS - 3000) {
    return res.status(400).json({ validated: false, error: 'Heure non terminée' });
  }

  const reportedShares = typeof shares === 'number' && Number.isFinite(shares) ? shares : session.shares;
  if (reportedShares < 1) {
    return res.status(400).json({ validated: false, error: 'Aucune preuve de calcul détectée.' });
  }

  try {
    const payout = await sendFaucetPayReward(session.address, REWARD_USD_PER_HOUR);

    const client = await pool.connect();
    let updatedRow;
    try {
      await client.query('BEGIN');

      const statsRes = await client.query(
        `INSERT INTO user_stats (address, completed_hours, total_paid_usd, updated_at)
         VALUES ($1, 1, $2, NOW())
         ON CONFLICT (address) DO UPDATE
         SET completed_hours = user_stats.completed_hours + 1,
             total_paid_usd = ROUND((user_stats.total_paid_usd + $2)::numeric, 4),
             updated_at = NOW()
         RETURNING completed_hours, total_paid_usd`,
        [session.address, REWARD_USD_PER_HOUR]
      );

      await client.query(
        `INSERT INTO payout_history (address, amount_usd, satoshis, currency, payout_id, simulated)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          session.address,
          REWARD_USD_PER_HOUR,
          payout.satoshis,
          FAUCETPAY_CURRENCY,
          payout.payoutId,
          payout.simulated
        ]
      );

      await client.query('COMMIT');
      updatedRow = statsRes.rows[0];
    } catch (dbErr) {
      await client.query('ROLLBACK');
      throw dbErr;
    } finally {
      client.release();
    }

    session.currentHourStartMs = now;
    session.lastHeartbeatMs = now;
    session.shares = 0;

    res.json({
      validated: true,
      completedHours: Number(updatedRow.completed_hours),
      totalPaidUsd: Number(Number(updatedRow.total_paid_usd).toFixed(4))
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

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Serveur démarré sur le port ${PORT} avec PostgreSQL`);
    });
  })
  .catch((err) => {
    console.error('Échec initialisation PostgreSQL :', err);
    process.exit(1);
  });
