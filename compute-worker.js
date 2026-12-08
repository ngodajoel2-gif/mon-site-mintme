let active = false;
let counter = 0;

self.onmessage = async (event) => {
  if (event.data?.type === "start") {
    active = true;
    while (active) {
      counter += 1;
      const msg = new TextEncoder().encode(`mrgoda-session-${counter}-${performance.now()}`);
      await crypto.subtle.digest("SHA-256", msg);
      if (counter % 25 === 0) {
        self.postMessage({ type: "progress", hashes: counter });
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } else if (event.data?.type === "stop") {
    active = false;
  }
};
