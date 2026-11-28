
# STAR Cineplex Telegram Bot

Render Free Web Service-এ হোস্টযোগ্য টেলিগ্রাম বট। ব্যাকএন্ড API গোপন রেখে ইউজারদের শুধু **STAR Cineplex (`https://cineplexbd.com`)** দেখায়।

## ফিচার

- **Now Showing & Upcoming** — পোস্টার, ফরম্যাট (2D/3D/IMAX), রানটাইম, সার্টিফিকেট, রিলিজ কাউন্টডাউন, pagination
- **লাইভ শোটাইম** — সব ৯টি ব্রাঞ্চের হলের নাম, সময়, খালি সিট (`🟢 235/248`), দাম (৳)
- **টিকিট অ্যালার্ট** — Upcoming মুভিতে `🔔` দিলে টিকিট ছাড়লে সাথে সাথে নোটিফিকেশন; `🔁` Continuous Mode-এ নতুন শো বা তারিখেও অ্যালার্ট
- **পছন্দের ব্রাঞ্চ** — `/branches` থেকে নির্দিষ্ট ব্রাঞ্চ বা সব ব্রাঞ্চের অ্যালার্ট
- **জনরা, ভাষা, সার্চ** — ডাইনামিক ফিল্টার, inline search (`@yourbot <movie>`), `/lang` দিয়ে বাংলা/ইংরেজি UI টগল
- **অটো DB মাইগ্রেশন** — বিদ্যমান PostgreSQL থাকলে কোনো manual SQL ছাড়াই নতুন কলাম তৈরি হয়

## Environment Variables

`.env.example` কপি করে `.env` বানাও:

| Variable | বিবরণ | Required |
|---|---|---|
| `BOT_TOKEN` | `@BotFather` থেকে পাওয়া টোকেন | ✅ |
| `WEBHOOK_SECRET` | যেকোনো র‍্যান্ডম স্ট্রিং | ✅ production |
| `CRON_SECRET` | যেকোনো র‍্যান্ডম স্ট্রিং | ✅ production |
| `DATABASE_URL` | PostgreSQL connection string | recommended |
| `API_BASE_URL` | Internal catalog API (ইউজারকে দেখায় না) | ✅ |
| `ORG_ID` | Catalog API-এর org ID | ✅ |
| `BRANCH_PROXY_URL` | Cloudflare Worker proxy (যেমন `cineplex-proxy.your-username.workers.dev`) | optional |
| `PUBLIC_WEBHOOK_URL` | ফাঁকা রাখলে Long Polling মোডে চলে; Render নিজেই `RENDER_EXTERNAL_URL` সেট করে | optional |
| `AUTO_CHECK_INTERVAL_MINUTES` | In-process চেক ইন্টার্ভাল (মিনিট); শুধু external cron ব্যবহার করলে `0` | optional |
| `PORT` | Render নিজেই inject করে | optional |

`PUBLIC_BRAND_NAME` ডিফল্ট `STAR Cineplex`, `PUBLIC_SITE_URL` ডিফল্ট `https://cineplexbd.com` — না দিলেও চলবে।

> **`DATABASE_URL` না দিলে** বট `./data/store.json`-এ ডেটা রাখবে। Render Free রিস্টার্টে ডিস্ক রিসেট হয়, তাই অ্যালার্ট মুছে যাবে।

## Render-এ Deploy

1. GitHub রিপোতে push করো → Render Dashboard → **New + → Web Service** → রিপো connect
2. Environment Variables সেট করো (উপরের টেবিল অনুযায়ী)
3. Deploy হলে `https://your-app.onrender.com/health` → `{"status":"ok"}` দেখলে ঠিক আছে

**Render Free স্লিপ ও অ্যালার্ট চেক** — [cron-job.org](https://cron-job.org)-এ ফ্রি cron তৈরি করো:
```

https://your-app.onrender.com/cron/check?secret=YOUR_CRON_SECRET
```
ইন্টার্ভ্যাল: **৫–১০ মিনিট**। এই একটা পিং সার্ভার জাগিয়ে রাখে এবং নতুন টিকিট চেক করে অ্যালার্ট পাঠায়।

> **Free PostgreSQL** — [neon.tech](https://neon.tech) বা [supabase.com](https://supabase.com)-এ ফ্রি প্রজেক্ট বানিয়ে `DATABASE_URL` নাও।

## লোকাল রান

```bash
cp .env.example .env
# .env-এ BOT_TOKEN ও অন্য ভ্যারিয়েবল বসাও
# PUBLIC_WEBHOOK_URL ফাঁকা রাখলে Long Polling মোডে চলবে
npm install
npm test
npm start
```
