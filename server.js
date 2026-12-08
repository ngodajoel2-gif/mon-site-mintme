import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_SECONDS = 3600;
const REWARD_USD = 0.002;

const sessions = new Map();

app.use(express.json());
app.use(express.static(__dirname));

app.post("/api/session/start", (req, res) => {
  const { sessionId } = req.body || {};
  if (!sessionId) {
    return res.status(400).json({ ok: false, error: "sessionId requis" });
  }

  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, { startedAt: Date.now(), claimed: false });
  }

  const session = sessions.get(sessionId);
  return res.json({
    ok: true,
    startedAt: session.startedAt,
    claimed: session.claimed
  });
});

async function getBtcPriceUsd() {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd");
    const j = await r.json();
    const price = Number(j?.bitcoin?.usd);
    return price > 0 ? price : 95000;
  } catch {
    return 95000;
  }
}

app.post("/api/faucetpay/claim", async (req, res) => {
  try {
    const { sessionId, address } = req.body || {};
    const apiKey = process.env.FAUCETPAY_API_KEY;

    if (!apiKey) {
      return res.status(500).json({ ok: false, error: "FAUCETPAY_API_KEY non configurée" });
    }
    if (!sessionId || !sessions.has(sessionId)) {
      return res.status(404).json({ ok: false, error: "Session introuvable" });
    }

    const session = sessions.get(sessionId);
    if (session.claimed) {
      return res.status(409).json({ ok: false, error: "Récompense déjà réclamée" });
    }
    if (!address || typeof address !== "string") {
      return res.status(400).json({ ok: false, error: "Adresse ou e-mail FaucetPay requis" });
    }

    const elapsedSeconds = Math.floor((Date.now() - session.startedAt) / 1000);
    if (elapsedSeconds < SESSION_SECONDS) {
      return res.status(400).json({
        ok: false,
        error: "Session de 60 minutes non terminée",
        remainingSeconds: SESSION_SECONDS - elapsedSeconds
      });
    }

    const btcPriceUsd = await getBtcPriceUsd();
    const satoshis = Math.max(1, Math.round((REWARD_USD / btcPriceUsd) * 1e8));

    const formBody = new URLSearchParams({
      api_key: apiKey,
      to: address.trim(),
      amount: String(satoshis),
      currency: "BTC"
    });

    const fpRes = await fetch("https://faucetpay.io/api/v1/send", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody.toString()
    });

    const fpData = await fpRes.json();
    if (Number(fpData.status) === 200) {
      session.claimed = true;
      return res.json({ ok: true, satoshis, faucetpay: fpData });
    }

    return res.status(400).json({
      ok: false,
      error: fpData.message || "Échec du paiement FaucetPay",
      faucetpay: fpData
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Serveur lancé sur http://localhost:${PORT}`);
});
