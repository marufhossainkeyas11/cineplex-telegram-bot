import express from "express";
import { webhookCallback } from "grammy";
import { createBot, resumeBroadcastJobs } from "./bot.js";
import { config } from "./config.js";
import { notifyFromWorker, runCatalogCheck } from "./monitor.js";
import { attachKvSync, scheduleKvSync, startKvResync } from "./kvSync.js";
import { createStorage } from "./storage.js";

async function main() {
  const storage = attachKvSync(await createStorage());
  const bot = createBot(storage);
  scheduleKvSync(storage);
  startKvResync(storage);
  resumeBroadcastJobs(bot, storage).catch((err) =>
    console.error("[broadcast] resume on boot failed:", err?.message || err)
  );

  // Set Telegram command menu
  await bot.api
    .setMyCommands([
      { command: "start", description: "বট শুরু করুন / Start" },
      { command: "nowshowing", description: "এখন চলছে / Now Showing" },
      { command: "upcoming", description: "আসছে শীঘ্রই / Upcoming" },
      { command: "branches", description: "ব্রাঞ্চ ও শোটাইম / Branches" },
      { command: "genres", description: "জনরা অনুযায়ী / Genres" },
      { command: "languages", description: "ভাষা অনুযায়ী / Languages" },
      { command: "search", description: "মুভি খুঁজুন / Search" },
      { command: "myalerts", description: "আমার অ্যালার্ট / My Alerts" },
      { command: "lang", description: "বাংলা / English" },
      { command: "help", description: "সাহায্য / Help" },
    ])
    .catch((err) => console.warn("[boot] Could not set commands:", err.message));

  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/", (_req, res) => {
    res.json({
      service: `${config.publicBrandName} Telegram Bot`,
      website: config.publicSiteUrl,
      status: "ok",
    });
  });

  // Worker → Render: a ticket matched for one alert. Only the Cloudflare secret is accepted.
  app.post("/internal/notify", async (req, res) => {
    const secret = process.env.INTERNAL_SECRET || "";
    if (!secret || req.headers["x-internal-secret"] !== secret) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    try {
      const result = await notifyFromWorker(bot, storage, req.body || {});
      return res.json(result);
    } catch (err) {
      console.error("[notify] failed:", err?.message || err);
      return res.status(500).json({ ok: false });
    }
  });

  // Keep-alive target. Must NOT touch the database: pinging Neon here would keep it awake.
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptime: Math.round(process.uptime()) });
  });

  // Protected cron endpoint: ping every 5-10 min from cron-job.org
  const handleCronCheck = async (req, res) => {
    const provided = req.query.secret || req.headers["x-cron-secret"] || "";
    if (!config.cronSecret || provided !== config.cronSecret) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const result = await runCatalogCheck(bot, storage);
      return res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[cron] Catalog check failed:", err?.message || err);
      return res.status(500).json({ ok: false, error: "Catalog check failed" });
    }
  };



app.get("/debug/test-upstream", async (_req, res) => {
  const results = {};
  try {
    const r1 = await fetch(
      "https://cineplex-proxy.keyas-ntsc.workers.dev/?url=" +
        encodeURIComponent("https://starcineplex.com/branches/bashundhara-city"),
      {
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
      }
    );
    results.branchProxy = { status: r1.status, ok: r1.ok, len: (await r1.text()).length };
  } catch (err) {
    results.branchProxy = { error: err.message };
  }

  try {
    const r2 = await fetch(
      "https://api.kichole.com/catalog/api/venues?orgId=0ab00001-0000-0000-0000-000000000001",
      { headers: { Accept: "application/json" } }
    );
    results.venuesApi = { status: r2.status, ok: r2.ok };
  } catch (err) {
    results.venuesApi = { error: err.message };
  }

  res.json(results);
});




  app.get("/cron/check", handleCronCheck);
  app.post("/cron/check", handleCronCheck);

  if (config.publicWebhookUrl) {
    const webhookPath = `/webhook/${config.webhookSecret}`;
    app.use(webhookPath, webhookCallback(bot, "express"));

    app.listen(config.port, async () => {
      console.log(`[server] Listening on port ${config.port} (Webhook mode)`);
      const fullWebhookUrl = `${config.publicWebhookUrl}${webhookPath}`;
      try {
        await bot.api.setWebhook(fullWebhookUrl, {
          drop_pending_updates: false,
        });
        console.log("[bot] Webhook registered successfully.");
      } catch (err) {
        console.error("[bot] Failed to register webhook:", err.message);
      }

      runCatalogCheck(bot, storage)
        .then((r) => console.log("[boot] Initial sync:", r))
        .catch((err) => console.warn("[boot] Initial sync failed:", err.message));
    });
  } else {
    app.listen(config.port, () => {
      console.log(`[server] Health/cron server on port ${config.port} (Polling mode)`);
    });

    await bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
    bot.start({
      onStart: () => console.log("[bot] Running in Long Polling mode."),
    });

    runCatalogCheck(bot, storage)
      .then((r) => console.log("[boot] Initial sync:", r))
      .catch((err) => console.warn("[boot] Initial sync failed:", err.message));
  }

  if (config.autoCheckIntervalMinutes > 0) {
    const ms = config.autoCheckIntervalMinutes * 60 * 1000;
    setInterval(() => {
      runCatalogCheck(bot, storage).catch((err) =>
        console.error("[interval] Check failed:", err.message)
      );
    }, ms);
  }
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});
