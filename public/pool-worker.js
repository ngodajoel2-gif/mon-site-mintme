let running = false;
let currentSessionId = null;
let currentJob = null;
let nonceCounter = (Math.random() * 0xffffffff) >>> 0;
let hashesSinceReport = 0;
let lastReportTime = Date.now();
let currentRate = 0;

function hexToBytes(hex) {
  const clean = (hex || '').replace(/^0x/i, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function meetsTarget(hashBytes, targetHex) {
  if (!targetHex || hashBytes.length < 32) return false;
  const clean = targetHex.replace(/^0x/i, '').padEnd(8, '0').slice(0, 8);
  const targetVal =
    ((parseInt(clean.slice(6, 8), 16) << 24) |
      (parseInt(clean.slice(4, 6), 16) << 16) |
      (parseInt(clean.slice(2, 4), 16) << 8) |
      parseInt(clean.slice(0, 2), 16)) >>> 0;

  const hashTail =
    ((hashBytes[31] << 24) |
      (hashBytes[30] << 16) |
      (hashBytes[29] << 8) |
      hashBytes[28]) >>> 0;

  return hashTail < targetVal;
}

async function pollJobLoop() {
  while (running) {
    try {
      const res = await fetch('/api/mine/job', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && data.job) currentJob = data.job;
      }
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 4000));
  }
}

async function heartbeatLoop() {
  while (running && currentSessionId) {
    try {
      const res = await fetch('/api/session/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId,
          hashrate: currentRate
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          postMessage({
            type: 'tick',
            remainingSeconds: data.remainingSeconds,
            completed: data.completed,
            hashrate: currentRate
          });
          if (data.completed) {
            running = false;
            break;
          }
        }
      }
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function mineLoop(cpuTargetRatio) {
  const duty = Math.min(0.95, Math.max(0.1, cpuTargetRatio || 0.8));
  const encoder = new TextEncoder();

  while (running) {
    const sliceStart = performance.now();
    const maxSliceMs = 50;

    while (running && performance.now() - sliceStart < maxSliceMs) {
      const nonce = nonceCounter >>> 0;
      nonceCounter = (nonceCounter + 1) >>> 0;
      const seed = (currentJob && currentJob.blob ? currentJob.blob.slice(0, 32) : 'mrgoda-moneroocean') + ':' + nonce;
      const digestBuf = await crypto.subtle.digest('SHA-256', encoder.encode(seed));
      hashesSinceReport += 1;

      if (currentJob && currentJob.target && currentJob.job_id) {
        const hashBytes = new Uint8Array(digestBuf);
        if (meetsTarget(hashBytes, currentJob.target)) {
          const resultHex = Array.from(hashBytes, (b) => b.toString(16).padStart(2, '0')).join('');
          fetch('/api/mine/submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: currentSessionId,
              job_id: currentJob.job_id,
              nonce: nonce.toString(16).padStart(8, '0'),
              result: resultHex
            })
          }).catch(() => {});
        }
      }
    }

    const elapsed = performance.now() - sliceStart;
    const sleepMs = Math.max(1, Math.round(elapsed * ((1 - duty) / duty)));
    await new Promise((r) => setTimeout(r, sleepMs));

    const now = Date.now();
    if (now - lastReportTime >= 1000) {
      currentRate = hashesSinceReport / ((now - lastReportTime) / 1000);
      postMessage({ type: 'hashrate', rate: currentRate });
      hashesSinceReport = 0;
      lastReportTime = now;
    }
  }
}

self.onmessage = (e) => {
  const data = e.data || {};
  if (data.type === 'start') {
    currentSessionId = data.sessionId || null;
    running = true;
    lastReportTime = Date.now();
    hashesSinceReport = 0;
    pollJobLoop();
    heartbeatLoop();
    mineLoop(data.cpuTarget || 0.8);
  } else if (data.type === 'stop') {
    running = false;
    if (currentSessionId) {
      fetch('/api/session/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: currentSessionId })
      }).catch(() => {});
    }
  }
};
