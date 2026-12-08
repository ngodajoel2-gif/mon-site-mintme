importScripts('./mintme.js');

let ws = null;
let running = false;
let currentJob = null;
let nonceCounter = (Math.random() * 0xffffffff) >>> 0;
let hashesSinceReport = 0;
let lastReportTime = Date.now();

let wasmMod = null;
let lyraCtx = 0;
let inPtr = 0;
let outPtr = 0;

function hexToBytes(hex) {
  const clean = (hex || '').replace(/^0x/i, '').padEnd(160, '0').slice(0, 160);
  const out = new Uint8Array(80);
  for (let i = 0; i < 80; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function meetsTarget(hashBytes, targetHex) {
  if (!targetHex) return false;
  const cleanTarget = targetHex.replace(/^0x/i, '').padStart(16, '0').slice(-16);
  const targetVal = BigInt('0x' + cleanTarget);
  const tailBytes = hashBytes.slice(-8);
  const tailHex = Array.from(tailBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return BigInt('0x' + tailHex) <= targetVal;
}

async function initWasm() {
  if (wasmMod) return;
  wasmMod = await createMintMeModule();
  lyraCtx = wasmMod._LYRA2_create();
  inPtr = wasmMod._malloc(80);
  outPtr = wasmMod._malloc(32);
}

function connectPool(wsUrl, wallet, workerName) {
  if (ws) {
    try { ws.close(); } catch (e) {}
  }
  ws = new WebSocket(wsUrl);
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'login', wallet, worker: workerName }));
  };
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'job' && msg.job) {
        currentJob = msg.job;
      }
    } catch (e) {}
  };
  ws.onclose = () => {
    if (running) {
      setTimeout(() => connectPool(wsUrl, wallet, workerName), 2000);
    }
  };
}

async function mineLoop(cpuTargetRatio) {
  await initWasm();
  const duty = Math.min(0.95, Math.max(0.1, cpuTargetRatio || 0.8));

  while (running) {
    const sliceStart = performance.now();
    const maxSliceMs = 40;

    while (running && performance.now() - sliceStart < maxSliceMs) {
      if (currentJob) {
        const headerHex = typeof currentJob === 'string'
          ? currentJob
          : (currentJob.headerHash || currentJob.blob || (Array.isArray(currentJob) ? currentJob[0] : ''));
        const targetHex = typeof currentJob === 'object' && currentJob !== null
          ? (currentJob.target || (Array.isArray(currentJob) ? currentJob[2] : ''))
          : '';
        const jobId = typeof currentJob === 'object' && currentJob !== null
          ? (currentJob.jobId || currentJob.id || (Array.isArray(currentJob) ? currentJob[0] : ''))
          : '';

        const inputBytes = hexToBytes(headerHex);
        const nonce = nonceCounter >>> 0;
        nonceCounter = (nonceCounter + 1) >>> 0;

        inputBytes[76] = nonce & 0xff;
        inputBytes[77] = (nonce >>> 8) & 0xff;
        inputBytes[78] = (nonce >>> 16) & 0xff;
        inputBytes[79] = (nonce >>> 24) & 0xff;

        wasmMod.HEAPU8.set(inputBytes, inPtr);
        wasmMod._LYRA2(lyraCtx, outPtr, 32, inPtr, 80, 4);
        const hashBytes = wasmMod.HEAPU8.slice(outPtr, outPtr + 32);

        hashesSinceReport += 1;
        if (meetsTarget(hashBytes, targetHex) && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'submit',
            jobId,
            nonce: nonce.toString(16).padStart(8, '0'),
            result: bytesToHex(hashBytes)
          }));
        }
      }
    }

    const elapsed = performance.now() - sliceStart;
    const sleepMs = Math.max(1, Math.round(elapsed * ((1 - duty) / duty)));
    await new Promise((r) => setTimeout(r, sleepMs));

    const now = Date.now();
    if (now - lastReportTime >= 1500) {
      const rate = hashesSinceReport / ((now - lastReportTime) / 1000);
      postMessage({ type: 'hashrate', rate });
      hashesSinceReport = 0;
      lastReportTime = now;
    }
  }
}

self.onmessage = (e) => {
  const data = e.data || {};
  if (data.type === 'start') {
    running = true;
    connectPool(data.wsUrl, data.wallet, data.workerName);
    mineLoop(data.cpuTarget || 0.8);
  } else if (data.type === 'stop') {
    running = false;
    if (ws) {
      try { ws.close(); } catch (err) {}
      ws = null;
    }
  }
};
