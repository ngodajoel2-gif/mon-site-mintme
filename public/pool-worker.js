let active = false;
let ws = null;
let wasmExports = null;
let currentJob = null;
let nonce = 1;
let step = 1;
let cpuTarget = 0.8;

async function loadMintMeWasm() {
  if (wasmExports) return wasmExports;
  try {
    const res = await fetch('./mintme.wasm');
    if (!res.ok) return null;
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasmExports = instance.exports || null;
    return wasmExports;
  } catch (e) {
    return null;
  }
}

function connectPool(poolWsUrl, poolWallet, workerId) {
  if (!poolWsUrl) return;
  try {
    ws = new WebSocket(poolWsUrl);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'login',
        wallet: poolWallet || '',
        worker: workerId,
        shareSplit: 1.0
      }));
    };
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg && msg.type === 'job') {
          currentJob = msg.job;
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

async function computeLoop(poolWallet, workerId) {
  const exports = await loadMintMeWasm();
  const workWindowMs = Math.max(8, Math.round(40 * cpuTarget));
  const restWindowMs = Math.max(2, Math.round(40 * (1 - cpuTarget)));

  while (active) {
    const sliceStart = performance.now();

    while (active && (performance.now() - sliceStart) < workWindowMs) {
      nonce += step;
      let hashHex = '';

      if (exports && typeof exports.hash_block === 'function') {
        try {
          const val = exports.hash_block(nonce);
          hashHex = Number(val).toString(16);
        } catch (e) {
          hashHex = '';
        }
      }

      if (hashHex && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'submit',
          wallet: poolWallet || '',
          worker: workerId,
          jobId: currentJob ? currentJob[0] : '',
          nonce: nonce.toString(16),
          result: hashHex
        }));
      }
    }

    await new Promise((r) => setTimeout(r, restWindowMs));
  }
}

self.onmessage = (event) => {
  const payload = event.data || {};
  if (payload.type === 'start') {
    if (active) return;
    active = true;
    nonce = (Number(payload.threadIndex) || 0) + 1;
    step = Math.max(1, Number(payload.totalThreads) || 1);
    cpuTarget = Math.min(0.95, Math.max(0.1, Number(payload.cpuTarget) || 0.8));

    connectPool(payload.poolWsUrl, payload.poolWallet, payload.workerId);
    computeLoop(payload.poolWallet || '', payload.workerId || 'mrgoda-pool');
  } else if (payload.type === 'stop') {
    active = false;
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
  }
};
