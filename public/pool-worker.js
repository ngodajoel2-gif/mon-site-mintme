let running = false;
let hashesCount = 0;
let sharesCount = 0;
let sessionSeed = '';

async function sha256Hex(inputStr) {
  const buf = new TextEncoder().encode(inputStr);
  const hashBuffer = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function mineLoop() {
  while (running) {
    hashesCount += 1;
    const candidate = `${sessionSeed}:${hashesCount}:${performance.now()}`;
    const digest = await sha256Hex(candidate);

    // Share / preuve de travail légère toutes les 50 itérations ou si le hash commence par '00'
    if (digest.startsWith('00') || hashesCount % 50 === 0) {
      sharesCount += 1;
      self.postMessage({
        type: 'share',
        hashes: hashesCount,
        shares: sharesCount,
        lastHash: digest.slice(0, 16)
      });
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

self.onmessage = (event) => {
  const data = event.data || {};
  if (data.type === 'start') {
    if (running) return;
    running = true;
    sessionSeed = String(data.seed || crypto.randomUUID());
    mineLoop();
  } else if (data.type === 'stop') {
    running = false;
  }
};
