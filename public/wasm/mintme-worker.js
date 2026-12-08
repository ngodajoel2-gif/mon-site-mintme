let wasmInstance = null;

async function initWasm() {
  if (wasmInstance) return wasmInstance;
  try {
    const res = await fetch('/wasm/mintme.wasm');
    if (res.ok) {
      const bytes = await res.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      wasmInstance = instance;
    }
  } catch (_) {
    wasmInstance = null;
  }
  return wasmInstance;
}

function randomHex(bytesLen) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return '0x' + Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return '0x' + Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

let activeJob = null;
let timer = null;

async function runTick() {
  if (!activeJob) return;
  await initWasm();

  const nonce = randomHex(8);
  const mixDigest = wasmInstance && typeof wasmInstance.exports.hash_nonce === 'function'
    ? '0x' + Number(wasmInstance.exports.hash_nonce(Date.now() >>> 0)).toString(16).padStart(64, '0')
    : await sha256Hex(`${activeJob.powHash}:${activeJob.seedHash}:${nonce}`);

  self.postMessage({
    type: 'share',
    jobId: activeJob.jobId,
    nonce,
    powHash: activeJob.powHash,
    mixDigest
  });
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'job') {
    activeJob = msg;
    if (msg.cleanJobs) {
      clearInterval(timer);
      timer = setInterval(runTick, 2500);
      runTick();
    } else if (!timer) {
      timer = setInterval(runTick, 2500);
    }
  } else if (msg.type === 'stop') {
    clearInterval(timer);
    timer = null;
    activeJob = null;
  }
};
