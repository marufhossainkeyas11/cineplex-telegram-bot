// dateAlerts.js
// Per-date ticket alerts. Self-contained: UI handlers, the monitor check,
// and message formatting live here. Other modules are only read from.

import { InlineKeyboard } from "grammy";
import { config } from "./config.js";
import {
  escapeHtml,
  formatSeatBadge,
  formatShowPriceRange,
  formatTime12h,
  getHallName,
  getLocalizedText,
  getVenueName,
  isShowSelling,
} from "./core.js";

export const MAX_DATE_ALERTS_PER_USER = 10;
const MAX_DATES_SHOWN = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_BN = [
  "জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন",
  "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর",
];

// ---------- helpers ----------

// Today in Asia/Dhaka as YYYY-MM-DD
export function todayDhaka() {
  return new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const toYmd = (iso) => iso.replace(/-/g, ""); // 2026-12-25 -> 20261225
const fromYmd = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

function formatDateLabel(iso, lang) {
  const [, m, d] = iso.split("-").map(Number);
  const month = lang === "en" ? MONTHS_EN[m - 1] : MONTHS_BN[m - 1];
  return lang === "en" ? `${month} ${d}` : `${d} ${month}`;
}

// Same key scheme as bot.js so callback data stays under 64 bytes
const movieKey = (movie) => String(movie?.id || movie?.slug || "").slice(0, 12);
const venueKey = (venue) => String(venue?.id || "").slice(-8);

const allBranchesLabel = (lang) => (lang === "bn" ? "সব ব্রাঞ্চ" : "All Branches");

async function safeAnswer(ctx, options) {
  try {
    await ctx.answerCallbackQuery(options);
  } catch {
    // stale callback query, ignore
  }
}

// ---------- notification text ----------

function buildNotification(alert, shows, branchData) {
  const lang = alert.lang || "bn";
  const title = escapeHtml(alert.movieTitle || alert.slug);
  const dateLabel = escapeHtml(formatDateLabel(alert.targetDate, lang));

  const byVenue = new Map();
  for (const s of shows) {
    if (!byVenue.has(s.venueId)) byVenue.set(s.venueId, []);
    byVenue.get(s.venueId).push(s);
  }

  const lines = [
    lang === "bn"
      ? "🎟️ <b>আপনার নির্ধারিত তারিখের টিকিট ছেড়েছে!</b>"
      : "🎟️ <b>Tickets are live for your date!</b>",
    "",
    `🎬 <b>${title}</b>`,
    `📅 ${dateLabel}`,
  ];

  let venueIndex = 0;
  for (const [venueId, vShows] of byVenue.entries()) {
    if (venueIndex >= 4) break;
    venueIndex += 1;

    const venue = branchData.venuesMap?.get(venueId);
    const venueName = getVenueName(venue, lang) || alert.targetVenueName || "";
    lines.push(`\n🏢 <b>${escapeHtml(venueName)}</b>`);

    const sorted = [...vShows].sort((a, b) => a.time.localeCompare(b.time));
    for (const s of sorted.slice(0, 5)) {
      const hall = getHallName(s.hallId, branchData.hallsMap, lang);
      const price = formatShowPriceRange(s);
      const seat = formatSeatBadge(s.availableSeats, s.totalSeats, lang);
      const parts = [
        `🕒 <b>${escapeHtml(formatTime12h(s.time))}</b>`,
        s.format ? `(${escapeHtml(s.format)})` : "",
        hall ? `• ${escapeHtml(hall)}` : "",
        price ? `• ${escapeHtml(price)}` : "",
        seat ? `• ${seat}` : "",
      ].filter(Boolean);
      lines.push(`• ${parts.join(" ")}`);
    }
    if (sorted.length > 5) {
      lines.push(
        lang === "bn"
          ? `  <i>...আরও ${sorted.length - 5}টি শো</i>`
          : `  <i>...+${sorted.length - 5} more show(s)</i>`
      );
    }
  }
  if (byVenue.size > 4) {
    lines.push(
      lang === "bn"
        ? `<i>+ আরও ${byVenue.size - 4}টি ব্রাঞ্চে টিকিট চালু</i>`
        : `<i>+ ${byVenue.size - 4} more branch(es) live</i>`
    );
  }

  lines.push("", lang === "bn" ? "⚡ এখনই টিকিট কাটুন!" : "⚡ Book now!");
  lines.push(`\n🏛 <i>${escapeHtml(config.publicBrandName)}</i>`);
  return lines.join("\n");
}

async function sendSafe(bot, chatId, text, posterUrl) {
  try {
    // Caption limit is 1024 chars, so only use the poster for short text
    if (posterUrl && text.length <= 1000) {
      try {
        await bot.api.sendPhoto(chatId, posterUrl, { caption: text, parse_mode: "HTML" });
        return { ok: true, blocked: false };
      } catch {
        // fall back to plain text
      }
    }
    await bot.api.sendMessage(chatId, text, { parse_mode: "HTML" });
    return { ok: true, blocked: false };
  } catch (err) {
    const blocked = err?.error_code === 403;
    if (!blocked) {
      console.error(`[date-alert] send failed for ${chatId}:`, err?.description || err?.message);
    }
    return { ok: false, blocked };
  }
}

// ---------- cron check (called from monitor.js) ----------

export async function runDateAlertCheck({ bot, storage, branchData, currentMovies }) {
  const summary = { checked: 0, sent: 0, expired: 0, blocked: 0 };
  const alerts = await storage.getAllDateAlerts();
  if (!alerts.length) return summary;

  const today = todayDhaka();
  const moviesById = new Map(currentMovies.map((m) => [m.id, m]));

  for (const alert of alerts) {
    summary.checked += 1;

    // Date already passed: drop the alert
    if (alert.targetDate < today) {
      await storage.removeDateAlertById(alert.id).catch(() => {});
      summary.expired += 1;
      continue;
    }

    const notified = new Set(alert.notifiedShowIds || []);
    const fresh = branchData.shows.filter(
      (s) =>
        s.movieId === alert.movieId &&
        s.date === alert.targetDate &&
        (!alert.targetVenueId || s.venueId === alert.targetVenueId) &&
        isShowSelling(s) &&
        !notified.has(s.id)
    );
    if (!fresh.length) continue;

    const movie = moviesById.get(alert.movieId);
    const text = buildNotification(alert, fresh, branchData);
    const result = await sendSafe(bot, alert.chatId, text, movie?.posterUrl);

    if (result.ok) {
      // Mark first, then remove. If removal fails, the next run won't resend.
      await storage
        .markDateAlertNotified(alert.id, [...notified, ...fresh.map((s) => s.id)])
        .catch(() => {});
      await storage.removeDateAlertById(alert.id).catch(() => {});
      summary.sent += 1;
    } else if (result.blocked) {
      // User blocked the bot: no point keeping the alert
      await storage.removeDateAlertById(alert.id).catch(() => {});
      summary.blocked += 1;
    }

    await sleep(50);
  }

  return summary;
}

// ---------- /myalerts section ----------

export async function showDateAlerts(ctx, storage) {
  const chatId = ctx.chat.id;
  const user = await storage.getUser(chatId);
  const lang = user.lang || "bn";
  const list = await storage.listDateAlerts(chatId);
  if (!list.length) return;

  const lines = list.map((a) => {
    const title = escapeHtml(a.movieTitle || a.slug);
    const scope = escapeHtml(a.targetVenueName || allBranchesLabel(lang));
    return `📅 <b>${title}</b> — ${escapeHtml(formatDateLabel(a.targetDate, lang))} — 🏢 ${scope}`;
  });

  const kb = new InlineKeyboard();
  for (const a of list) {
    const label = `❌ ${(a.movieTitle || a.slug).slice(0, 18)} · ${formatDateLabel(a.targetDate, lang)}`;
    kb.text(label, `dx:${a.id}`).row();
  }

  const header =
    lang === "bn"
      ? `📅 <b>তারিখ-ভিত্তিক অ্যালার্ট (${list.length}টি):</b>`
      : `📅 <b>Date-based alerts (${list.length}):</b>`;

  await ctx.reply(`${header}\n\n${lines.join("\n")}`, {
    parse_mode: "HTML",
    reply_markup: kb,
  });
}

// ---------- bot handlers ----------

export function registerDateAlerts(bot, storage, deps) {
  const { resolveMovieByKey, resolveVenueByKey, getAllBranchesShows } = deps;

  const unavailable = (ctx, lang) =>
    ctx.reply(
      lang === "bn"
        ? "⚠️ এই মুহূর্তে শো তথ্য আনা যাচ্ছে না। একটু পরে চেষ্টা করুন।"
        : "⚠️ Showtimes are unavailable right now. Please try again shortly."
    );

  const pastDate = (ctx, lang) =>
    ctx.reply(
      lang === "bn"
        ? "এই তারিখ আর পাওয়া যাবে না। অন্য তারিখ বেছে নিন।"
        : "That date has already passed. Please pick another one."
    );

  // Step 1: movie -> list dates that have shows
  bot.callbackQuery(/^dd:([^:]+)$/, async (ctx) => {
    await safeAnswer(ctx);
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;

    const movie = await resolveMovieByKey(ctx.match[1]);
    if (!movie) return;

    let branchData;
    try {
      branchData = await getAllBranchesShows();
    } catch {
      return unavailable(ctx, lang);
    }

    const today = todayDhaka();
    const dates = [
      ...new Set(
        branchData.shows
          .filter((s) => s.movieId === movie.id && s.date >= today)
          .map((s) => s.date)
      ),
    ]
      .sort()
      .slice(0, MAX_DATES_SHOWN);

    if (!dates.length) {
      return ctx.reply(
        lang === "bn"
          ? "এই মুভির জন্য সামনে কোনো শো পাওয়া যায়নি।"
          : "No upcoming shows found for this movie."
      );
    }

    const kb = new InlineKeyboard();
    dates.forEach((d, i) => {
      kb.text(formatDateLabel(d, lang), `dp:${movieKey(movie)}:${toYmd(d)}`);
      if (i % 2 === 1) kb.row();
    });

    await ctx.reply(
      lang === "bn" ? "📅 কোন তারিখের জন্য অ্যালার্ট চান?" : "📅 Pick a date for your alert:",
      { reply_markup: kb }
    );
  });

  // Step 2: date -> list branches that have shows that day
  bot.callbackQuery(/^dp:([^:]+):(\d{8})$/, async (ctx) => {
    await safeAnswer(ctx);
    const [, mKey, ymd] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;

    const movie = await resolveMovieByKey(mKey);
    if (!movie) return;

    const date = fromYmd(ymd);
    if (date < todayDhaka()) return pastDate(ctx, lang);

    let branchData;
    try {
      branchData = await getAllBranchesShows();
    } catch {
      return unavailable(ctx, lang);
    }

    const venueIds = new Set(
      branchData.shows
        .filter((s) => s.movieId === movie.id && s.date === date)
        .map((s) => s.venueId)
    );
    const venues = (branchData.venues || []).filter((v) => venueIds.has(v.id));

    if (!venues.length) {
      return ctx.reply(
        lang === "bn"
          ? "এই তারিখে এই মুভির কোনো শো পাওয়া যায়নি।"
          : "No shows for this movie on that date."
      );
    }

    const kb = new InlineKeyboard().text(allBranchesLabel(lang), `dv:${mKey}:${ymd}:all`).row();
    venues.forEach((v, i) => {
      kb.text(getVenueName(v, lang), `dv:${mKey}:${ymd}:${venueKey(v)}`);
      if (i % 2 === 1) kb.row();
    });

    await ctx.reply(lang === "bn" ? "🏢 কোন ব্রাঞ্চের জন্য?" : "🏢 Which branch?", {
      reply_markup: kb,
    });
  });

  // Step 3: branch -> save the alert
  bot.callbackQuery(/^dv:([^:]+):(\d{8}):([^:]+)$/, async (ctx) => {
    await safeAnswer(ctx);
    const [, mKey, ymd, vKey] = ctx.match;
    const chatId = ctx.chat.id;
    const user = await storage.ensureUser(chatId);
    const lang = user.lang;

    const movie = await resolveMovieByKey(mKey);
    if (!movie) return;

    const date = fromYmd(ymd);
    if (date < todayDhaka()) return pastDate(ctx, lang);

    let venue = null;
    if (vKey !== "all") {
      venue = await resolveVenueByKey(vKey);
      if (!venue) {
        return ctx.reply(lang === "bn" ? "ব্রাঞ্চটি খুঁজে পাওয়া যায়নি।" : "Branch not found.");
      }
    }

    const count = await storage.countDateAlerts(chatId);
    if (count >= MAX_DATE_ALERTS_PER_USER) {
      return ctx.reply(
        lang === "bn"
          ? `⚠️ সর্বোচ্চ ${MAX_DATE_ALERTS_PER_USER}টি তারিখ-অ্যালার্ট সেট করা যায়। /myalerts থেকে পুরনোটা বাতিল করুন।`
          : `⚠️ You can have up to ${MAX_DATE_ALERTS_PER_USER} date alerts. Remove an old one from /myalerts.`
      );
    }

    const alert = await storage.addDateAlert(chatId, {
      slug: movie.slug,
      movieId: movie.id,
      movieTitle: getLocalizedText(movie.title, lang),
      targetDate: date,
      targetVenueId: venue?.id || "",
      targetVenueName: venue ? getVenueName(venue, lang) : "",
    });

    const scope = alert.targetVenueName || allBranchesLabel(lang);
    await ctx.reply(
      lang === "bn"
        ? `✅ <b>${escapeHtml(alert.movieTitle)}</b> — ${escapeHtml(formatDateLabel(date, lang))}, ${escapeHtml(scope)}-এর অ্যালার্ট সেট হয়েছে।\nএই তারিখের টিকিট ছাড়লে পরের চেকে জানানো হবে।`
        : `✅ <b>${escapeHtml(alert.movieTitle)}</b> — ${escapeHtml(formatDateLabel(date, lang))}, ${escapeHtml(scope)} alert set.\nYou'll be notified at the next check once tickets for that date go live.`,
      { parse_mode: "HTML" }
    );
  });

  // Remove a date alert from the /myalerts list
  bot.callbackQuery(/^dx:([0-9a-fA-F-]{36})$/, async (ctx) => {
    await safeAnswer(ctx);
    const user = await storage.ensureUser(ctx.chat.id);
    const removed = await storage.removeDateAlert(ctx.match[1], ctx.chat.id);

    await ctx.reply(
      removed
        ? user.lang === "bn" ? "❌ অ্যালার্ট বাতিল হয়েছে।" : "❌ Alert removed."
        : user.lang === "bn" ? "এই অ্যালার্টটি আর পাওয়া যায়নি।" : "This alert no longer exists."
    );
  });
}
