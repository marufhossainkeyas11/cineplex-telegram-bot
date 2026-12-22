import { InlineKeyboard } from "grammy";
import { getActiveMovies, getAllBranchesShows, getVenues } from "./api.js";
import { config } from "./config.js";
import { todayDhaka } from "./dateAlerts.js";
import {
  diffMovies,
  evaluateZeroMissAlerts,
  formatAlertNotification,
  formatTicketDropAlertWithShows,
  getDaysUntilRelease,
  isShowSelling,
  formatTime12h,
} from "./core.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let isChecking = false;

function shortMovieKey(movie) {
  return String(movie?.id || movie?.slug || "").slice(0, 12);
}

export async function sendAlertSafe(bot, storage, chatId, movie, text, uiLang, { showShowtimesBtn = true, seatShows = [] } = {}) {
  // Book button full-width first, then one button per fresh show that opens its seat page.
  const kb = new InlineKeyboard();
  kb.url(
    uiLang === "bn" ? "🎟️ এখনই টিকিট কাটুন" : "🎟️ Book Tickets Now",
    config.publicSiteUrl
  ).row();
  const seats = seatShows.filter((s) => s?.id && s?.date && s?.time).slice(0, 4);
  if (config.seatUrlTemplate && seats.length) {
    seats.forEach((s, idx) => {
      kb.url(
        `🎟️ ${formatTime12h(s.time)} · ${String(s.date).slice(5)}`,
        config.seatUrlTemplate.replace("{id}", s.id)
      );
      if (idx % 2 === 1) kb.row();
    });
    kb.row();
  }
  if (showShowtimesBtn && movie?.id) {
    kb.text(
      uiLang === "bn" ? "🕒 শোটাইম ও সিট" : "🕒 Showtimes & Seats",
      `stm:${shortMovieKey(movie)}`
    );
  }

  try {
    if (movie?.posterUrl) {
      try {
        await bot.api.sendPhoto(chatId, movie.posterUrl, {
          caption: text,
          parse_mode: "HTML",
          reply_markup: kb,
        });
        return true;
      } catch {
        // Fallback to text if Telegram cannot fetch poster
      }
    }

    await bot.api.sendMessage(chatId, text, {
      parse_mode: "HTML",
      reply_markup: kb,
    });
    return true;
  } catch (err) {
    const code = err?.error_code;
    if (code === 403 || code === 400) {
      await storage.removeAllForUser(chatId).catch(() => {});
    } else {
      console.error(`[monitor] Failed to alert ${chatId}:`, err?.message || err);
    }
    return false;
  }
}

export async function runCatalogCheck(bot, storage) {
  if (isChecking) {
    return { skipped: true, reason: "check_already_running" };
  }

  isChecking = true;
  const summary = {
    checkedAt: new Date().toISOString(),
    moviesCount: 0,
    venuesScraped: 0,
    venuesFailed: 0,
    totalShows: 0,
    sellingShows: 0,
    ticketAlertsSent: 0,
    catalogUpdatesSent: 0,
    remindersSent: 0,
  };

  try {
    // 1. Fetch live catalog AND scrape all 9 branches' RSC showtimes in parallel
    const [currentMovies, branchData, prevSnapshots, storedAlerts] = await Promise.all([
      getActiveMovies({ forceRefresh: true }),
      getAllBranchesShows({ forceRefresh: true }),
      storage.getSnapshotsMap(),
      storage.getAllAlerts(),
    ]);

    summary.moviesCount = currentMovies.length;
    summary.venuesScraped = branchData.venuesScraped;
    summary.venuesFailed = branchData.venuesFailed;
    summary.totalShows = branchData.shows.length;
    summary.sellingShows = branchData.shows.filter(isShowSelling).length;

    // Dated alerts whose date has passed can never fire again: drop them first
    const today = todayDhaka();
    const allAlerts = [];
    for (const alert of storedAlerts) {
      if (alert.targetDate && alert.targetDate < today) {
        await storage.removeAlertById(alert.id).catch(() => {});
        continue;
      }
      allAlerts.push(alert);
    }

    // 2. TICKET DROP EVALUATION (one path for movie-wide, branch and dated alerts)
    // When the Cloudflare Worker owns ticket matching, Render skips this path to avoid double sends.
    const dispatches = process.env.TICKET_ALERTS_ON_WORKER === "1" ? [] : evaluateZeroMissAlerts({
      alerts: allAlerts,
      currentMovies,
      currentShows: branchData.shows,
      prevSnapshotsMap: prevSnapshots,
    });

    for (const dispatch of dispatches) {
      const { alert, movie, newShowIds, shouldRemoveAfterSend } = dispatch;
      const text = formatTicketDropAlertWithShows(
        dispatch,
        branchData.venuesMap,
        branchData.hallsMap,
        alert.lang,
        config.publicBrandName
      );

      const sent = await sendAlertSafe(
        bot,
        storage,
        alert.chatId,
        movie,
        text,
        alert.lang,
        { showShowtimesBtn: true, seatShows: dispatch.freshShows }
      );


      // Guaranteed at-least-once delivery: only mark/remove AFTER confirmed send!
      if (sent) {
        summary.ticketAlertsSent += 1;
        if (shouldRemoveAfterSend) {
          await storage.removeAlertById(alert.id).catch(() => {});
        } else {
          await storage.markAlertNotified(alert.id, newShowIds).catch(() => {});
        }
      }
      await sleep(50);
    }

    // 3. Catalog-level secondary events (Release date changes, New formats, New movies)
    const catalogEvents = diffMovies(prevSnapshots, currentMovies);
    await storage.saveSnapshots(currentMovies);

    for (const event of catalogEvents) {
      if (
        event.type === "RELEASE_DATE_CHANGED" ||
        event.type === "NEW_FORMATS_ADDED"
      ) {
        const subscribers = await storage.getSubscribersForMovie(event.slug);
        for (const sub of subscribers) {
          const text = formatAlertNotification(
            event,
            sub.lang,
            config.publicBrandName
          );
          const sent = await sendAlertSafe(
            bot,
            storage,
            sub.chatId,
            event.movie,
            text,
            sub.lang,
            { showShowtimesBtn: false }
          );
          if (sent) summary.catalogUpdatesSent += 1;
          await sleep(50);
        }
      } else if (
        event.type === "NEW_NOW_SHOWING" ||
        event.type === "NEW_UPCOMING"
      ) {
        const globalSubs = await storage.getNewMovieSubscribers();
        for (const sub of globalSubs) {
          const text = formatAlertNotification(
            event,
            sub.lang,
            config.publicBrandName
          );
          const sent = await sendAlertSafe(
            bot,
            storage,
            sub.chatId,
            event.movie,
            text,
            sub.lang,
            { showShowtimesBtn: event.type === "NEW_NOW_SHOWING" }
          );
          if (sent) summary.catalogUpdatesSent += 1;
          await sleep(50);
        }
      }
    }

    // 4. 1-day-before release reminder
    for (const movie of currentMovies) {
      if (!movie.isUpcoming) continue;
      const daysLeft = getDaysUntilRelease(
        movie.localReleaseDate || movie.releaseDate
      );
      if (daysLeft !== 1) continue;

      const subscribers = await storage.getSubscribersForMovie(movie.slug);
      for (const sub of subscribers) {
        if (sub.remindedBeforeRelease) continue;
        const text = formatAlertNotification(
          { type: "RELEASE_TOMORROW", slug: movie.slug, movie },
          sub.lang,
          config.publicBrandName
        );
        const sent = await sendAlertSafe(
          bot,
          storage,
          sub.chatId,
          movie,
          text,
          sub.lang,
          { showShowtimesBtn: false }
        );
        if (sent) {
          summary.remindersSent += 1;
          await storage.markRemindedBeforeRelease(sub.chatId, movie.slug);
        }
        await sleep(50);
      }
    }

    return summary;
  } finally {
    isChecking = false;
  }
}

// Called by the Worker when one of its KV entries matches live selling shows.
// Re-checks the alert still exists in the DB, formats and sends, then updates the DB.
export async function notifyFromWorker(bot, storage, { alertId, chatId, showIds = [], shows = [] }) {
  const alert = await storage.getAlertById(alertId, chatId);
  if (!alert) return { ok: true, removed: true };

  const [movies, venues] = await Promise.all([getActiveMovies(), getVenues()]);
  const movie = movies.find((m) => m.id === alert.movieId || m.slug === alert.slug);
  if (!movie) return { ok: false, removed: false, reason: "movie not found" };

  const venuesMap = new Map(venues.map((v) => [v.id, v]));
  const hallsMap = new Map();
  for (const v of venues) {
    for (const h of Array.isArray(v.halls) ? v.halls : []) {
      if (h?.id) hallsMap.set(h.id, h);
    }
  }

  const dispatch = {
    alert,
    movie,
    freshShows: shows,
    newShowIds: showIds,
    reason: alert.ticketNotified ? "NEW_SHOWS_DROPPED" : "LIVE_TICKETS_DROPPED",
    // Same rule as core.js: ticket_drop alerts finish after one send, new_shows alerts stay.
    shouldRemoveAfterSend: alert.alertMode !== "new_shows",
  };
  const text = formatTicketDropAlertWithShows(
    dispatch,
    venuesMap,
    hallsMap,
    alert.lang,
    config.publicBrandName
  );

  const sent = await sendAlertSafe(bot, storage, chatId, movie, text, alert.lang, {
    showShowtimesBtn: true,
    seatShows: dispatch.freshShows,
  });
  if (!sent) return { ok: false, removed: false, reason: "send failed" };

  if (dispatch.shouldRemoveAfterSend) {
    await storage.removeAlertById(alert.id).catch(() => {});
  } else {
    await storage.markAlertNotified(alert.id, showIds).catch(() => {});
  }
  return { ok: true, removed: dispatch.shouldRemoveAfterSend };
}
