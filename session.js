const SESSION_SECONDS = 3600; // 60 minutes
const sessionId = localStorage.getItem("mintme_session_id") || crypto.randomUUID();
localStorage.setItem("mintme_session_id", sessionId);

const worker = new Worker("./compute-worker.js", { type: "module" });
worker.postMessage({ type: "start" });

const startRes = await fetch("/api/session/start", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ sessionId })
});
const { startedAt } = await startRes.json();

const timer = setInterval(async () => {
  const elapsed = Math.floor((Date.now() - startedAt) / 1000);
  const remaining = Math.max(0, SESSION_SECONDS - elapsed);

  const timerEl = document.getElementById("session-timer");
  if (timerEl) {
    const mins = Math.floor(remaining / 60);
    const secs = remaining % 60;
    timerEl.textContent = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  if (remaining <= 0) {
    clearInterval(timer);
    worker.postMessage({ type: "stop" });
    worker.terminate();

    const address = document.getElementById("faucetpay-address")?.value?.trim();
    const statusEl = document.getElementById("claim-status");

    const claimRes = await fetch("/api/faucetpay/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, address })
    });
    const result = await claimRes.json();
    if (statusEl) {
      statusEl.textContent = result.ok
        ? `Paiement envoyé (${result.satoshis} satoshis).`
        : `Erreur : ${result.error || "Paiement refusé"}`;
    }
  }
}, 1000);
