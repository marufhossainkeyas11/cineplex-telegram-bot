// storage.js
// One alert model for both stores:
//   alert = movie + optional branch + optional date + mode
//   targetDate null  -> "tickets for this movie at this branch (any date)"
//   targetDate "YYYY-MM-DD" -> "tickets for this movie on that date only"
// Both the JSON fallback and PostgreSQL expose the same method names and shapes.

import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

// ============================================================================
// JSON file store (fallback when DATABASE_URL is empty)
// ============================================================================

class JsonFileStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.data = {
      users: {},
      alerts: {}, // id -> alert
      snapshots: {}, // slug -> catalog snapshot
      broadcasts: {}, // id -> pending broadcast payload
      jobs: {}, // id -> running/finished broadcast job with per-recipient deliveries
    };
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      this.data = {
        users: parsed.users || {},
        alerts: this.#migrateAlerts(parsed),
        snapshots: parsed.snapshots || {},
        broadcasts: parsed.broadcasts || {},
        jobs: parsed.jobs || {},
      };
      await this.#persist();
    } catch {
      await this.#persist();
    }
  }

  // Old layouts: alerts keyed "chatId:slug" (no id) + separate dateAlerts map.
  // Converts both into the unified id-keyed alerts map.
  #migrateAlerts(parsed) {
    const out = {};
    for (const [key, a] of Object.entries(parsed.alerts || {})) {
      if (a && a.id) {
        out[a.id] = a;
      } else if (a) {
        const id = randomUUID();
        out[id] = {
          ...a,
          id,
          chatId: String(a.chatId ?? key.split(":")[0]),
          targetDate: null,
          targetVenueId: a.targetVenueId || null,
        };
      }
    }
    for (const a of Object.values(parsed.dateAlerts || {})) {
      if (!a) continue;
      out[a.id] = {
        id: a.id,
        chatId: String(a.chatId),
        slug: a.slug,
        movieId: a.movieId || "",
        movieTitle: a.movieTitle || "",
        targetDate: a.targetDate,
        targetVenueId: a.targetVenueId || null,
        targetVenueName: a.targetVenueName || "",
        alertMode: "ticket_drop",
        notifiedShowIds: a.notifiedShowIds || [],
        ticketNotified: false,
        remindedBeforeRelease: false,
        createdAt: a.createdAt || new Date().toISOString(),
      };
    }
    return out;
  }

  async #persist() {
    const tmp = `${this.filePath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf8");
    await fs.rename(tmp, this.filePath);
  }

  // ---------- pending broadcasts ----------

  async savePendingBroadcast(id, payload) {
    this.data.broadcasts[id] = { ...payload, createdAt: new Date().toISOString() };
    await this.#persist();
  }

  async getPendingBroadcast(id) {
    return this.data.broadcasts[id] || null;
  }

  async deletePendingBroadcast(id) {
    if (this.data.broadcasts[id]) {
      delete this.data.broadcasts[id];
      await this.#persist();
    }
  }

  // ---------- broadcast jobs (resumable, per-recipient delivery state) ----------

  async createBroadcastJob(id, { bnText, enText, ownerChatId, progressMessageId, recipients }) {
    if (this.data.jobs[id]) return false;
    const deliveries = {};
    for (const r of recipients) {
      deliveries[String(r.chatId)] = { lang: r.lang === "en" ? "en" : "bn", status: "pending" };
    }
    this.data.jobs[id] = {
      id,
      bnText,
      enText,
      ownerChatId: String(ownerChatId),
      progressMessageId: progressMessageId ?? null,
      status: "running",
      createdAt: new Date().toISOString(),
      deliveries,
    };
    await this.#persist();
    return true;
  }

  async getBroadcastJob(id) {
    const j = this.data.jobs[id];
    return j ? { ...j } : null;
  }

  async getPendingDeliveries(id) {
    const j = this.data.jobs[id];
    if (!j) return [];
    return Object.entries(j.deliveries)
      .filter(([, d]) => d.status === "pending")
      .map(([chatId, d]) => ({ chatId, lang: d.lang }));
  }

  async markDelivery(id, chatId, status) {
    const j = this.data.jobs[id];
    if (!j || !j.deliveries[String(chatId)]) return;
    j.deliveries[String(chatId)].status = status;
    await this.#persist();
  }

  async getDeliveryCounts(id) {
    const j = this.data.jobs[id];
    const c = { total: 0, sent: 0, blocked: 0, failed: 0, pending: 0 };
    if (!j) return c;
    for (const d of Object.values(j.deliveries)) {
      c.total += 1;
      c[d.status] = (c[d.status] || 0) + 1;
    }
    return c;
  }

  async finishBroadcastJob(id) {
    if (!this.data.jobs[id]) return;
    this.data.jobs[id].status = "done";
    await this.#persist();
  }

  async listRunningBroadcastJobs() {
    return Object.values(this.data.jobs)
      .filter((j) => j.status === "running")
      .map((j) => ({ ...j }));
  }

  // ---------- users ----------

  async ensureUser(chatId, profile = {}) {
    const key = String(chatId);
    if (!this.data.users[key]) {
      this.data.users[key] = {
        chatId: key,
        lang: "bn",
        notifyNewMovies: false,
        preferredVenueId: null,
        preferredVenueName: "",
        firstName: "",
        username: "",
        createdAt: new Date().toISOString(),
      };
    }
    const u = this.data.users[key];
    if (profile.firstName) u.firstName = profile.firstName;
    if (profile.username) u.username = profile.username;
    await this.#persist();
    return u;
  }

  async getUser(chatId) {
    const u = this.data.users[String(chatId)];
    if (!u) {
      return {
        chatId: String(chatId),
        lang: "bn",
        notifyNewMovies: false,
        preferredVenueId: null,
        preferredVenueName: "",
      };
    }
    return { preferredVenueId: null, preferredVenueName: "", ...u };
  }

  async setUserLang(chatId, lang) {
    const user = await this.ensureUser(chatId);
    user.lang = lang === "en" ? "en" : "bn";
    await this.#persist();
    return user;
  }

  async setPreferredVenue(chatId, venueId, venueName = "") {
    const user = await this.ensureUser(chatId);
    user.preferredVenueId = venueId || null;
    user.preferredVenueName = venueName || "";
    await this.#persist();
    return user;
  }

  async toggleNewMovieAlerts(chatId) {
    const user = await this.ensureUser(chatId);
    user.notifyNewMovies = !user.notifyNewMovies;
    await this.#persist();
    return user.notifyNewMovies;
  }

  async getNewMovieSubscribers() {
    return Object.values(this.data.users).filter((u) => u.notifyNewMovies);
  }

  async getAllUserChatIds() {
    return Object.values(this.data.users).map((u) => u.chatId);
  }

  async getAllUsersWithLang() {
    return Object.values(this.data.users).map((u) => ({
      chatId: u.chatId,
      lang: u.lang === "en" ? "en" : "bn",
    }));
  }

  // ---------- alerts (movie-wide, branch, and per-date share one model) ----------

  #withLang(a) {
    return { ...a, lang: this.data.users[a.chatId]?.lang || "bn" };
  }

  async hasAlert(chatId, slug) {
    const cid = String(chatId);
    return Object.values(this.data.alerts).some((a) => a.chatId === cid && a.slug === slug);
  }

  async listMovieAlerts(chatId, slug) {
    const cid = String(chatId);
    return Object.values(this.data.alerts).filter((a) => a.chatId === cid && a.slug === slug);
  }

  async getAlertById(id, chatId) {
    const a = this.data.alerts[id];
    if (!a || a.chatId !== String(chatId)) return null;
    return this.#withLang(a);
  }

  async upsertAlert(
    chatId,
    {
      slug,
      movieId = "",
      movieTitle = "",
      targetDate = null,
      targetVenueId = null,
      targetVenueName = "",
      alertMode = "ticket_drop",
    }
  ) {
    await this.ensureUser(chatId);
    const cid = String(chatId);
    const date = targetDate || null;
    const venueId = targetVenueId || null;
    const mode = alertMode === "new_shows" ? "new_shows" : "ticket_drop";

    const existing = Object.values(this.data.alerts).find(
      (a) =>
        a.chatId === cid &&
        a.slug === slug &&
        (a.targetDate || null) === date &&
        (a.targetVenueId || null) === venueId
    );

    if (existing) {
      existing.movieId = movieId || existing.movieId;
      existing.movieTitle = movieTitle || existing.movieTitle;
      existing.targetVenueName = targetVenueName || "";
      existing.alertMode = mode;
      await this.#persist();
      return { ...existing };
    }

    const id = randomUUID();
    const rec = {
      id,
      chatId: cid,
      slug,
      movieId: movieId || "",
      movieTitle: movieTitle || "",
      targetDate: date,
      targetVenueId: venueId,
      targetVenueName: targetVenueName || "",
      alertMode: mode,
      notifiedShowIds: [],
      ticketNotified: false,
      remindedBeforeRelease: false,
      createdAt: new Date().toISOString(),
    };
    this.data.alerts[id] = rec;
    await this.#persist();
    return { ...rec };
  }

  async countAlerts(chatId) {
    const cid = String(chatId);
    return Object.values(this.data.alerts).filter((a) => a.chatId === cid).length;
  }

  async removeAlert(id, chatId) {
    const a = this.data.alerts[id];
    if (!a || a.chatId !== String(chatId)) return false;
    delete this.data.alerts[id];
    await this.#persist();
    return true;
  }

  async removeAlertById(id) {
    if (this.data.alerts[id]) {
      delete this.data.alerts[id];
      await this.#persist();
    }
  }

  async removeAllForUser(chatId) {
    const cid = String(chatId);
    for (const [id, a] of Object.entries(this.data.alerts)) {
      if (a.chatId === cid) delete this.data.alerts[id];
    }
    if (this.data.users[cid]) this.data.users[cid].notifyNewMovies = false;
    await this.#persist();
  }

  // Undated alerts first, then dated ones by date
  async getUserAlerts(chatId) {
    const cid = String(chatId);
    return Object.values(this.data.alerts)
      .filter((a) => a.chatId === cid)
      .sort((a, b) => {
        if (!a.targetDate && b.targetDate) return -1;
        if (a.targetDate && !b.targetDate) return 1;
        if (a.targetDate && b.targetDate && a.targetDate !== b.targetDate) {
          return a.targetDate.localeCompare(b.targetDate);
        }
        return (a.createdAt || "").localeCompare(b.createdAt || "");
      });
  }

  async getAllAlerts() {
    return Object.values(this.data.alerts).map((a) => this.#withLang(a));
  }

  // One undated alert per user for a movie (used for release-date changes and reminders)
  async getSubscribersForMovie(slug) {
    const seen = new Set();
    const out = [];
    for (const a of Object.values(this.data.alerts)) {
      if (a.slug !== slug || a.targetDate || seen.has(a.chatId)) continue;
      seen.add(a.chatId);
      out.push(this.#withLang(a));
    }
    return out;
  }

  async markAlertNotified(id, newShowIds = []) {
    const item = this.data.alerts[id];
    if (!item) return;
    const merged = Array.from(new Set([...(item.notifiedShowIds || []), ...newShowIds]));
    item.notifiedShowIds = merged.slice(-200);
    item.ticketNotified = true;
    await this.#persist();
  }

  async markRemindedBeforeRelease(chatId, slug) {
    const cid = String(chatId);
    let changed = false;
    for (const a of Object.values(this.data.alerts)) {
      if (a.chatId === cid && a.slug === slug) {
        a.remindedBeforeRelease = true;
        changed = true;
      }
    }
    if (changed) await this.#persist();
  }

  // ---------- catalog snapshots ----------

  async getSnapshotsMap() {
    return new Map(Object.entries(this.data.snapshots));
  }

  async saveSnapshots(movies) {
    const now = new Date().toISOString();
    for (const m of movies) {
      this.data.snapshots[m.slug] = {
        slug: m.slug,
        movieId: m.id || "",
        titleEn: m.title?.en || "",
        titleBn: m.title?.bn || "",
        isNowShowing: Boolean(m.isNowShowing),
        isUpcoming: Boolean(m.isUpcoming),
        localReleaseDate: m.localReleaseDate || m.releaseDate || "",
        formats: Array.isArray(m.formats) ? m.formats : [],
        updatedAt: now,
      };
    }
    await this.#persist();
  }

  // ---------- admin ----------

  async getAdminOverview() {
    const users = Object.values(this.data.users);
    const alerts = Object.values(this.data.alerts);

    const alertsByMovie = new Map();
    for (const a of alerts) {
      const key = a.movieTitle || a.slug;
      alertsByMovie.set(key, (alertsByMovie.get(key) || 0) + 1);
    }

    const topMovies = [...alertsByMovie.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([title, count]) => ({ title, count }));

    const userList = users
      .map((u) => ({
        chatId: u.chatId,
        firstName: u.firstName || "",
        username: u.username || "",
        lang: u.lang,
        notifyNewMovies: u.notifyNewMovies,
        preferredVenueName: u.preferredVenueName || "",
        alertCount: alerts.filter((a) => a.chatId === u.chatId).length,
        createdAt: u.createdAt || "",
      }))
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    return {
      totalUsers: users.length,
      totalAlerts: alerts.length,
      newMovieSubscribers: users.filter((u) => u.notifyNewMovies).length,
      topMovies,
      userList,
    };
  }

  async getStats() {
    return {
      users: Object.keys(this.data.users).length,
      alerts: Object.keys(this.data.alerts).length,
      snapshots: Object.keys(this.data.snapshots).length,
      backend: "json-file",
    };
  }
}

// ============================================================================
// PostgreSQL store
// ============================================================================

class PostgresStore {
  constructor(connectionString) {
    this.pool = new Pool({
      connectionString,
      ssl: connectionString.includes("localhost")
        ? false
        : { rejectUnauthorized: false },
      max: 5,
    });
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS bot_users (
        chat_id TEXT PRIMARY KEY,
        lang TEXT NOT NULL DEFAULT 'bn',
        notify_new_movies BOOLEAN NOT NULL DEFAULT FALSE,
        preferred_venue_id TEXT,
        preferred_venue_name TEXT NOT NULL DEFAULT '',
        first_name TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS pending_broadcasts (
        id TEXT PRIMARY KEY,
        bn_text TEXT NOT NULL,
        en_text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS broadcast_jobs (
        id TEXT PRIMARY KEY,
        owner_chat_id TEXT NOT NULL,
        progress_message_id TEXT,
        bn_text TEXT NOT NULL,
        en_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS broadcast_deliveries (
        job_id TEXT NOT NULL REFERENCES broadcast_jobs(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        lang TEXT NOT NULL DEFAULT 'bn',
        status TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (job_id, chat_id)
      );

      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES bot_users(chat_id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        movie_id TEXT NOT NULL DEFAULT '',
        movie_title TEXT NOT NULL DEFAULT '',
        target_date TEXT,
        target_venue_id TEXT,
        target_venue_name TEXT NOT NULL DEFAULT '',
        alert_mode TEXT NOT NULL DEFAULT 'ticket_drop',
        notified_show_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        ticket_notified BOOLEAN NOT NULL DEFAULT FALSE,
        reminded_before_release BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE UNIQUE INDEX IF NOT EXISTS alerts_scope_uq
        ON alerts (chat_id, slug, COALESCE(target_date, ''), COALESCE(target_venue_id, ''));

      CREATE TABLE IF NOT EXISTS movie_snapshots (
        slug TEXT PRIMARY KEY,
        movie_id TEXT NOT NULL DEFAULT '',
        title_en TEXT NOT NULL DEFAULT '',
        title_bn TEXT NOT NULL DEFAULT '',
        is_now_showing BOOLEAN NOT NULL DEFAULT FALSE,
        is_upcoming BOOLEAN NOT NULL DEFAULT FALSE,
        local_release_date TEXT NOT NULL DEFAULT '',
        formats JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE bot_users ADD COLUMN IF NOT EXISTS preferred_venue_id TEXT;
      ALTER TABLE bot_users ADD COLUMN IF NOT EXISTS preferred_venue_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE bot_users ADD COLUMN IF NOT EXISTS first_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE bot_users ADD COLUMN IF NOT EXISTS username TEXT NOT NULL DEFAULT '';
      ALTER TABLE movie_snapshots ADD COLUMN IF NOT EXISTS movie_id TEXT NOT NULL DEFAULT '';
    `);

    // One-time migration from the old split tables (movie_alerts + date_alerts).
    // Runs only while the old tables still exist, then drops them.
    await this.pool.query(`
      DO $$
      BEGIN
        IF to_regclass('public.movie_alerts') IS NOT NULL THEN
          INSERT INTO alerts (id, chat_id, slug, movie_id, movie_title, target_date, target_venue_id,
                              target_venue_name, alert_mode, notified_show_ids, ticket_notified,
                              reminded_before_release, created_at)
          SELECT 'm-' || md5(chat_id || '|' || slug), chat_id, slug, movie_id, movie_title, NULL,
                 target_venue_id, target_venue_name, alert_mode, notified_show_ids, ticket_notified,
                 reminded_before_release, created_at
          FROM movie_alerts
          ON CONFLICT DO NOTHING;
          DROP TABLE movie_alerts;
        END IF;

        IF to_regclass('public.date_alerts') IS NOT NULL THEN
          INSERT INTO alerts (id, chat_id, slug, movie_id, movie_title, target_date, target_venue_id,
                              target_venue_name, alert_mode, notified_show_ids, ticket_notified,
                              reminded_before_release, created_at)
          SELECT id, chat_id, slug, movie_id, movie_title, target_date,
                 NULLIF(target_venue_id, ''), target_venue_name, 'ticket_drop', notified_show_ids,
                 FALSE, FALSE, created_at
          FROM date_alerts
          ON CONFLICT DO NOTHING;
          DROP TABLE date_alerts;
        END IF;
      END $$;
    `);
  }

  #mapUser(row) {
    return {
      chatId: row.chat_id,
      lang: row.lang || "bn",
      notifyNewMovies: Boolean(row.notify_new_movies),
      preferredVenueId: row.preferred_venue_id || null,
      preferredVenueName: row.preferred_venue_name || "",
      firstName: row.first_name || "",
      username: row.username || "",
    };
  }

  #mapAlert(row) {
    return {
      id: row.id,
      chatId: row.chat_id,
      slug: row.slug,
      movieId: row.movie_id || "",
      movieTitle: row.movie_title || "",
      targetDate: row.target_date || null,
      targetVenueId: row.target_venue_id || null,
      targetVenueName: row.target_venue_name || "",
      alertMode: row.alert_mode || "ticket_drop",
      notifiedShowIds: Array.isArray(row.notified_show_ids) ? row.notified_show_ids : [],
      ticketNotified: Boolean(row.ticket_notified),
      remindedBeforeRelease: Boolean(row.reminded_before_release),
      lang: row.lang || "bn",
      createdAt: row.created_at,
    };
  }

  // ---------- pending broadcasts ----------

  async savePendingBroadcast(id, payload) {
    await this.pool.query(
      `INSERT INTO pending_broadcasts (id, bn_text, en_text) VALUES ($1, $2, $3)`,
      [id, payload.bnText, payload.enText]
    );
  }

  async getPendingBroadcast(id) {
    const { rows } = await this.pool.query(
      `SELECT bn_text, en_text FROM pending_broadcasts WHERE id = $1`,
      [id]
    );
    if (!rows[0]) return null;
    return { bnText: rows[0].bn_text, enText: rows[0].en_text };
  }

  async deletePendingBroadcast(id) {
    await this.pool.query(`DELETE FROM pending_broadcasts WHERE id = $1`, [id]);
  }

  // ---------- broadcast jobs (resumable, per-recipient delivery state) ----------

  async createBroadcastJob(id, { bnText, enText, ownerChatId, progressMessageId, recipients }) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO broadcast_jobs (id, owner_chat_id, progress_message_id, bn_text, en_text, status)
         VALUES ($1, $2, $3, $4, $5, 'running')
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          id,
          String(ownerChatId),
          progressMessageId == null ? null : String(progressMessageId),
          bnText,
          enText,
        ]
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return false;
      }
      if (recipients.length) {
        await client.query(
          `INSERT INTO broadcast_deliveries (job_id, chat_id, lang)
           SELECT $1, c, l FROM unnest($2::text[], $3::text[]) AS t(c, l)`,
          [
            id,
            recipients.map((r) => String(r.chatId)),
            recipients.map((r) => (r.lang === "en" ? "en" : "bn")),
          ]
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  #mapJob(row) {
    return {
      id: row.id,
      bnText: row.bn_text,
      enText: row.en_text,
      ownerChatId: row.owner_chat_id,
      progressMessageId: row.progress_message_id == null ? null : Number(row.progress_message_id),
      status: row.status,
      createdAt: row.created_at,
    };
  }

  async getBroadcastJob(id) {
    const { rows } = await this.pool.query(`SELECT * FROM broadcast_jobs WHERE id = $1`, [id]);
    return rows[0] ? this.#mapJob(rows[0]) : null;
  }

  async getPendingDeliveries(id) {
    const { rows } = await this.pool.query(
      `SELECT chat_id, lang FROM broadcast_deliveries
       WHERE job_id = $1 AND status = 'pending' ORDER BY chat_id`,
      [id]
    );
    return rows.map((r) => ({ chatId: r.chat_id, lang: r.lang }));
  }

  async markDelivery(id, chatId, status) {
    await this.pool.query(
      `UPDATE broadcast_deliveries SET status = $3 WHERE job_id = $1 AND chat_id = $2`,
      [id, String(chatId), status]
    );
  }

  async getDeliveryCounts(id) {
    const { rows } = await this.pool.query(
      `SELECT status, COUNT(*)::int AS c FROM broadcast_deliveries WHERE job_id = $1 GROUP BY status`,
      [id]
    );
    const c = { total: 0, sent: 0, blocked: 0, failed: 0, pending: 0 };
    for (const r of rows) {
      c[r.status] = r.c;
      c.total += r.c;
    }
    return c;
  }

  async finishBroadcastJob(id) {
    await this.pool.query(`UPDATE broadcast_jobs SET status = 'done' WHERE id = $1`, [id]);
  }

  async listRunningBroadcastJobs() {
    const { rows } = await this.pool.query(`SELECT * FROM broadcast_jobs WHERE status = 'running'`);
    return rows.map((r) => this.#mapJob(r));
  }

  // ---------- users ----------

  async ensureUser(chatId, profile = {}) {
    const id = String(chatId);
    const { rows } = await this.pool.query(
      `INSERT INTO bot_users (chat_id, first_name, username) VALUES ($1, $2, $3)
       ON CONFLICT (chat_id) DO UPDATE SET
         first_name = COALESCE(NULLIF(EXCLUDED.first_name, ''), bot_users.first_name),
         username = COALESCE(NULLIF(EXCLUDED.username, ''), bot_users.username)
       RETURNING chat_id, lang, notify_new_movies, preferred_venue_id, preferred_venue_name, first_name, username`,
      [id, profile.firstName || "", profile.username || ""]
    );
    return this.#mapUser(rows[0]);
  }

  async getUser(chatId) {
    const { rows } = await this.pool.query(
      `SELECT chat_id, lang, notify_new_movies, preferred_venue_id, preferred_venue_name, first_name, username
       FROM bot_users WHERE chat_id = $1`,
      [String(chatId)]
    );
    if (!rows[0]) {
      return {
        chatId: String(chatId),
        lang: "bn",
        notifyNewMovies: false,
        preferredVenueId: null,
        preferredVenueName: "",
      };
    }
    return this.#mapUser(rows[0]);
  }

  async setUserLang(chatId, lang) {
    const safeLang = lang === "en" ? "en" : "bn";
    await this.ensureUser(chatId);
    await this.pool.query(`UPDATE bot_users SET lang = $2 WHERE chat_id = $1`, [
      String(chatId),
      safeLang,
    ]);
    return this.getUser(chatId);
  }

  async setPreferredVenue(chatId, venueId, venueName = "") {
    await this.ensureUser(chatId);
    await this.pool.query(
      `UPDATE bot_users SET preferred_venue_id = $2, preferred_venue_name = $3 WHERE chat_id = $1`,
      [String(chatId), venueId || null, venueName || ""]
    );
    return this.getUser(chatId);
  }

  async toggleNewMovieAlerts(chatId) {
    await this.ensureUser(chatId);
    const { rows } = await this.pool.query(
      `UPDATE bot_users SET notify_new_movies = NOT notify_new_movies
       WHERE chat_id = $1 RETURNING notify_new_movies`,
      [String(chatId)]
    );
    return Boolean(rows[0]?.notify_new_movies);
  }

  async getNewMovieSubscribers() {
    const { rows } = await this.pool.query(
      `SELECT chat_id, lang FROM bot_users WHERE notify_new_movies = TRUE`
    );
    return rows.map((r) => ({ chatId: r.chat_id, lang: r.lang || "bn" }));
  }

  async getAllUserChatIds() {
    const { rows } = await this.pool.query(`SELECT chat_id FROM bot_users`);
    return rows.map((r) => r.chat_id);
  }

  async getAllUsersWithLang() {
    const { rows } = await this.pool.query(`SELECT chat_id, lang FROM bot_users`);
    return rows.map((r) => ({
      chatId: r.chat_id,
      lang: r.lang === "en" ? "en" : "bn",
    }));
  }

  // ---------- alerts (movie-wide, branch, and per-date share one model) ----------

  async hasAlert(chatId, slug) {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM alerts WHERE chat_id = $1 AND slug = $2 LIMIT 1`,
      [String(chatId), slug]
    );
    return rows.length > 0;
  }

  async listMovieAlerts(chatId, slug) {
    const { rows } = await this.pool.query(
      `SELECT a.*, u.lang FROM alerts a
       JOIN bot_users u ON u.chat_id = a.chat_id
       WHERE a.chat_id = $1 AND a.slug = $2`,
      [String(chatId), slug]
    );
    return rows.map((r) => this.#mapAlert(r));
  }

  async getAlertById(id, chatId) {
    const { rows } = await this.pool.query(
      `SELECT a.*, u.lang FROM alerts a
       JOIN bot_users u ON u.chat_id = a.chat_id
       WHERE a.id = $1 AND a.chat_id = $2`,
      [id, String(chatId)]
    );
    return rows[0] ? this.#mapAlert(rows[0]) : null;
  }

  async upsertAlert(
    chatId,
    {
      slug,
      movieId = "",
      movieTitle = "",
      targetDate = null,
      targetVenueId = null,
      targetVenueName = "",
      alertMode = "ticket_drop",
    }
  ) {
    await this.ensureUser(chatId);
    const safeMode = alertMode === "new_shows" ? "new_shows" : "ticket_drop";
    const { rows } = await this.pool.query(
      `INSERT INTO alerts
         (id, chat_id, slug, movie_id, movie_title, target_date, target_venue_id, target_venue_name, alert_mode, notified_show_ids, ticket_notified)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '[]'::jsonb, FALSE)
       ON CONFLICT (chat_id, slug, COALESCE(target_date, ''), COALESCE(target_venue_id, ''))
       DO UPDATE SET
         movie_id = EXCLUDED.movie_id,
         movie_title = EXCLUDED.movie_title,
         target_venue_name = EXCLUDED.target_venue_name,
         alert_mode = EXCLUDED.alert_mode
       RETURNING id`,
      [
        randomUUID(),
        String(chatId),
        slug,
        movieId || "",
        movieTitle || "",
        targetDate || null,
        targetVenueId || null,
        targetVenueName || "",
        safeMode,
      ]
    );
    return this.getAlertById(rows[0].id, chatId);
  }

  async countAlerts(chatId) {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS c FROM alerts WHERE chat_id = $1`,
      [String(chatId)]
    );
    return rows[0].c;
  }

  async removeAlert(id, chatId) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM alerts WHERE id = $1 AND chat_id = $2`,
      [id, String(chatId)]
    );
    return rowCount > 0;
  }

  async removeAlertById(id) {
    await this.pool.query(`DELETE FROM alerts WHERE id = $1`, [id]);
  }

  async removeAllForUser(chatId) {
    const id = String(chatId);
    await this.pool.query(`DELETE FROM alerts WHERE chat_id = $1`, [id]);
    await this.pool.query(
      `UPDATE bot_users SET notify_new_movies = FALSE WHERE chat_id = $1`,
      [id]
    );
  }

  // Undated alerts first, then dated ones by date
  async getUserAlerts(chatId) {
    const { rows } = await this.pool.query(
      `SELECT a.*, u.lang FROM alerts a
       JOIN bot_users u ON u.chat_id = a.chat_id
       WHERE a.chat_id = $1
       ORDER BY (a.target_date IS NOT NULL), a.target_date NULLS FIRST, a.created_at`,
      [String(chatId)]
    );
    return rows.map((r) => this.#mapAlert(r));
  }

  async getAllAlerts() {
    const { rows } = await this.pool.query(
      `SELECT a.*, u.lang FROM alerts a
       JOIN bot_users u ON u.chat_id = a.chat_id`
    );
    return rows.map((r) => this.#mapAlert(r));
  }

  // One undated alert per user for a movie (used for release-date changes and reminders)
  async getSubscribersForMovie(slug) {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (a.chat_id) a.*, u.lang FROM alerts a
       JOIN bot_users u ON u.chat_id = a.chat_id
       WHERE a.slug = $1 AND a.target_date IS NULL
       ORDER BY a.chat_id, a.created_at`,
      [slug]
    );
    return rows.map((r) => this.#mapAlert(r));
  }

  async markAlertNotified(id, newShowIds = []) {
    const { rows } = await this.pool.query(
      `SELECT notified_show_ids FROM alerts WHERE id = $1`,
      [id]
    );
    if (!rows[0]) return;
    const existing = Array.isArray(rows[0].notified_show_ids) ? rows[0].notified_show_ids : [];
    const merged = Array.from(new Set([...existing, ...newShowIds])).slice(-200);
    await this.pool.query(
      `UPDATE alerts SET notified_show_ids = $2::jsonb, ticket_notified = TRUE WHERE id = $1`,
      [id, JSON.stringify(merged)]
    );
  }

  async markRemindedBeforeRelease(chatId, slug) {
    await this.pool.query(
      `UPDATE alerts SET reminded_before_release = TRUE WHERE chat_id = $1 AND slug = $2`,
      [String(chatId), slug]
    );
  }

  // ---------- catalog snapshots ----------

  async getSnapshotsMap() {
    const { rows } = await this.pool.query(`SELECT * FROM movie_snapshots`);
    const map = new Map();
    for (const r of rows) {
      map.set(r.slug, {
        slug: r.slug,
        movieId: r.movie_id || "",
        titleEn: r.title_en,
        titleBn: r.title_bn,
        isNowShowing: r.is_now_showing,
        isUpcoming: r.is_upcoming,
        localReleaseDate: r.local_release_date,
        formats: Array.isArray(r.formats) ? r.formats : [],
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  async saveSnapshots(movies) {
    for (const m of movies) {
      await this.pool.query(
        `INSERT INTO movie_snapshots (slug, movie_id, title_en, title_bn, is_now_showing, is_upcoming, local_release_date, formats, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())
         ON CONFLICT (slug) DO UPDATE SET
           movie_id = EXCLUDED.movie_id,
           title_en = EXCLUDED.title_en,
           title_bn = EXCLUDED.title_bn,
           is_now_showing = EXCLUDED.is_now_showing,
           is_upcoming = EXCLUDED.is_upcoming,
           local_release_date = EXCLUDED.local_release_date,
           formats = EXCLUDED.formats,
           updated_at = NOW()`,
        [
          m.slug,
          m.id || "",
          m.title?.en || "",
          m.title?.bn || "",
          Boolean(m.isNowShowing),
          Boolean(m.isUpcoming),
          m.localReleaseDate || m.releaseDate || "",
          JSON.stringify(Array.isArray(m.formats) ? m.formats : []),
        ]
      );
    }
  }

  // ---------- admin ----------

  async getAdminOverview() {
    const [totals, topMovies, userRows] = await Promise.all([
      this.pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM bot_users) AS total_users,
          (SELECT COUNT(*)::int FROM alerts) AS total_alerts,
          (SELECT COUNT(*)::int FROM bot_users WHERE notify_new_movies = TRUE) AS new_movie_subscribers
      `),
      this.pool.query(`
        SELECT
          COALESCE(NULLIF(movie_title, ''), slug) AS title,
          COUNT(*)::int AS count
        FROM alerts
        GROUP BY COALESCE(NULLIF(movie_title, ''), slug)
        ORDER BY count DESC
        LIMIT 10
      `),
      this.pool.query(`
        SELECT
          u.chat_id,
          u.first_name,
          u.username,
          u.lang,
          u.notify_new_movies,
          u.preferred_venue_name,
          u.created_at,
          COUNT(a.id)::int AS alert_count
        FROM bot_users u
        LEFT JOIN alerts a ON a.chat_id = u.chat_id
        GROUP BY u.chat_id, u.first_name, u.username, u.lang, u.notify_new_movies, u.preferred_venue_name, u.created_at
        ORDER BY u.created_at DESC
      `),
    ]);

    return {
      totalUsers: totals.rows[0].total_users,
      totalAlerts: totals.rows[0].total_alerts,
      newMovieSubscribers: totals.rows[0].new_movie_subscribers,
      topMovies: topMovies.rows.map((r) => ({ title: r.title, count: r.count })),
      userList: userRows.rows.map((r) => ({
        chatId: r.chat_id,
        firstName: r.first_name || "",
        username: r.username || "",
        lang: r.lang,
        notifyNewMovies: r.notify_new_movies,
        preferredVenueName: r.preferred_venue_name || "",
        alertCount: r.alert_count,
        createdAt: r.created_at,
      })),
    };
  }

  async getStats() {
    const [u, a, s] = await Promise.all([
      this.pool.query(`SELECT COUNT(*)::int AS c FROM bot_users`),
      this.pool.query(`SELECT COUNT(*)::int AS c FROM alerts`),
      this.pool.query(`SELECT COUNT(*)::int AS c FROM movie_snapshots`),
    ]);
    return {
      users: u.rows[0].c,
      alerts: a.rows[0].c,
      snapshots: s.rows[0].c,
      backend: "postgres",
    };
  }
}

export async function createStorage() {
  if (config.databaseUrl) {
    const store = new PostgresStore(config.databaseUrl);
    await store.init();
    console.log("[storage] Connected to PostgreSQL (auto-migrated).");
    return store;
  }

  console.warn(
    "[storage] DATABASE_URL not set. Using local JSON fallback (data resets on Render Free restarts)."
  );
  const store = new JsonFileStore(config.localStorePath);
  await store.init();
  return store;
}
