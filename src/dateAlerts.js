// dateAlerts.js
// Date picker for alerts. A dated alert is the same alert as a normal one,
// just with targetDate set. Matching and sending live in core.js and monitor.js.

import { InlineKeyboard } from "grammy";
import {
  escapeHtml,
  getLocalizedText,
  getVenueName,
} from "./core.js";

export const MAX_ALERTS_PER_USER = 10;
const DATE_WINDOW_DAYS = 14;

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_BN = [
  "জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন",
  "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর", "নভেম্বর", "ডিসেম্বর",
];

// Today in Asia/Dhaka as YYYY-MM-DD
export function todayDhaka() {
  return new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function upcomingDates(days) {
  const today = todayDhaka();
  return Array.from({ length: days }, (_, i) =>
    new Date(Date.parse(`${today}T00:00:00Z`) + i * 86400000)
      .toISOString()
      .slice(0, 10)
  );
}

const toYmd = (iso) => iso.replace(/-/g, "");
const fromYmd = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

export function formatDateLabel(iso, lang) {
  const [, m, d] = iso.split("-").map(Number);
  const month = lang === "en" ? MONTHS_EN[m - 1] : MONTHS_BN[m - 1];
  return lang === "en" ? `${month} ${d}` : `${d} ${month}`;
}

// Same key scheme as bot.js so callback data stays under 64 bytes
const movieKey = (movie) => String(movie?.id || movie?.slug || "").slice(0, 12);
const venueKey = (venue) => String(venue?.id || "").slice(-8);

export const allBranchesLabel = (lang) => (lang === "bn" ? "সব ব্রাঞ্চ" : "All Branches");

async function safeAnswer(ctx, options) {
  try {
    await ctx.answerCallbackQuery(options);
  } catch {
    // stale callback query, ignore
  }
}

// Returns a refusal message when a NEW alert would exceed the per-user limit, else null.
// Re-saving an alert that already exists is always allowed.
export async function capacityRefusal(storage, chatId, { slug, targetDate, targetVenueId }, lang) {
  const sameScope = (await storage.listMovieAlerts(chatId, slug)).some(
    (a) => (a.targetDate || null) === (targetDate || null) && (a.targetVenueId || null) === (targetVenueId || null)
  );
  if (sameScope) return null;
  const count = await storage.countAlerts(chatId);
  if (count < MAX_ALERTS_PER_USER) return null;
  return lang === "bn"
    ? `⚠️ সর্বোচ্চ ${MAX_ALERTS_PER_USER}টি অ্যালার্ট রাখা যায়। /myalerts থেকে পুরনোটা বাতিল করুন।`
    : `⚠️ You can have up to ${MAX_ALERTS_PER_USER} alerts. Remove an old one from /myalerts.`;
}

// ---------- date picker handlers ----------

export function registerDatePicker(bot, storage, deps) {
  const { resolveMovieByKey, resolveVenueByKey, getAllBranchesShows } = deps;
  // Edits the message the button sits on (passed from bot.js), so alert steps do not pile up.
  const show =
    deps.showScreen ||
    ((c, text, markup) => c.reply(text, { parse_mode: "HTML", reply_markup: markup }));

  const pastDate = (ctx, lang) =>
    ctx.reply(
      lang === "bn"
        ? "এই তারিখ আর পাওয়া যাবে না। অন্য তারিখ বেছে নিন।"
        : "That date has already passed. Please pick another one."
    );

  // Step 1: movie -> next 14 days
  bot.callbackQuery(/^dd:([^:]+)$/, async (ctx) => {
    await safeAnswer(ctx);
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;

    const movie = await resolveMovieByKey(ctx.match[1]);
    if (!movie) return;

    const kb = new InlineKeyboard();
    upcomingDates(DATE_WINDOW_DAYS).forEach((d, i) => {
      kb.text(formatDateLabel(d, lang), `dp:${movieKey(movie)}:${toYmd(d)}`);
      if (i % 2 === 1) kb.row();
    });

    await show(
      ctx,
      lang === "bn" ? "📅 কোন তারিখের টিকিট ছাড়লে জানাবো?" : "📅 Pick a date for your alert:",
      kb
    );
  });

  // Step 2: date -> branch
  bot.callbackQuery(/^dp:([^:]+):(\d{8})$/, async (ctx) => {
    await safeAnswer(ctx);
    const [, mKey, ymd] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;

    const date = fromYmd(ymd);
    if (date < todayDhaka()) return pastDate(ctx, lang);

    let branchData;
    try {
      branchData = await getAllBranchesShows();
    } catch {
      return ctx.reply(
        lang === "bn"
          ? "⚠️ এই মুহূর্তে ব্রাঞ্চ তথ্য আনা যাচ্ছে না। একটু পরে চেষ্টা করুন।"
          : "⚠️ Branch data is unavailable right now. Please try again shortly."
      );
    }

    const venues = branchData.venues || [];
    const kb = new InlineKeyboard().text(allBranchesLabel(lang), `ad:${mKey}:${ymd}:all`).row();
    venues.forEach((v, i) => {
      kb.text(getVenueName(v, lang), `ad:${mKey}:${ymd}:${venueKey(v)}`);
      if (i % 2 === 1) kb.row();
    });

    await show(ctx, lang === "bn" ? "🏢 কোন ব্রাঞ্চের জন্য?" : "🏢 Which branch?", kb);
  });

  // Step 3: branch -> save as a normal alert with targetDate set
  bot.callbackQuery(/^ad:([^:]+):(\d{8}):([^:]+)$/, async (ctx) => {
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

    const scope = { slug: movie.slug, targetDate: date, targetVenueId: venue?.id || null };
    const refusal = await capacityRefusal(storage, chatId, scope, lang);
    if (refusal) return ctx.reply(refusal);

    const title = getLocalizedText(movie.title, lang);
    const scopeLabel = venue ? getVenueName(venue, lang) : allBranchesLabel(lang);
    await storage.upsertAlert(chatId, {
      slug: movie.slug,
      movieId: movie.id,
      movieTitle: title,
      targetDate: date,
      targetVenueId: venue?.id || null,
      targetVenueName: venue ? getVenueName(venue, lang) : "",
      alertMode: "ticket_drop",
    });

    await show(
      ctx,
      lang === "bn"
        ? `✅ <b>${escapeHtml(title)}</b> — ${escapeHtml(formatDateLabel(date, lang))}, ${escapeHtml(scopeLabel)}-এর অ্যালার্ট সেট হয়েছে।\nএই তারিখের টিকিট ছাড়লে জানানো হবে।`
        : `✅ <b>${escapeHtml(title)}</b> — ${escapeHtml(formatDateLabel(date, lang))}, ${escapeHtml(scopeLabel)} alert set.\nYou'll be notified once tickets for that date go live.`,
      new InlineKeyboard().text(lang === "bn" ? "🔔 আমার অ্যালার্ট" : "🔔 My Alerts", "myal")
    );
  });
}
