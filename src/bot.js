import { Bot, InlineKeyboard, Keyboard } from "grammy";
import {
  getActiveMovies,
  getAllBranchesShows,
  getBranchShows,
  getCatalogMeta,
  getMovieDetail,
  getVenues,
} from "./api.js";
import { config } from "./config.js";
import {
  allBranchesLabel,
  capacityRefusal,
  formatDateLabel,
  registerDatePicker,
  todayDhaka,
} from "./dateAlerts.js";
import {
  escapeHtml,
  formatMovieDetailCard,
  formatMovieSummaryCard,
  formatSeatBadge,
  formatShowPriceRange,
  formatShowtimesByBranch,
  formatTime12h,
  getLocalizedText,
  getTrailerUrl,
  getVenueName,
  isShowSelling,
  searchMovies,
} from "./core.js";

// Short stable keys to stay well within Telegram's 64-byte callback_data limit
const movieKey = (movie) => String(movie?.id || movie?.slug || "").slice(0, 12);
const venueKey = (venue) => String(venue?.id || "").slice(-8);

// A stale/expired callback query must never crash the process.
async function safeAnswerCallbackQuery(ctx, options) {
  try {
    await ctx.answerCallbackQuery(options);
  } catch (err) {
    console.warn(
      "[bot] answerCallbackQuery failed (likely stale):",
      err?.description || err?.message || err
    );
  }
}

function friendlyUpstreamErrorMsg(lang) {
  return lang === "bn"
    ? "⚠️ দুঃখিত, এই মুহূর্তে মুভির ডেটা আনতে সমস্যা হচ্ছে। একটু পরে আবার চেষ্টা করুন।"
    : "⚠️ Sorry, we're having trouble fetching movie data right now. Please try again shortly.";
}

// Wraps any handler so an upstream failure never crashes the whole process.
function safeHandler(fn) {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (err) {
      console.error("[bot] Handler failed:", err?.message || err);
      const lang = ctx.__lang || "bn";
      try {
        await ctx.reply(friendlyUpstreamErrorMsg(lang));
      } catch {
        // already logged the real error
      }
    }
  };
}

// Telegram caps one message at 4096 chars. Long lists go out as several messages.
async function replyInChunks(ctx, header, lines, limit = 3500) {
  const chunks = [];
  let body = [];
  let len = 0;
  for (const line of lines) {
    if (body.length && len + line.length + 1 > limit) {
      chunks.push(body);
      body = [];
      len = 0;
    }
    body.push(line);
    len += line.length + 1;
  }
  if (body.length) chunks.push(body);
  for (const [i, group] of chunks.entries()) {
    const head = i === 0 ? header : `${header} (${i + 1})`;
    await ctx.reply(`${head}\n\n${group.join("\n")}`, { parse_mode: "HTML" });
  }
}

async function resolveMovieByKey(key) {
  const movies = await getActiveMovies();
  return (
    movies.find(
      (m) =>
        m.id === key ||
        (m.id && m.id.startsWith(key)) ||
        m.slug === key ||
        (key.length >= 6 && m.slug?.startsWith(key))
    ) || null
  );
}

async function resolveVenueByKey(key) {
  const venues = await getVenues();
  return (
    venues.find(
      (v) =>
        v.id === key ||
        (v.id && v.id.endsWith(key)) ||
        v.slug === key
    ) || null
  );
}

function buildMainReplyKeyboard(lang) {
  if (lang === "en") {
    return new Keyboard()
      .text("🎬 Now Showing")
      .text("🗓️ Upcoming")
      .row()
      .text("🏢 Branches & Shows")
      .text("🔔 My Alerts")
      .row()
      .text("🎭 Genres")
      .text("🌐 Languages")
      .text("🌐 বাংলা / EN")
      .resized();
  }
  return new Keyboard()
    .text("🎬 এখন চলছে")
    .text("🗓️ আসছে শীঘ্রই")
    .row()
    .text("🏢 ব্রাঞ্চ ও শোটাইম")
    .text("🔔 আমার অ্যালার্ট")
    .row()
    .text("🎭 জনরা")
    .text("🌐 ভাষা")
    .text("🌐 বাংলা / EN")
    .resized();
}

async function sendPhotoOrText(ctx, photoUrl, text, replyMarkup) {
  if (photoUrl) {
    try {
      await ctx.replyWithPhoto(photoUrl, {
        caption: text,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
      return;
    } catch {
      // Fallback to text if photo cannot be sent
    }
  }
  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: replyMarkup,
  });
}

// Navigation edits the message the button sits on, so the chat does not fill with new bubbles.
// Falls back to a new message when the old one cannot be edited (e.g. it is a photo).
async function showScreen(ctx, text, replyMarkup) {
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: replyMarkup });
      return;
    } catch {
      // not editable here, send as a new message below
    }
  }
  await ctx.reply(text, { parse_mode: "HTML", reply_markup: replyMarkup });
}

// ---------- ticket browser helpers ----------

// Adds a row break only when the current row already has buttons.
const startRow = (kb) => {
  const rows = kb.inline_keyboard;
  if (rows.length && rows[rows.length - 1].length) kb.row();
};

// Lays out buttons perRow to a row, with no empty trailing row.
function addGrid(kb, items, perRow = 2) {
  items.forEach((it, i) => {
    if (it.url) kb.url(it.text, it.url);
    else kb.text(it.text, it.data);
    if (i % perRow === perRow - 1 && i < items.length - 1) kb.row();
  });
}

const ymdOf = (iso) => String(iso).replace(/-/g, "");
const isoOfYmd = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

// "HH:MM" from "16:50" or "4:50 PM". Empty string when unknown.
function toHHMM(t = "") {
  const m = String(t).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return "";
  let h = Number(m[1]);
  if (m[3]) {
    if (h === 12) h = 0;
    if (m[3].toUpperCase() === "PM") h += 12;
  }
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

// Hides shows that already started, judged in Dhaka time.
function isUpcomingShow(s, today, nowHHMM) {
  if (!s.date) return false;
  if (s.date !== today) return s.date > today;
  return toHHMM(s.time) >= nowHHMM;
}

async function renderMovieCard(ctx, storage, { listKey, movies, index, lang }) {
  if (!movies.length) {
    const emptyMsg =
      lang === "bn"
        ? "এই ক্যাটাগরিতে এখন কোনো মুভি পাওয়া যায়নি।"
        : "No movies found in this category right now.";
    await ctx.reply(emptyMsg);
    return;
  }

  const safeIndex = ((index % movies.length) + movies.length) % movies.length;
  const movie = movies[safeIndex];
  const meta = await getCatalogMeta();
  const alert = await storage.hasAlert(ctx.chat.id, movie.slug);
  const mKey = movieKey(movie);

  const caption =
    formatMovieSummaryCard(movie, meta, lang, config.publicBrandName) +
    `\n\n📄 ${safeIndex + 1} / ${movies.length}`;

  const kb = new InlineKeyboard();
  kb.text(lang === "bn" ? "📖 বিস্তারিত" : "📖 Details", `mv:${mKey}`);
  kb.text(lang === "bn" ? "🎟️ টিকিট" : "🎟️ Tickets", `tk:${mKey}`);

  kb.row();
  kb.text(
    alert
      ? lang === "bn"
        ? "🔕 অ্যালার্ট চালু আছে"
        : "🔕 Alert Active"
      : lang === "bn"
        ? "🔔 টিকিট অ্যালার্ট"
        : "🔔 Ticket Alert",
    `am:${mKey}`
  );
  kb.url(
    lang === "bn" ? "🎟️ টিকিট কাটুন" : "🎟️ Book Tickets",
    config.publicSiteUrl
  );

  if (movies.length > 1) {
    kb.row()
      .text("⬅️", `page:${listKey}:${safeIndex - 1}`)
      .text(`${safeIndex + 1}/${movies.length}`, "noop")
      .text("➡️", `page:${listKey}:${safeIndex + 1}`);
  }

  await sendPhotoOrText(ctx, movie.posterUrl, caption, kb);
}

async function renderAlertSetupMenu(ctx, storage, movie, user) {
  const venues = await getVenues();
  const existing = await storage.listMovieAlerts(ctx.chat.id, movie.slug);
  const mKey = movieKey(movie);
  const title = escapeHtml(getLocalizedText(movie.title, user.lang));

  const kb = new InlineKeyboard();
  
  kb.text(
    user.lang === "bn" ? "📅 নির্দিষ্ট তারিখ" : "📅 Specific Date",
    `dd:${mKey}`
  ).row();

  kb.text(
    user.lang === "bn"
      ? "🌍 সব ব্রাঞ্চ (টিকিট ছাড়লেই)"
      : "🌍 All Branches (First Drop)",
    `al:${mKey}:all:0`
  ).row();

  kb.text(
    user.lang === "bn"
      ? "🔁 সব ব্রাঞ্চ (নতুন শো এলেও জানাও)"
      : "🔁 All Branches (Every New Show)",
    `al:${mKey}:all:1`
  ).row();

  if (user.preferredVenueId) {
    const prefVenue = venues.find((v) => v.id === user.preferredVenueId);
    if (prefVenue) {
      const prefName = getVenueName(prefVenue, user.lang);
      kb.text(
        user.lang === "bn"
          ? `⭐ শুধু ${prefName}`
          : `⭐ Only ${prefName}`,
        `al:${mKey}:${venueKey(prefVenue)}:0`
      ).row();
    }
  }

  venues.forEach((v, idx) => {
    kb.text(`🏢 ${getVenueName(v, user.lang)}`, `al:${mKey}:${venueKey(v)}:0`);
    if (idx % 2 === 1) kb.row();
  });
  if (venues.length % 2 === 1) kb.row();

  const currentStatus = existing.length
    ? "\n\n" +
      existing
        .map((a) => {
          const scope = escapeHtml(a.targetVenueName || allBranchesLabel(user.lang));
          const date = a.targetDate ? ` · ${escapeHtml(formatDateLabel(a.targetDate, user.lang))}` : "";
          const mode = a.alertMode === "new_shows" ? " 🔁" : "";
          return `✅ <b>${scope}</b>${date}${mode}`;
        })
        .join("\n")
    : "";

  for (const a of existing) {
    const scope = a.targetVenueName || allBranchesLabel(user.lang);
    const date = a.targetDate ? ` · ${formatDateLabel(a.targetDate, user.lang)}` : "";
    kb.text(`❌ ${scope.slice(0, 20)}${date}`, `unalert:${a.id}`).row();
  }

  const text =
    user.lang === "bn"
      ? `🔔 <b>টিকিট অ্যালার্ট সেট করুন</b>\n🎬 <b>${title}</b>\n\nকোন ব্রাঞ্চে টিকিট ছাড়লে অ্যালার্ট পেতে চান?${currentStatus}`
      : `🔔 <b>Set Ticket Alert</b>\n🎬 <b>${title}</b>\n\nWhich branch do you want to monitor?${currentStatus}`;

  await showScreen(ctx, text, kb);
}

async function renderMovieShowtimes(ctx, storage, movie, venue, user) {
  const venues = await getVenues();
  const mKey = movieKey(movie);

  const parsed = await getBranchShows(venue.slug).catch(() => ({
    shows: [],
    halls: [],
  }));

  const hallsMap = new Map();
  if (Array.isArray(venue.halls)) {
    for (const h of venue.halls) if (h?.id) hallsMap.set(h.id, h);
  }
  for (const h of parsed.halls || []) {
    if (h?.id) hallsMap.set(h.id, h);
  }

  const movieShows = (parsed.shows || []).filter((s) => s.movieId === movie.id);
  const text = formatShowtimesByBranch(
    movie,
    venue,
    movieShows,
    hallsMap,
    user.lang,
    config.publicBrandName
  );

  const kb = new InlineKeyboard();
  kb.text(
    user.lang === "bn"
      ? `🔔 এই ব্রাঞ্চে অ্যালার্ট`
      : `🔔 Alert This Branch`,
    `al:${mKey}:${venueKey(venue)}:0`
  ).url(
    user.lang === "bn" ? "🎟️ টিকিট কাটুন" : "🎟️ Book Tickets",
    config.publicSiteUrl
  );

  // One button per selling show, straight to its seat page. Compact label: time · MM-DD.
  const bookable = movieShows.filter(isShowSelling).slice(0, 4);
  if (config.seatUrlTemplate && bookable.length) {
    kb.row();
    bookable.forEach((s, idx) => {
      kb.url(
        `🎟️ ${formatTime12h(s.time)} · ${String(s.date).slice(5)}`,
        config.seatUrlTemplate.replace("{id}", s.id)
      );
      if (idx % 2 === 1) kb.row();
    });
  }

  // Other branches live behind one button, so the showtime card stays short.
  if (venues.length > 1) {
    kb.row().text(user.lang === "bn" ? "🏢 সব ব্রাঞ্চ" : "🏢 All Branches", "blist");
  }

  await showScreen(ctx, text, kb);
}

async function getFilteredMovies(listKey) {
  const all = await getActiveMovies();
  if (listKey === "now") return all.filter((m) => m.isNowShowing);
  if (listKey === "up") return all.filter((m) => m.isUpcoming);
  if (listKey.startsWith("genre_")) {
    const slug = listKey.slice("genre_".length);
    return all.filter((m) => Array.isArray(m.genres) && m.genres.includes(slug));
  }
  if (listKey.startsWith("lang_")) {
    const code = listKey.slice("lang_".length);
    return all.filter((m) => m.language === code);
  }
  return all;
}

// Pending broadcasts waiting for owner confirmation are stored via storage (owner-only)

function isOwner(ctx) {
  return Boolean(config.ownerId) && String(ctx.chat?.id) === String(config.ownerId);
}

// ---------- broadcast delivery ----------

function renderBroadcastProgress(c, final) {
  const done = c.sent + c.blocked + c.failed;
  return (
    `${final ? "✅ Broadcast শেষ" : "📤 পাঠানো হচ্ছে..."} ${done}/${c.total}\n\n` +
    `✅ পৌঁছেছে: ${c.sent}\n🚫 Bot block করেছে: ${c.blocked}\n⚠️ ব্যর্থ: ${c.failed}`
  );
}

// 'sent' | 'blocked' | 'failed'. Retries 429 and transient errors up to 3 times.
async function sendBroadcastOne(bot, chatId, text) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await bot.api.sendMessage(chatId, text, { parse_mode: "HTML" });
      return "sent";
    } catch (err) {
      const code = err?.error_code;
      if (code === 403) return "blocked";
      // 4xx other than 429 is about this message or chat; retrying cannot fix it.
      if (code >= 400 && code < 500 && code !== 429) return "failed";
      if (attempt < 3) {
        const wait = code === 429 ? (err.parameters?.retry_after || 1) * 1000 : 500 * attempt;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      return "failed";
    }
  }
  return "failed";
}

// Sends only to recipients still 'pending' in storage, so a restart resumes where it stopped.
export async function runBroadcastJob(bot, storage, jobId) {
  const job = await storage.getBroadcastJob(jobId);
  if (!job || job.status !== "running") return;

  const updateProgress = async (final) => {
    if (!job.progressMessageId) return;
    const counts = await storage.getDeliveryCounts(jobId);
    await bot.api
      .editMessageText(job.ownerChatId, job.progressMessageId, renderBroadcastProgress(counts, final))
      .catch(() => {}); // edits can be rate-limited; the final summary still goes out
  };

  for (const r of await storage.getPendingDeliveries(jobId)) {
    const text = r.lang === "en" ? job.enText : job.bnText;
    const result = await sendBroadcastOne(bot, r.chatId, text);
    await storage.markDelivery(jobId, r.chatId, result);
    await updateProgress(false);
    await new Promise((res) => setTimeout(res, 50));
  }

  await storage.finishBroadcastJob(jobId);
  await updateProgress(true);
  const c = await storage.getDeliveryCounts(jobId);
  await bot.api
    .sendMessage(
      job.ownerChatId,
      `✅ Broadcast শেষ। পৌঁছেছে: ${c.sent}, block: ${c.blocked}, ব্যর্থ: ${c.failed}`
    )
    .catch(() => {});
}

// Called on boot: finishes any broadcast a previous process left running.
export async function resumeBroadcastJobs(bot, storage) {
  const jobs = await storage.listRunningBroadcastJobs();
  for (const job of jobs) {
    console.log(`[broadcast] resuming job ${job.id}`);
    runBroadcastJob(bot, storage, job.id).catch((err) =>
      console.error("[broadcast] resume failed:", err?.message || err)
    );
  }
}

export function createBot(storage) {
  if (!config.botToken) {
    throw new Error("BOT_TOKEN is missing in environment variables.");
  }

  const bot = new Bot(config.botToken);

  // Keep user profile (name/username) fresh on every update
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.from) {
      try {
        await storage.ensureUser(ctx.chat.id, {
          firstName: ctx.from.first_name || "",
          username: ctx.from.username || "",
        });
      } catch {
        // never block the bot because of profile sync
      }
    }
    await next();
  });

  // /start
  bot.command("start", safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;
    const prefNote = user.preferredVenueName
      ? lang === "bn"
        ? `\n⭐ আপনার পছন্দের ব্রাঞ্চ: <b>${escapeHtml(user.preferredVenueName)}</b>`
        : `\n⭐ Your preferred branch: <b>${escapeHtml(user.preferredVenueName)}</b>`
      : "";

    const text =
      lang === "bn"
        ? `👋 <b>${escapeHtml(config.publicBrandName)} বটে স্বাগতম!</b>\n\nএখান থেকে আপনি পাবেন:\n• 🎬 এখন চলছে ও আপকামিং মুভির তালিকা\n• 🏢 সব ব্রাঞ্চের লাইভ শোটাইম, খালি সিট ও টিকিটের দাম\n• 🔔 পছন্দের ব্রাঞ্চ টার্গেট করে ইনস্ট্যান্ট টিকিট অ্যালার্ট\n• 🎭 জনরা, ভাষা ফিল্টার ও দ্রুত সার্চ${prefNote}\n\nনিচের মেনু থেকে বাছুন বা যেকোনো মুভির নাম লিখুন!`
        : `👋 <b>Welcome to ${escapeHtml(config.publicBrandName)} Bot!</b>\n\nHere you can:\n• 🎬 Browse Now Showing & Upcoming movies\n• 🏢 Check live branch showtimes, seats & ticket prices\n• 🔔 Set branch-targeted instant ticket-drop alerts\n• 🎭 Filter by genre, language, or search by title${prefNote}\n\nPick an option below or type any movie name!`;

    await ctx.reply(text, {
      parse_mode: "HTML",
      reply_markup: buildMainReplyKeyboard(lang),
    });
  }));

  // /help
  bot.command("help", safeHandler(async (ctx) => {
    const user = await storage.getUser(ctx.chat.id);
    const text =
      user.lang === "bn"
        ? `<b>📌 কমান্ড তালিকা</b>\n/nowshowing — এখন চলছে এমন মুভি\n/upcoming — আপকামিং মুভি ও টিকিট অ্যালার্ট\n/branches — ব্রাঞ্চ অনুযায়ী শোটাইম ও পছন্দের ব্রাঞ্চ সেট\n/genres — জনরা অনুযায়ী মুভি\n/languages — ভাষা অনুযায়ী মুভি\n/search &lt;নাম&gt; — মুভি খুঁজুন\n/myalerts — আপনার সেট করা অ্যালার্ট\n/lang — বাংলা / English পরিবর্তন\n\n🌐 ওয়েবসাইট: ${escapeHtml(config.publicSiteUrl)}`
        : `<b>📌 Commands</b>\n/nowshowing — Currently playing movies\n/upcoming — Upcoming movies & ticket alerts\n/branches — Live branch showtimes & preferred branch\n/genres — Browse by genre\n/languages — Browse by language\n/search &lt;name&gt; — Search movies\n/myalerts — Manage your active alerts\n/lang — Switch Bangla / English\n\n🌐 Website: ${escapeHtml(config.publicSiteUrl)}`;

    await ctx.reply(text, { parse_mode: "HTML" });
  }));

  // /nowshowing
  const handleNowShowing = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const movies = await getFilteredMovies("now");
    await renderMovieCard(ctx, storage, {
      listKey: "now",
      movies,
      index: 0,
      lang: user.lang,
    });
  });
  bot.command("nowshowing", handleNowShowing);
  bot.hears(["🎬 এখন চলছে", "🎬 Now Showing"], handleNowShowing);

  // /upcoming
  const handleUpcoming = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const movies = await getFilteredMovies("up");
    await renderMovieCard(ctx, storage, {
      listKey: "up",
      movies,
      index: 0,
      lang: user.lang,
    });
  });
  bot.command("upcoming", handleUpcoming);
  bot.hears(["🗓️ আসছে শীঘ্রই", "🗓️ Upcoming"], handleUpcoming);

  // /branches
  const handleBranches = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const venues = await getVenues();
    if (!venues.length) {
      await ctx.reply(
        user.lang === "bn"
          ? "এই মুহূর্তে ব্রাঞ্চের তালিকা পাওয়া যাচ্ছে না।"
          : "Branches list is currently unavailable."
      );
      return;
    }

    const kb = new InlineKeyboard();
    venues.forEach((v, idx) => {
      const star = user.preferredVenueId === v.id ? "⭐ " : "🏢 ";
      kb.text(`${star}${getVenueName(v, user.lang)}`, `br:${venueKey(v)}`);
      if (idx % 2 === 1) kb.row();
    });

    const prefLine = user.preferredVenueName
      ? user.lang === "bn"
        ? `\n⭐ বর্তমান পছন্দের ব্রাঞ্চ: <b>${escapeHtml(user.preferredVenueName)}</b>`
        : `\n⭐ Current favorite branch: <b>${escapeHtml(user.preferredVenueName)}</b>`
      : "";

    await showScreen(
      ctx,
      user.lang === "bn"
        ? `🏢 <b>${escapeHtml(config.publicBrandName)} ব্রাঞ্চসমূহ (${venues.length}টি):</b>\nলাইভ শোটাইম, সিট ও দাম দেখতে যেকোনো ব্রাঞ্চ বেছে নিন:${prefLine}`
        : `🏢 <b>${escapeHtml(config.publicBrandName)} Branches (${venues.length}):</b>\nSelect a branch to see live showtimes, seats & prices:${prefLine}`,
      kb
    );
  });
  bot.command("branches", handleBranches);
  bot.command("branch", handleBranches);
  bot.hears(["🏢 ব্রাঞ্চ ও শোটাইম", "🏢 Branches & Shows"], handleBranches);
  bot.callbackQuery("blist", safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    await handleBranches(ctx);
  }));

  // /genres
  const handleGenres = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const { genres } = await getCatalogMeta();
    const kb = new InlineKeyboard();

    genres.forEach((g, idx) => {
      kb.text(getLocalizedText(g.name, user.lang), `filter:genre_${g.slug}`);
      if (idx % 2 === 1) kb.row();
    });

    await ctx.reply(
      user.lang === "bn" ? "🎭 কোন জনরার মুভি দেখতে চান?" : "🎭 Choose a genre:",
      { reply_markup: kb }
    );
  });
  bot.command("genres", handleGenres);
  bot.hears(["🎭 জনরা", "🎭 Genres"], handleGenres);

  // /languages
  const handleLanguages = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const { languages } = await getCatalogMeta();
    const kb = new InlineKeyboard();

    languages.forEach((l, idx) => {
      kb.text(getLocalizedText(l.name, user.lang), `filter:lang_${l.code}`);
      if (idx % 2 === 1) kb.row();
    });

    await ctx.reply(
      user.lang === "bn" ? "🌐 কোন ভাষার মুভি দেখতে চান?" : "🌐 Choose a language:",
      { reply_markup: kb }
    );
  });
  bot.command("languages", handleLanguages);
  bot.hears(["🌐 ভাষা", "🌐 Languages"], handleLanguages);

  // /lang toggle
  const handleLangToggle = safeHandler(async (ctx) => {
    const current = await storage.ensureUser(ctx.chat.id);
    const nextLang = current.lang === "bn" ? "en" : "bn";
    await storage.setUserLang(ctx.chat.id, nextLang);

    const msg =
      nextLang === "bn"
        ? "✅ ভাষা <b>বাংলা</b>-তে সেট করা হয়েছে।"
        : "✅ Language switched to <b>English</b>.";
    await ctx.reply(msg, {
      parse_mode: "HTML",
      reply_markup: buildMainReplyKeyboard(nextLang),
    });
  });
  bot.command("lang", handleLangToggle);
  bot.hears("🌐 বাংলা / EN", handleLangToggle);

  // /myalerts
  const handleMyAlerts = safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const alerts = await storage.getUserAlerts(ctx.chat.id);
    const kb = new InlineKeyboard();

    const lines = [];
    alerts.forEach((a) => {
      const label = a.movieTitle || a.slug;
      const scope = a.targetVenueName || allBranchesLabel(user.lang);
      const date = a.targetDate ? ` — 📅 ${escapeHtml(formatDateLabel(a.targetDate, user.lang))}` : "";
      const modeTag = a.alertMode === "new_shows" ? " 🔁" : "";
      lines.push(`• <b>${escapeHtml(label)}</b>${date} — 🏢 ${escapeHtml(scope)}${modeTag}`);
      const mKey = (a.movieId || a.slug).slice(0, 12);
      kb.text(`📖 ${label.slice(0, 18)}${a.targetDate ? ` · ${formatDateLabel(a.targetDate, user.lang)}` : ""}`, `mv:${mKey}`)
        .text("❌", `unalert:${a.id}`)
        .row();
    });

    kb.text(
      user.notifyNewMovies
        ? user.lang === "bn"
          ? "🔔 নতুন মুভি অ্যালার্ট: চালু"
          : "🔔 New Movie Alerts: ON"
        : user.lang === "bn"
          ? "🔕 নতুন মুভি অ্যালার্ট: বন্ধ"
          : "🔕 New Movie Alerts: OFF",
      "toggle_global_new"
    );

    const text =
      alerts.length > 0
        ? user.lang === "bn"
          ? `🔔 <b>আপনার সেট করা টিকিট অ্যালার্ট (${alerts.length}টি):</b>\n\n${lines.join("\n")}\n\n⚡ টিকিট ছাড়ার সাথে সাথেই ব্রাঞ্চ, শোটাইম ও দামসহ অ্যালার্ট পাবেন।`
          : `🔔 <b>Your Active Ticket Alerts (${alerts.length}):</b>\n\n${lines.join("\n")}\n\n⚡ You'll receive instant showtime, seat & price alerts the moment tickets drop.`
        : user.lang === "bn"
          ? "🔔 আপনার কোনো মুভির টিকিট অ্যালার্ট সেট করা নেই।\n<b>🗓️ আসছে শীঘ্রই</b> বা <b>🎬 এখন চলছে</b> থেকে যেকোনো মুভিতে অ্যালার্ট চালু করুন।"
          : "🔔 You don't have any active ticket alerts yet.\nOpen <b>🗓️ Upcoming</b> or <b>🎬 Now Showing</b> to set branch alerts.";

    await showScreen(ctx, text, kb);
  });
  bot.command("myalerts", handleMyAlerts);
  bot.hears(["🔔 আমার অ্যালার্ট", "🔔 My Alerts"], handleMyAlerts);
  bot.callbackQuery("myal", safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    await handleMyAlerts(ctx);
  }));

  // /search <query>
  const runSearch = async (ctx, query) => {
    const user = await storage.ensureUser(ctx.chat.id);
    if (!query) {
      await ctx.reply(
        user.lang === "bn"
          ? "🔍 মুভির নাম লিখুন। উদাহরণ: <code>/search Avengers</code>"
          : "🔍 Please enter a movie name. Example: <code>/search Avengers</code>",
        { parse_mode: "HTML" }
      );
      return;
    }

    const movies = await getActiveMovies();
    const matches = searchMovies(movies, query);
    if (!matches.length) {
      await ctx.reply(
        user.lang === "bn"
          ? `😔 "<b>${escapeHtml(query)}</b>" নামে কোনো অ্যাক্টিভ মুভি পাওয়া যায়নি।`
          : `😔 No active movies matched "<b>${escapeHtml(query)}</b>".`,
        { parse_mode: "HTML" }
      );
      return;
    }

    const kb = new InlineKeyboard();
    matches.slice(0, 8).forEach((m) => {
      const tag = m.isNowShowing ? "🟢" : "🗓️";
      kb.text(`${tag} ${getLocalizedText(m.title, user.lang)}`, `mv:${movieKey(m)}`).row();
    });

    await ctx.reply(
      user.lang === "bn"
        ? `🔍 "<b>${escapeHtml(query)}</b>"-এর জন্য ${matches.length}টি মুভি পাওয়া গেছে:`
        : `🔍 Found ${matches.length} movie(s) for "<b>${escapeHtml(query)}</b>":`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  };

  bot.command("search", safeHandler(async (ctx) => {
    await runSearch(ctx, ctx.match?.trim());
  }));

  // /admin — owner-only monitoring panel
  bot.command("admin", safeHandler(async (ctx) => {
    if (!isOwner(ctx)) return; // silently ignore non-owners

    const overview = await storage.getAdminOverview();

    const topMoviesText = overview.topMovies.length
      ? overview.topMovies
          .map((m, i) => `${i + 1}. ${escapeHtml(m.title)} — ${m.count} alert(s)`)
          .join("\n")
      : "No alerts yet.";

    const summary = [
      "📊 <b>Admin Overview</b>",
      "",
      `👥 Total users: <b>${overview.totalUsers}</b>`,
      `🔔 Total active alerts: <b>${overview.totalAlerts}</b>`,
      `🆕 New-movie subscribers: <b>${overview.newMovieSubscribers}</b>`,
      "",
      "🎬 <b>Top movies by alert demand:</b>",
      topMoviesText,
    ].join("\n");

    await ctx.reply(summary, { parse_mode: "HTML" });

    const withAlerts = overview.userList.filter((u) => u.alertCount > 0);
    const withoutAlerts = overview.userList.filter((u) => u.alertCount === 0);

    const fmt = (u) => {
      const name = escapeHtml(u.firstName || "Unknown");
      const handle = u.username ? ` @${escapeHtml(u.username)}` : "";
      const prefVenue = u.preferredVenueName ? ` • ⭐${escapeHtml(u.preferredVenueName)}` : "";
      const newSub = u.notifyNewMovies ? " 🆕" : "";
      return `• <b>${name}</b>${handle} <code>${u.chatId}</code> [${u.lang}] — ${u.alertCount} alert(s)${prefVenue}${newSub}`;
    };

    if (withAlerts.length) {
      await replyInChunks(
        ctx,
        `🔔 <b>অ্যালার্ট আছে (${withAlerts.length} জন):</b>`,
        withAlerts.map(fmt)
      );
    }

    if (withoutAlerts.length) {
      await replyInChunks(
        ctx,
        `😴 <b>অ্যালার্ট নেই (${withoutAlerts.length} জন):</b>`,
        withoutAlerts.map(fmt)
      );
    }
  }));

  // /broadcast — owner only.
  // Format:  /broadcast <বাংলা মেসেজ>
  //          ---EN---
  //          <English message>
  // If no ---EN--- separator is given, the same message goes to everyone.
  bot.command("broadcast", safeHandler(async (ctx) => {
    if (!isOwner(ctx)) return;

    const raw = (ctx.match || "").trim();
    if (!raw) {
      await ctx.reply(
        "ব্যবহার:\n/broadcast <বাংলা মেসেজ>\n---EN---\n<English message>"
      );
      return;
    }

    const [bnPart, enPart] = raw.split(/\n?---EN---\n?/);
    const bnText = (bnPart || "").trim();
    const enText = (enPart || "").trim() || bnText;

    const users = await storage.getAllUsersWithLang();
    const bnCount = users.filter((u) => u.lang !== "en").length;
    const enCount = users.length - bnCount;

    const id = Math.random().toString(36).slice(2, 10);
    await storage.savePendingBroadcast(id, { bnText, enText });

    const kb = new InlineKeyboard()
      .text("✅ পাঠান", `bc_ok:${id}`)
      .text("❌ বাতিল", `bc_no:${id}`);

    const preview =
      `📣 <b>Broadcast preview</b>\n\n` +
      `<b>🇧🇩 বাংলা প্রিভিউ:</b>\n${bnText}\n\n` +
      `<b>🇬🇧 English preview:</b>\n${enText}\n\n` +
      `👥 মোট প্রাপক: <b>${users.length}</b> জন\n` +
      `   • বাংলা: <b>${bnCount}</b> জন\n` +
      `   • English: <b>${enCount}</b> জন\n\n` +
      `নিশ্চিত করে পাঠাতে চাও?`;

    // Telegram rejects broken HTML here, so a bad message never reaches the send loop.
    try {
      await ctx.reply(preview, { parse_mode: "HTML", reply_markup: kb });
    } catch (err) {
      await storage.deletePendingBroadcast(id);
      await ctx.reply(
        `⚠️ মেসেজের HTML ঠিক নেই (বন্ধ না হওয়া tag, বা আলাদা < > & চিহ্ন)। ঠিক করে আবার /broadcast দাও।\n\nTelegram: ${err?.description || err?.message || "unknown"}`
      );
    }
  }));

  // Confirm: returns immediately. The send loop runs in the background, so Telegram's
  // webhook gets a fast 200 and never re-delivers this update (which caused double starts).
  bot.callbackQuery(/^bc_ok:(.+)$/, safeHandler(async (ctx) => {
    if (!isOwner(ctx)) {
      return safeAnswerCallbackQuery(ctx);
    }
    const id = ctx.match[1];

    if (await storage.getBroadcastJob(id)) {
      return safeAnswerCallbackQuery(ctx, { text: "এই broadcast আগেই শুরু হয়েছে।" });
    }
    const pending = await storage.getPendingBroadcast(id);
    if (!pending) {
      return safeAnswerCallbackQuery(ctx, {
        text: "এই broadcast আর পাওয়া যাচ্ছে না (মেয়াদ শেষ)।",
        show_alert: true,
      });
    }
    await safeAnswerCallbackQuery(ctx, { text: "পাঠানো শুরু হয়েছে" });

    const users = await storage.getAllUsersWithLang();
    const progress = await ctx.reply(
      renderBroadcastProgress({ sent: 0, blocked: 0, failed: 0, pending: users.length, total: users.length }, false)
    );

    const created = await storage.createBroadcastJob(id, {
      bnText: pending.bnText,
      enText: pending.enText,
      ownerChatId: ctx.chat.id,
      progressMessageId: progress.message_id,
      recipients: users,
    });
    if (!created) return;
    await storage.deletePendingBroadcast(id);

    runBroadcastJob(bot, storage, id).catch((err) =>
      console.error("[broadcast] job failed:", err?.message || err)
    );
  }));

  bot.callbackQuery(/^bc_no:(.+)$/, safeHandler(async (ctx) => {
    if (!isOwner(ctx)) {
      return safeAnswerCallbackQuery(ctx);
    }
    const id = ctx.match[1];
    await storage.deletePendingBroadcast(id);
    await safeAnswerCallbackQuery(ctx, { text: "বাতিল করা হয়েছে।" });
    await ctx.reply("❌ Broadcast বাতিল করা হয়েছে।");
  }));

  // ---------- ticket browser: movie -> date -> branch -> shows ----------
  const loadSellingShows = async (movieId) => {
    const data = await getAllBranchesShows();
    const today = todayDhaka();
    const nowHHMM = new Date(Date.now() + 6 * 3600000).toISOString().slice(11, 16);
    const shows = (data.shows || []).filter(
      (s) => s.movieId === movieId && isShowSelling(s) && isUpcomingShow(s, today, nowHHMM)
    );
    return { shows, venues: data.venues || [] };
  };

  // Step 1: movie -> dates that still have shows
  bot.callbackQuery(/^tk:([^:]+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;
    const movie = await resolveMovieByKey(ctx.match[1]);
    if (!movie) return;

    const mKey = movieKey(movie);
    const title = escapeHtml(getLocalizedText(movie.title, lang));
    const { shows } = await loadSellingShows(movie.id);

    if (!shows.length) {
      const when = movie.localReleaseDate ? escapeHtml(movie.localReleaseDate) : "";
      const text =
        lang === "bn"
          ? `🎬 <b>${title}</b>\n\nএখনো টিকিট ছাড়েনি${when ? ` (রিলিজ: ${when})` : ""}।\nছাড়লে জানাতে অ্যালার্ট সেট করুন।`
          : `🎬 <b>${title}</b>\n\nTickets are not on sale yet${when ? ` (release: ${when})` : ""}.\nSet an alert to be told when they drop.`;
      return showScreen(
        ctx,
        text,
        new InlineKeyboard().text(lang === "bn" ? "🔔 টিকিট অ্যালার্ট" : "🔔 Ticket Alert", `am:${mKey}`)
      );
    }

    const countByDate = new Map();
    for (const s of shows) countByDate.set(s.date, (countByDate.get(s.date) || 0) + 1);
    const dates = [...countByDate.keys()].sort();

    const kb = new InlineKeyboard();
    addGrid(
      kb,
      dates.map((d) => ({
        text: `${formatDateLabel(d, lang)} · ${countByDate.get(d)} ${lang === "bn" ? "শো" : "shows"}`,
        data: `tkd:${mKey}:${ymdOf(d)}`,
      })),
      2
    );
    startRow(kb);
    kb.text(lang === "bn" ? "🔔 টিকিট অ্যালার্ট" : "🔔 Ticket Alert", `am:${mKey}`);

    const text =
      `🎬 <b>${title}</b>\n\n` +
      (lang === "bn" ? "📅 কোন দিনের টিকিট দেখবেন?" : "📅 Pick a date:");
    await showScreen(ctx, text, kb);
  }));

  // Step 2: date -> branches that have shows that day
  bot.callbackQuery(/^tkd:([^:]+):(\d{8})$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const [, mKey, ymd] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;
    const movie = await resolveMovieByKey(mKey);
    if (!movie) return;

    const date = isoOfYmd(ymd);
    const title = escapeHtml(getLocalizedText(movie.title, lang));
    const { shows, venues } = await loadSellingShows(movie.id);
    const dayShows = shows.filter((s) => s.date === date);

    if (!dayShows.length) {
      return showScreen(
        ctx,
        lang === "bn" ? "এই দিনের টিকিট আর নেই।" : "No tickets left for this date.",
        new InlineKeyboard().text(lang === "bn" ? "⬅️ তারিখ" : "⬅️ Dates", `tk:${mKey}`)
      );
    }

    const byVenue = new Map();
    for (const s of dayShows) {
      if (!byVenue.has(s.venueId)) byVenue.set(s.venueId, []);
      byVenue.get(s.venueId).push(s);
    }
    const venueById = new Map(venues.map((v) => [v.id, v]));

    const lines = [
      `🎬 <b>${title}</b>`,
      `📅 <b>${escapeHtml(formatDateLabel(date, lang))}</b> — ${lang === "bn" ? "ব্রাঞ্চ বেছে নিন:" : "pick a branch:"}`,
      "",
    ];
    const items = [];
    for (const [venueId, vs] of byVenue) {
      const venue = venueById.get(venueId);
      const name = venue ? getVenueName(venue, lang) : "Branch";
      const sorted = [...vs].sort((a, b) => toHHMM(a.time).localeCompare(toHHMM(b.time)));
      lines.push(
        `🏢 <b>${escapeHtml(name)}</b> — ${vs.length} ${lang === "bn" ? "শো" : "shows"} · ` +
          `${escapeHtml(formatTime12h(sorted[0].time))} – ${escapeHtml(formatTime12h(sorted[sorted.length - 1].time))}`
      );
      items.push({ text: `🏢 ${name.slice(0, 22)}`, data: `tkb:${mKey}:${ymd}:${String(venueId).slice(-8)}` });
    }

    const kb = new InlineKeyboard();
    addGrid(kb, items, 2);
    startRow(kb);
    kb.text(lang === "bn" ? "🔔 এই দিনের অ্যালার্ট" : "🔔 Alert for this day", `ad:${mKey}:${ymd}:all`);
    startRow(kb);
    kb.text(lang === "bn" ? "⬅️ তারিখ" : "⬅️ Dates", `tk:${mKey}`);

    await showScreen(ctx, lines.join("\n"), kb);
  }));

  // Step 3: branch + date -> show list with one seat button per show
  bot.callbackQuery(/^tkb:([^:]+):(\d{8}):([^:]+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const [, mKey, ymd, vKey] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const lang = user.lang;
    const [movie, venue] = await Promise.all([resolveMovieByKey(mKey), resolveVenueByKey(vKey)]);
    if (!movie || !venue) return;

    const date = isoOfYmd(ymd);
    const { shows } = await loadSellingShows(movie.id);
    const list = shows
      .filter((s) => s.date === date && s.venueId === venue.id)
      .sort((a, b) => toHHMM(a.time).localeCompare(toHHMM(b.time)));

    const lines = [
      `🎬 <b>${escapeHtml(getLocalizedText(movie.title, lang))}</b>`,
      `🏢 <b>${escapeHtml(getVenueName(venue, lang))}</b>`,
      `📅 ${escapeHtml(formatDateLabel(date, lang))}`,
      "",
    ];
    if (!list.length) {
      lines.push(lang === "bn" ? "এই ব্রাঞ্চে এই দিনে আর শো নেই।" : "No shows left here for this day.");
    }
    for (const s of list) {
      const price = formatShowPriceRange(s);
      const seat = formatSeatBadge(s.availableSeats, s.totalSeats, lang);
      lines.push(
        `🕒 <b>${escapeHtml(formatTime12h(s.time))}</b>` +
          (price ? ` • ${escapeHtml(price)}` : "") +
          (seat ? ` • ${seat}` : "")
      );
    }

    const kb = new InlineKeyboard();
    if (config.seatUrlTemplate && list.length) {
      addGrid(
        kb,
        list.slice(0, 8).map((s) => ({
          text: `🎟️ ${formatTime12h(s.time)}`,
          url: config.seatUrlTemplate.replace("{id}", s.id),
        })),
        2
      );
      startRow(kb);
    }
    kb.text(lang === "bn" ? "🔔 এই দিন ও ব্রাঞ্চে অ্যালার্ট" : "🔔 Alert for this day & branch", `ad:${mKey}:${ymd}:${vKey}`);
    startRow(kb);
    kb.url(lang === "bn" ? "🎟️ টিকিট কাটুন" : "🎟️ Book Tickets", config.publicSiteUrl);
    startRow(kb);
    kb.text(lang === "bn" ? "⬅️ তারিখ" : "⬅️ Dates", `tkd:${mKey}:${ymd}`);

    await showScreen(ctx, lines.join("\n"), kb);
  }));

  // Callback: Browse a branch's live shows & set preferred branch
  bot.callbackQuery(/^br:(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const vKey = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const venue = await resolveVenueByKey(vKey);
    if (!venue) return;

    const [movies, parsed] = await Promise.all([
      getActiveMovies(),
      getBranchShows(venue.slug).catch(() => ({ shows: [], halls: [] })),
    ]);
    const moviesById = new Map(movies.map((m) => [m.id, m]));
    const venueName = getVenueName(venue, user.lang);
    const addr = getLocalizedText(venue.address, user.lang);

    const sellingShows = (parsed.shows || []).filter(isShowSelling);
    const groupedByMovie = new Map();
    for (const s of sellingShows) {
      if (!groupedByMovie.has(s.movieId)) groupedByMovie.set(s.movieId, []);
      groupedByMovie.get(s.movieId).push(s);
    }

    const lines = [`🏢 <b>${escapeHtml(venueName)}</b>`];
    if (addr) lines.push(`📍 <i>${escapeHtml(addr)}</i>`);
    lines.push("");

    const kb = new InlineKeyboard();
    const isFav = user.preferredVenueId === venue.id;
    kb.text(
      isFav
        ? user.lang === "bn"
          ? "⭐ পছন্দের ব্রাঞ্চ হিসেবে সেট আছে"
          : "⭐ Favorite Branch"
        : user.lang === "bn"
          ? "⭐ পছন্দের ব্রাঞ্চ সেট করুন"
          : "⭐ Set as Favorite Branch",
      `pb:${venueKey(venue)}`
    ).row();

    if (groupedByMovie.size === 0) {
      lines.push(
        user.lang === "bn"
          ? "😔 এই ব্রাঞ্চে এই মুহূর্তে কোনো সক্রিয় শোটাইম পাওয়া যায়নি।"
          : "😔 No live selling showtimes found at this branch right now."
      );
    } else {
      lines.push(
        user.lang === "bn"
          ? `🎬 <b>টিকিট চলছে (${groupedByMovie.size}টি মুভি):</b>`
          : `🎬 <b>Tickets Selling (${groupedByMovie.size} movies):</b>`
      );

      for (const [mId, mShows] of groupedByMovie.entries()) {
        const movie = moviesById.get(mId);
        const title = movie
          ? getLocalizedText(movie.title, user.lang)
          : "Movie";
        const sorted = [...mShows].sort((a, b) =>
          `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)
        );
        const first = sorted[0];
        const price = formatShowPriceRange(first);
        const seat = formatSeatBadge(first.availableSeats, first.totalSeats, user.lang);
        lines.push(
          `\n• <b>${escapeHtml(title)}</b> (${sorted.length} ${user.lang === "bn" ? "শো" : "shows"})\n  📅 ${escapeHtml(first.date)} 🕒 ${escapeHtml(formatTime12h(first.time))}${price ? ` • ${escapeHtml(price)}` : ""}${seat ? ` • ${seat}` : ""}`
        );
        if (movie) {
          kb.text(
            `🕒 ${title.slice(0, 26)}`,
            `st:${movieKey(movie)}:${venueKey(venue)}`
          ).row();
        }
      }
    }

    kb.url(
      user.lang === "bn" ? "🎟️ টিকিট কাটুন" : "🎟️ Book Tickets",
      config.publicSiteUrl
    );

    kb.row().text(user.lang === "bn" ? "⬅️ সব ব্রাঞ্চ" : "⬅️ All Branches", "blist");
    await showScreen(ctx, lines.join("\n"), kb);
  }));

  // Callback: Set preferred branch
  bot.callbackQuery(/^pb:(.+)$/, safeHandler(async (ctx) => {
    const vKey = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const venue = await resolveVenueByKey(vKey);
    if (!venue) return safeAnswerCallbackQuery(ctx);

    const name = getVenueName(venue, user.lang);
    await storage.setPreferredVenue(ctx.chat.id, venue.id, name);
    await safeAnswerCallbackQuery(ctx, {
      text:
        user.lang === "bn"
          ? `⭐ "${name}" আপনার পছন্দের ব্রাঞ্চ হিসেবে সেট হয়েছে!`
          : `⭐ "${name}" saved as your favorite branch!`,
      show_alert: true,
    });
  }));

  // Callback: Filter selection
  bot.callbackQuery(/^filter:(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const listKey = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const movies = await getFilteredMovies(listKey);
    await renderMovieCard(ctx, storage, {
      listKey,
      movies,
      index: 0,
      lang: user.lang,
    });
  }));

  // Callback: Pagination
  bot.callbackQuery(/^page:([^:]+):(-?\d+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const listKey = ctx.match[1];
    const nextIndex = Number(ctx.match[2]);
    const user = await storage.ensureUser(ctx.chat.id);
    const movies = await getFilteredMovies(listKey);

    try {
      await ctx.deleteMessage();
    } catch {
      // Ignore if message is too old
    }
    await renderMovieCard(ctx, storage, {
      listKey,
      movies,
      index: nextIndex,
      lang: user.lang,
    });
  }));

  // Callback: Movie details (supports both `mv:<id12>` and legacy `movie:<slug>`)
  bot.callbackQuery(/^(?:mv|movie):(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const key = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const matched = await resolveMovieByKey(key);
    const slug = matched?.slug || key;

    const [detail, meta, alert] = await Promise.all([
      getMovieDetail(slug).catch(() => matched),
      getCatalogMeta(),
      storage.hasAlert(ctx.chat.id, slug),
    ]);

    if (!detail) {
      await ctx.reply(
        user.lang === "bn"
          ? "দুঃখিত, এই মুভির বিস্তারিত তথ্য এখন পাওয়া যাচ্ছে না।"
          : "Sorry, detailed info for this movie is currently unavailable."
      );
      return;
    }

    const mKey = movieKey(detail);
    const text = formatMovieDetailCard(
      detail,
      meta,
      user.lang,
      config.publicBrandName
    );
    const trailerUrl = getTrailerUrl(detail);

    const kb = new InlineKeyboard();
    kb.text(
      user.lang === "bn" ? "🎟️ টিকিট" : "🎟️ Tickets",
      `tk:${mKey}`
    );
    kb.text(
      alert
        ? user.lang === "bn"
          ? "🔕 অ্যালার্ট এডিট/বাতিল"
          : "🔕 Edit/Remove Alert"
        : user.lang === "bn"
          ? "🔔 টিকিট অ্যালার্ট"
          : "🔔 Ticket Alert",
      `am:${mKey}`
    );

    kb.row();
    if (trailerUrl) {
      kb.url(user.lang === "bn" ? "▶️ ট্রেলার" : "▶️ Trailer", trailerUrl);
    }
    kb.url(
      user.lang === "bn" ? "🎟️ টিকিট কাটুন" : "🎟️ Book Tickets",
      config.publicSiteUrl
    );

    const image = detail.posterUrl || detail.backdropUrl || detail.bannerUrl;
    await sendPhotoOrText(ctx, image, text, kb);
  }));

  // Callback: Movie showtimes menu
  bot.callbackQuery(/^stm:(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const mKey = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const movie = await resolveMovieByKey(mKey);
    if (!movie) return;

    const venues = await getVenues();
    if (!venues.length) {
      await ctx.reply(
        user.lang === "bn"
          ? "ব্রাঞ্চের তথ্য এখন পাওয়া যাচ্ছে না।"
          : "Branch info is currently unavailable."
      );
      return;
    }

    if (user.preferredVenueId) {
      const pref = venues.find((v) => v.id === user.preferredVenueId);
      if (pref) {
        await renderMovieShowtimes(ctx, storage, movie, pref, user);
        return;
      }
    }

    const branchData = await getAllBranchesShows().catch(() => ({ shows: [] }));
    const sellingVenues = new Set(
      (branchData.shows || [])
        .filter((s) => s.movieId === movie.id && isShowSelling(s))
        .map((s) => s.venueId)
    );

    const kb = new InlineKeyboard();
    venues.forEach((v, idx) => {
      const dot = sellingVenues.has(v.id) ? "🟢 " : "🏢 ";
      kb.text(`${dot}${getVenueName(v, user.lang)}`, `st:${movieKey(movie)}:${venueKey(v)}`);
      if (idx % 2 === 1) kb.row();
    });

    const title = escapeHtml(getLocalizedText(movie.title, user.lang));
    const msg =
      user.lang === "bn"
        ? `🕒 <b>${title}</b> — কোন ব্রাঞ্চের শোটাইম দেখবেন?\n<i>(🟢 = টিকিট বিক্রি চলছে)</i>`
        : `🕒 <b>${title}</b> — Pick a branch for live showtimes:\n<i>(🟢 = Tickets selling now)</i>`;

    await ctx.reply(msg, { parse_mode: "HTML", reply_markup: kb });
  }));

  // Callback: Showtimes for specific movie + branch
  bot.callbackQuery(/^st:([^:]+):(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const [, mKey, vKey] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const [movie, venue] = await Promise.all([
      resolveMovieByKey(mKey),
      resolveVenueByKey(vKey),
    ]);
    if (!movie || !venue) return;
    await renderMovieShowtimes(ctx, storage, movie, venue, user);
  }));

  // Callback: Open alert setup menu
  bot.callbackQuery(/^am:(.+)$/, safeHandler(async (ctx) => {
    await safeAnswerCallbackQuery(ctx);
    const mKey = ctx.match[1];
    const user = await storage.ensureUser(ctx.chat.id);
    const movie = await resolveMovieByKey(mKey);
    if (!movie) return;
    await renderAlertSetupMenu(ctx, storage, movie, user);
  }));

  // Callback: Save branch-targeted alert `al:<movieKey>:<venueKey|all>:<0|1>`
  bot.callbackQuery(/^al:([^:]+):([^:]+):([01])$/, safeHandler(async (ctx) => {
    const [, mKey, vKey, modeFlag] = ctx.match;
    const user = await storage.ensureUser(ctx.chat.id);
    const movie = await resolveMovieByKey(mKey);
    if (!movie) return safeAnswerCallbackQuery(ctx);

    let targetVenueId = null;
    let targetVenueName = "";
    if (vKey !== "all") {
      const venue = await resolveVenueByKey(vKey);
      if (venue) {
        targetVenueId = venue.id;
        targetVenueName = getVenueName(venue, user.lang);
      }
    }

    const title = getLocalizedText(movie.title, user.lang);
    const alertMode = modeFlag === "1" ? "new_shows" : "ticket_drop";

    const refusal = await capacityRefusal(
      storage,
      ctx.chat.id,
      { slug: movie.slug, targetDate: null, targetVenueId },
      user.lang
    );
    if (refusal) {
      return safeAnswerCallbackQuery(ctx, { text: refusal, show_alert: true });
    }

    await storage.upsertAlert(ctx.chat.id, {
      slug: movie.slug,
      movieId: movie.id,
      movieTitle: title,
      targetDate: null,
      targetVenueId,
      targetVenueName,
      alertMode,
    });

    const scopeLabel =
      targetVenueName || (user.lang === "bn" ? "সব ব্রাঞ্চ" : "All Branches");

    await safeAnswerCallbackQuery(ctx, {
      text:
        user.lang === "bn"
          ? `🔔 "${title}" (${scopeLabel}) অ্যালার্ট সেট হয়েছে!`
          : `🔔 Alert set for "${title}" (${scopeLabel})!`,
      show_alert: true,
    });
    // Redraw the menu so its "current alerts" list shows the change.
    await renderAlertSetupMenu(ctx, storage, movie, user);
  }));

  // Callback: Remove alert
  bot.callbackQuery(/^unalert:(.+)$/, safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const removed = await storage.removeAlert(ctx.match[1], ctx.chat.id);
    await safeAnswerCallbackQuery(ctx, {
      text: removed
        ? user.lang === "bn" ? "অ্যালার্ট মুছে ফেলা হয়েছে।" : "Alert removed."
        : user.lang === "bn" ? "এই অ্যালার্টটি আর পাওয়া যায়নি।" : "This alert no longer exists.",
    });
    await handleMyAlerts(ctx);
  }));

  // Callback: Toggle global new-movie alert
  bot.callbackQuery("toggle_global_new", safeHandler(async (ctx) => {
    const user = await storage.ensureUser(ctx.chat.id);
    const enabled = await storage.toggleNewMovieAlerts(ctx.chat.id);
    await safeAnswerCallbackQuery(ctx, {
      text: enabled
        ? user.lang === "bn"
          ? "✅ নতুন মুভি যুক্ত হলে আপনাকে জানানো হবে!"
          : "✅ You will be alerted when new movies are added!"
        : user.lang === "bn"
          ? "🔕 নতুন মুভি অ্যালার্ট বন্ধ করা হয়েছে।"
          : "🔕 New movie alerts turned off.",
    });
    await handleMyAlerts(ctx);
  }));

  bot.callbackQuery("noop", async (ctx) => safeAnswerCallbackQuery(ctx));

  // Inline query search (@starcineplexbdbot <query>)
  bot.on("inline_query", async (ctx) => {
    try {
      const q = ctx.inlineQuery.query.trim();
      const inlineUser = await storage.getUser(ctx.from.id).catch(() => null);
      const lang = inlineUser?.lang === "en" ? "en" : "bn";
      const movies = await getActiveMovies().catch(() => []);
      const matched = q ? searchMovies(movies, q) : movies.slice(0, 10);
      const meta = await getCatalogMeta().catch(() => ({
        genresMap: new Map(),
        languagesMap: new Map(),
        languageDisplay: null,
      }));

      const results = matched.slice(0, 10).map((m) => ({
        type: "article",
        id: m.slug,
        title: getLocalizedText(m.title, lang),
        description: `${m.isNowShowing ? (lang === "bn" ? "এখন চলছে" : "Now Showing") : (lang === "bn" ? "আসছে শীঘ্রই" : "Upcoming")} • ${m.localReleaseDate || ""}`,
        thumbnail_url: m.posterUrl || undefined,
        input_message_content: {
          message_text: formatMovieSummaryCard(
            m,
            meta,
            lang,
            config.publicBrandName
          ),
          parse_mode: "HTML",
        },
        reply_markup: new InlineKeyboard().url(
          `🎟️ ${config.publicBrandName}`,
          config.publicSiteUrl
        ),
      }));

      await ctx.answerInlineQuery(results, { cache_time: 120 });
    } catch (err) {
      console.error("[bot] Inline query failed:", err?.message || err);
      try {
        await ctx.answerInlineQuery([], { cache_time: 30 });
      } catch {
        // swallow
      }
    }
  });

  // Free-text message -> smart movie search
  bot.on("message:text", safeHandler(async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;
    await runSearch(ctx, text);
  }));

  registerDatePicker(bot, storage, {
    resolveMovieByKey,
    resolveVenueByKey,
    getAllBranchesShows,
    showScreen,
  });
  
  bot.catch((err) => {
    if (err?.error?.error_code === 403) return; // user blocked the bot
    console.error("[bot] Unhandled error:", err?.error?.message || err.message);
  });

  return bot;
}
