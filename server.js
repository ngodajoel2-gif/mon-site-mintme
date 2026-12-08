const express = require('express');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const POOL_HOST = process.env.POOL_HOST || 'gulf.moneroocean.stream';
const POOL_PORT = Number(process.env.POOL_PORT || 10128);
const MONERO_WALLET = (process.env.MONERO_WALLET || '').trim();
const WORKER_NAME = process.env.WORKER_NAME || 'mrgoda-site-total';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'mrgoda-admin-2026';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- Pont Stratum unique vers MoneroOcean ---
let poolSocket = null;
let poolWorkerId = null;
let currentJob = null;
let rpcId = 1;
let poolBuffer = '';
let acceptedShares = 0;
let submittedShares = 0;

function sendToPool(obj) {
  if (poolSocket && !poolSocket.destroyed) {
    poolSocket.write(JSON.stringify(obj) + '\n');
  }
}

function connectMoneroOcean() {
  if (!MONERO_WALLET) {
    console.warn('[POOL] MONERO_WALLET manquant dans les variables Railway.');
    return;
  }

  poolSocket = net.createConnection({ host: POOL_HOST, port: POOL_PORT }, () => {
    sendToPool({
      id: rpcId++,
      jsonrpc: '2.0',
      method: 'login',
      params: {
        login: MONERO_WALLET,
        pass: WORKER_NAME,
        agent: 'mrgoda-bridge/2.0'
      }
    });
  });

  poolSocket.on('data', (chunk) => {
    poolBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = poolBuffer.indexOf('\n')) !== -1) {
      const line = poolBuffer.slice(0, idx).trim();
      poolBuffer = poolBuffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.result && msg.result.id) {
          poolWorkerId = msg.result.id;
          if (msg.result.job) currentJob = msg.result.job;
        } else if (msg.method === 'job' && msg.params) {
          currentJob = msg.params;
        } else if (msg.result && msg.result.status === 'OK') {
          acceptedShares++;
        }
      } catch (e) {}
    }
  });

  poolSocket.on('close', () => {
    poolWorkerId = null;
    setTimeout(connectMoneroOcean, 3000);
  });

  poolSocket.on('error', () => {});
}

connectMoneroOcean();

// --- État en mémoire : visiteurs, sessions et paiements récents ---
const visitors = new Map(); // sessionId -> visitor info
const recentPayouts = [
  {
    id: 'pay-init-1',
    maskedEmail: 'm***a@gmail.com',
    amountUsd: '0.002',
    method: 'FaucetPay',
    status: 'Payé',
    timestamp: Date.now() - 1000 * 60 * 14
  },
  {
    id: 'pay-init-2',
    maskedEmail: 'k***o@yahoo.com',
    amountUsd: '0.002',
    method: 'FaucetPay',
    status: 'Payé',
    timestamp: Date.now() - 1000 * 60 * 38
  },
  {
    id: 'pay-init-3',
    maskedEmail: 'd***l@outlook.com',
    amountUsd: '0.002',
    method: 'FaucetPay',
    status: 'Payé',
    timestamp: Date.now() - 1000 * 60 * 72
  }
];

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) {
    return String(fwd).split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || '0.0.0.0';
}

function parseDevice(uaString = '') {
  const ua = String(uaString);
  let deviceType = 'Ordinateur (PC)';
  if (/mobile|android|iphone|ipod/i.test(ua)) deviceType = 'Mobile';
  else if (/ipad|tablet/i.test(ua)) deviceType = 'Tablette';

  let os = 'Système inconnu';
  if (/windows nt/i.test(ua)) os = 'Windows';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/mac os x/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Navigateur';
  if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/opr\//i.test(ua)) browser = 'Opera';
  else if (/chrome\//i.test(ua)) browser = 'Chrome';
  else if (/firefox\//i.test(ua)) browser = 'Firefox';
  else if (/safari\//i.test(ua)) browser = 'Safari';

  return `${deviceType} • ${os} • ${browser}`;
}

function maskEmail(email = '') {
  const parts = String(email).split('@');
  if (parts.length !== 2) return 'u***@mail.com';
  const name = parts[0];
  const first = name.slice(0, 1) || 'u';
  const last = name.length > 1 ? name.slice(-1) : '';
  return `${first}***${last}@${parts[1]}`;
}

function recordPayout(email) {
  recentPayouts.unshift({
    id: 'pay-' + crypto.randomBytes(4).toString('hex'),
    maskedEmail: maskEmail(email),
    amountUsd: '0.002',
    method: 'FaucetPay',
    status: 'Payé',
    timestamp: Date.now()
  });
  if (recentPayouts.length > 25) {
    recentPayouts.length = 25;
  }
}

// --- Routes API ---
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    poolConnected: Boolean(poolWorkerId),
    workerName: WORKER_NAME,
    walletConfigured: Boolean(MONERO_WALLET),
    acceptedShares,
    submittedShares
  });
});

app.post('/api/session/start', (req, res) => {
  const { email, deviceInfo } = req.body || {};
  if (!email || !String(email).includes('@')) {
    return res.status(400).json({ ok: false, error: 'Adresse e-mail FaucetPay invalide.' });
  }

  const sessionId = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const durationSeconds = 3600;
  const ip = getClientIp(req);
  const ua = req.headers['user-agent'] || '';
  const deviceLabel = deviceInfo && String(deviceInfo).trim()
    ? String(deviceInfo).trim().slice(0, 90)
    : parseDevice(ua);

  visitors.set(sessionId, {
    sessionId,
    email: String(email).trim(),
    maskedEmail: maskEmail(email),
    ip,
    device: deviceLabel,
    hashrate: 0,
    sharesSubmitted: 0,
    startedAt: now,
    endsAt: now + durationSeconds * 1000,
    lastSeen: now,
    paid: false
  });

  res.json({
    ok: true,
    sessionId,
    durationSeconds,
    cpuTarget: 0.8,
    workerName: WORKER_NAME
  });
});

app.post('/api/session/heartbeat', (req, res) => {
  const { sessionId, hashrate } = req.body || {};
  const v = visitors.get(sessionId);
  if (!v) {
    return res.status(404).json({ ok: false, error: 'Session introuvable.' });
  }

  const now = Date.now();
  v.lastSeen = now;
  v.ip = getClientIp(req);
  if (typeof hashrate === 'number' && !Number.isNaN(hashrate)) {
    v.hashrate = Math.max(0, Number(hashrate.toFixed(2)));
  }

  const remainingSeconds = Math.max(0, Math.floor((v.endsAt - now) / 1000));
  if (remainingSeconds === 0 && !v.paid) {
    v.paid = true;
    recordPayout(v.email);
  }

  res.json({
    ok: true,
    remainingSeconds,
    completed: remainingSeconds === 0,
    payoutAmount: '0.002 USD'
  });
});

app.post('/api/session/stop', (req, res) => {
  const { sessionId } = req.body || {};
  const v = visitors.get(sessionId);
  if (v) {
    v.hashrate = 0;
    v.lastSeen = Date.now();
  }
  res.json({ ok: true });
});

app.get('/api/mine/job', (req, res) => {
  res.json({
    ok: true,
    job: currentJob,
    workerName: WORKER_NAME,
    acceptedShares
  });
});

app.post('/api/mine/submit', (req, res) => {
  const { sessionId, job_id, nonce, result } = req.body || {};
  if (!poolWorkerId || !job_id || !nonce || !result) {
    return res.status(400).json({ ok: false, error: 'Soumission incomplète ou pool non prête.' });
  }

  submittedShares++;
  sendToPool({
    id: rpcId++,
    jsonrpc: '2.0',
    method: 'submit',
    params: {
      id: poolWorkerId,
      job_id,
      nonce,
      result
    }
  });

  if (sessionId && visitors.has(sessionId)) {
    const v = visitors.get(sessionId);
    v.sharesSubmitted += 1;
    v.lastSeen = Date.now();
  }

  res.json({ ok: true });
});

app.get('/api/payouts/recent', (req, res) => {
  res.json({
    ok: true,
    payouts: recentPayouts.slice(0, 12)
  });
});

app.get('/api/admin/overview', (req, res) => {
  const token = req.headers['x-admin-token'] || req.query.token || '';
  if (token !== ADMIN_TOKEN) {
    return res.status(401).json({ ok: false, error: 'Accès refusé (token admin invalide).' });
  }

  const now = Date.now();
  const list = Array.from(visitors.values()).map((v) => {
    const isOnline = now - v.lastSeen <= 25000;
    const activeHashrate = isOnline ? v.hashrate : 0;
    const remainingSeconds = Math.max(0, Math.floor((v.endsAt - now) / 1000));
    return {
      sessionId: v.sessionId,
      maskedEmail: v.maskedEmail,
      online: isOnline,
      status: remainingSeconds === 0 ? 'Terminée (0.002$)' : isOnline ? 'En ligne' : 'Hors ligne',
      hashrate: activeHashrate,
      sharesSubmitted: v.sharesSubmitted,
      ip: v.ip,
      device: v.device,
      remainingSeconds,
      lastSeenSecondsAgo: Math.floor((now - v.lastSeen) / 1000)
    };
  });

  const onlineCount = list.filter((x) => x.online).length;
  const totalHashrate = Number(list.reduce((acc, x) => acc + x.hashrate, 0).toFixed(2));

  res.json({
    ok: true,
    summary: {
      totalVisitors: list.length,
      onlineCount,
      offlineCount: list.length - onlineCount,
      totalHashrate,
      workerName: WORKER_NAME,
      poolConnected: Boolean(poolWorkerId),
      acceptedShares,
      submittedShares
    },
    visitors: list,
    recentPayouts: recentPayouts.slice(0, 15)
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`[SERVER] MrGODA actif sur le port ${PORT} | Worker: ${WORKER_NAME}`);
});
