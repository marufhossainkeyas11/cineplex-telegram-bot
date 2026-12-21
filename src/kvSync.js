// Mirrors the active alert list into Cloudflare KV so the Worker can match without waking Neon.
// Neon stays the source of truth. KV is refreshed on every alert change (debounced),
// and fully rebuilt on boot and every 6 hours.

const KEY = "alerts";
const RESYNC_MS = 6 * 60 * 60 * 1000;
const DEBOUNCE_MS = 3000;

let timer = null;

function kvConfigured() {
  return Boolean(process.env.CF_ACCOUNT_ID && process.env.CF_KV_NAMESPACE_ID && process.env.CF_API_TOKEN);
}

export async function syncAlertsToKv(storage) {
  if (!kvConfigured()) return { skipped: true };
  const alerts = (await storage.getAllAlerts()).map((a) => ({
    id: a.id,
    chatId: a.chatId,
    slug: a.slug,
    movieId: a.movieId,
    movieTitle: a.movieTitle,
    targetDate: a.targetDate || null,
    targetVenueId: a.targetVenueId || null,
    targetVenueName: a.targetVenueName || "",
    alertMode: a.alertMode,
    notifiedShowIds: a.notifiedShowIds || [],
    lang: a.lang || "bn",
  }));
  const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/storage/kv/namespaces/${process.env.CF_KV_NAMESPACE_ID}/values/${KEY}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${process.env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(alerts),
  });
  if (!res.ok) throw new Error(`KV sync failed: HTTP ${res.status}`);
  return { synced: alerts.length };
}

// Debounced: many quick alert edits produce one KV write (free plan: 1,000 writes/day).
export function scheduleKvSync(storage) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    syncAlertsToKv(storage).catch((err) => console.error("[kv] sync failed:", err?.message || err));
  }, DEBOUNCE_MS);
}

// Wraps the storage methods that change the alert list, so every change schedules a sync.
export function attachKvSync(store) {
  for (const name of ["upsertAlert", "removeAlert", "removeAlertById", "removeAllForUser"]) {
    const original = store[name].bind(store);
    store[name] = async (...args) => {
      const result = await original(...args);
      scheduleKvSync(store);
      return result;
    };
  }
  return store;
}

export function startKvResync(storage) {
  setInterval(() => {
    syncAlertsToKv(storage).catch((err) => console.error("[kv] resync failed:", err?.message || err));
  }, RESYNC_MS).unref?.();
}
