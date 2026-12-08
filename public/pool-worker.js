let active = false;
let ws = null;
let nonce = 0;

function connectPool(poolWsUrl, poolWallet, workerId) {
  if (!poolWsUrl) return;
  try {
    ws = new WebSocket(poolWsUrl);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'login',
        wallet: poolWallet || '',
        worker: workerId
      }));
    };
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg && msg.type === 'job') {
          self.postMessage({ type: 'job', job: msg });
        }
      } catch (e) {}
    };
    ws.onclose = () => {
      if (active) {
        setTimeout(() => connectPool(poolWsUrl, poolWallet, workerId), 3000);
      }
    };
  } catch (e) {}
}

async function runWorkLoop(seed) {
  while (active) {
    nonce += 1;
    const data = new TextEncoder().encode(`${seed}:${nonce}:${performance.now()}`);
    const digestBuf = await crypto.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(digestBuf);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }

    if (ws && ws.readyState === WebSocket.OPEN && (hex.startsWith('000') || nonce % 100 === 0)) {
      ws.send(JSON.stringify({
        type: 'submit',
        nonce,
        hash: hex
      }));
    }

    if (nonce % 25 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

self.onmessage = (event) => {
  const payload = event.data || {};
  if (payload.type === 'start') {
    if (active) return;
    active = true;
    connectPool(payload.poolWsUrl, payload.poolWallet, payload.workerId);
    runWorkLoop(payload.seed || payload.workerId || 'mrgoda');
  } else if (payload.type === 'stop') {
    active = false;
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
  }
};
