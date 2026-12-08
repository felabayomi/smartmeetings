// @ts-nocheck
import pg from "pg";
import { createClerkClient } from "@clerk/backend";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import webPush from "web-push";
import { del, get, put } from "@vercel/blob";
import { addDays, addHours, addMinutes } from "date-fns";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { RecurrenceError } from "../lib/recurrence.cjs";
import {
  ensureRecurrenceTables,
  materializeSeries,
  createSeries,
  excludeOccurrence,
} from "../lib/recurrence-store.cjs";
import { parseIcs, IcsError } from "../lib/ics-import.cjs";
import { ensureImportTables, importEvents } from "../lib/ics-store.cjs";

import {
  encryptCalendarLink,
  decryptCalendarLink,
  calendarLinkToken,
} from "../lib/calendar-link.cjs";

// PostgreSQL DATE values are calendar dates, never timezone-converted instants.
pg.types.setTypeParser(1082, (value) => value);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
function requireSecret(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const clerk = createClerkClient({
  secretKey: process.env.CLERK_SECRET_KEY,
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
});
const allowedImageTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
let schedulingReady;
let pushReady;
let scanStorageReady;
let calendarFeedReady;
let countdownReady;

let vapidConfiguration;

function ensureVapidConfiguration() {
  if (!vapidConfiguration) {
    const publicKey = requireSecret("VAPID_PUBLIC_KEY");
    const privateKey = requireSecret("VAPID_PRIVATE_KEY");
    webPush.setVapidDetails(
      "mailto:notifications@meetminder.app",
      publicKey,
      privateKey,
    );
    vapidConfiguration = { publicKey };
  }
  return vapidConfiguration;
}

function ensurePushTables() {
  if (!pushReady)
    pushReady = pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      calendar_token TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS notification_log (
      id BIGSERIAL PRIMARY KEY,
      meeting_id INTEGER NOT NULL,
      reminder_minutes INTEGER NOT NULL,
      fire_at TIMESTAMPTZ NOT NULL,
      UNIQUE (meeting_id, reminder_minutes, fire_at)
    );
    CREATE TABLE IF NOT EXISTS push_delivery_log (
      meeting_id INTEGER NOT NULL,
      reminder_minutes INTEGER NOT NULL,
      fire_at TIMESTAMPTZ NOT NULL,
      endpoint TEXT NOT NULL,
      claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      delivered_at TIMESTAMPTZ,
      PRIMARY KEY (meeting_id, reminder_minutes, fire_at, endpoint)
    );
    CREATE INDEX IF NOT EXISTS push_subscriptions_calendar_idx ON push_subscriptions(calendar_token);
    CREATE TABLE IF NOT EXISTS user_notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      meeting_id INTEGER,
      dedupe_key TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS user_notifications_user_created_idx ON user_notifications(user_id, created_at DESC);
  `);
  return pushReady;
}

function ensureScanStorageTables() {
  if (!scanStorageReady)
    scanStorageReady = pool.query(`
    CREATE TABLE IF NOT EXISTS scan_sources (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      blob_url TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS scan_sources_owner_idx ON scan_sources(owner_id, created_at DESC);
    ALTER TABLE meetings ADD COLUMN IF NOT EXISTS scan_source_id TEXT;
    CREATE INDEX IF NOT EXISTS meetings_scan_source_idx ON meetings(scan_source_id) WHERE scan_source_id IS NOT NULL;
  `);
  return scanStorageReady;
}

function ensureCalendarFeedTables() {
  if (!calendarFeedReady)
    calendarFeedReady = pool
      .query(
        `
    CREATE TABLE IF NOT EXISTS calendar_feed_tokens (
      user_id TEXT PRIMARY KEY,
      token_hash TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    );
    ALTER TABLE calendar_feed_tokens ADD COLUMN IF NOT EXISTS encrypted_link TEXT;
    CREATE TABLE IF NOT EXISTS calendar_feed_cancellations (
      owner_id TEXT NOT NULL,
      event_uid TEXT NOT NULL,
      title TEXT NOT NULL,
      start_time TIMESTAMPTZ NOT NULL,
      end_time TIMESTAMPTZ,
      timezone TEXT,
      cancelled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (owner_id,event_uid)
    );
    ALTER TABLE calendar_feed_cancellations ADD COLUMN IF NOT EXISTS all_day BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE calendar_feed_cancellations ADD COLUMN IF NOT EXISTS start_date DATE;
    ALTER TABLE calendar_feed_cancellations ADD COLUMN IF NOT EXISTS end_date DATE;
    CREATE INDEX IF NOT EXISTS calendar_feed_cancellations_owner_idx
      ON calendar_feed_cancellations(owner_id,cancelled_at DESC);
  `,
      )
      .catch((error) => {
        calendarFeedReady = undefined;
        throw error;
      });
  return calendarFeedReady;
}

function ensureCountdownTables() {
  if (!countdownReady)
    countdownReady = pool
      .query(
        `
      CREATE TABLE IF NOT EXISTS countdown_settings (
        user_id TEXT PRIMARY KEY,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        start_minutes INTEGER NOT NULL DEFAULT 120,
        privacy_mode TEXT NOT NULL DEFAULT 'title',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
      )
      .catch((error) => {
        countdownReady = undefined;
        throw error;
      });
  return countdownReady;
}

function calendarFeedTokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function calendarEventUid(id) {
  return `meetmind-${id}@meetminder.app`;
}

function formatIcsUtc(value) {
  return new Date(value)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function escapeIcsText(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldIcsLine(line) {
  const output = [];
  let current = "";
  for (const character of String(line)) {
    const candidate = current + character;
    if (current && Buffer.byteLength(candidate, "utf8") > 75) {
      output.push(current);
      current = ` ${character}`;
    } else {
      current = candidate;
    }
  }
  output.push(current);
  return output.join("\r\n");
}

function buildCalendarFeed(meetings, cancellations, calendarName, timezone) {
  const lines = [
    "BEGIN:VCALENDAR",
    "PRODID:-//The Felix Consulting Group//MeetMinder Calendar//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    `X-WR-TIMEZONE:${escapeIcsText(timezone || "UTC")}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT5M",
    "X-PUBLISHED-TTL:PT5M",
  ];

  for (const row of meetings) {
    const description = [row.description, row.notes]
      .filter(Boolean)
      .join("\n\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${calendarEventUid(row.id)}`,
      `DTSTAMP:${formatIcsUtc(row.updated_at || row.created_at || new Date())}`,
      `LAST-MODIFIED:${formatIcsUtc(row.updated_at || row.created_at || new Date())}`,
      row.all_day ? `DTSTART;VALUE=DATE:${String(row.start_date instanceof Date ? row.start_date.toISOString() : row.start_date).slice(0,10).replace(/-/g, "")}` : `DTSTART:${formatIcsUtc(row.start_time)}`,
    );
    if (row.all_day) lines.push(`DTEND;VALUE=DATE:${String(row.end_date instanceof Date ? row.end_date.toISOString() : row.end_date).slice(0,10).replace(/-/g, "")}`);
    else if (row.end_time) lines.push(`DTEND:${formatIcsUtc(row.end_time)}`);
    lines.push(
      `SUMMARY:${escapeIcsText(row.title)}`,
      "STATUS:CONFIRMED",
      row.all_day ? "TRANSP:TRANSPARENT" : "TRANSP:OPAQUE",
      `SEQUENCE:${Math.max(0, Math.floor(new Date(row.updated_at || row.created_at || 0).getTime() / 1000))}`,
    );
    if (description) lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
    if (row.location) lines.push(`LOCATION:${escapeIcsText(row.location)}`);
    if (row.meeting_url) lines.push(`URL:${escapeIcsText(row.meeting_url)}`);
    if (row.timezone)
      lines.push(`X-MEETMIND-TIMEZONE:${escapeIcsText(row.timezone)}`);
    if (row.series_id)
      lines.push(`X-MEETMIND-SERIES-ID:${escapeIcsText(row.series_id)}`);
    lines.push("END:VEVENT");
  }

  for (const row of cancellations) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${row.event_uid}`,
      `DTSTAMP:${formatIcsUtc(row.cancelled_at)}`,
      `LAST-MODIFIED:${formatIcsUtc(row.cancelled_at)}`,
      row.all_day ? `DTSTART;VALUE=DATE:${String(row.start_date instanceof Date ? row.start_date.toISOString() : row.start_date).slice(0,10).replace(/-/g, "")}` : `DTSTART:${formatIcsUtc(row.start_time)}`,
      `SUMMARY:${escapeIcsText(row.title)}`,
      "STATUS:CANCELLED",
      "SEQUENCE:2147483647",
      "END:VEVENT",
    );
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

async function recordCalendarFeedCancellations(
  client,
  userId,
  predicate,
  predicateValues = [],
) {
  await client.query(
    `INSERT INTO calendar_feed_cancellations
      (owner_id,event_uid,title,start_time,end_time,timezone,all_day,start_date,end_date,cancelled_at)
    SELECT m.calendar_token,'meetmind-' || m.id::text || '@meetminder.app',
      m.title,m.start_time,m.end_time,m.timezone,m.all_day,m.start_date,m.end_date,NOW()
    FROM meetings m
    WHERE m.calendar_token=$1 AND (${predicate})
    ON CONFLICT (owner_id,event_uid) DO UPDATE SET
      title=EXCLUDED.title,start_time=EXCLUDED.start_time,
      end_time=EXCLUDED.end_time,timezone=EXCLUDED.timezone,all_day=EXCLUDED.all_day,start_date=EXCLUDED.start_date,end_date=EXCLUDED.end_date,
      cancelled_at=EXCLUDED.cancelled_at`,
    [userId, ...predicateValues],
  );
}

async function removeExpiredUnlinkedScans(userId) {
  const expired = await pool.query(
    `DELETE FROM scan_sources source
    WHERE source.owner_id=$1 AND source.created_at < NOW() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM meetings WHERE scan_source_id=source.id)
    RETURNING source.blob_url`,
    [userId],
  );
  await Promise.allSettled(expired.rows.map((row) => del(row.blob_url)));
}

async function sendPushReminders() {
  ensureVapidConfiguration();
  await ensureImportTables(pool);
  await materializeSeries(pool);
  await ensurePushTables();
  await ensureCountdownTables();
  const now = new Date();
  // The production scheduler runs every five minutes. Keep a wider look-back
  // so a slightly delayed invocation does not permanently lose a reminder.
  const windowStart = addMinutes(now, -10);
  const meetings = await pool.query(
    `SELECT * FROM meetings WHERE all_day = FALSE AND start_time > $1 AND start_time < $2`,
    [windowStart, addDays(now, 8)],
  );
  const countdownSettings = await pool.query(
    `SELECT user_id,start_minutes,privacy_mode
    FROM countdown_settings WHERE enabled=TRUE`,
  );
  const countdownByUser = new Map(
    countdownSettings.rows.map((row) => [row.user_id, row]),
  );
  let sent = 0;
  for (const row of meetings.rows) {
    const configuredReminders = [
      row.reminder_minutes ?? 15,
      row.reminder_minutes_2,
      row.reminder_minutes_3,
      row.reminder_minutes_4,
    ].filter((value) => Number.isFinite(value));
    const countdown = countdownByUser.get(row.calendar_token);
    const countdownReminders = countdown
      ? [Number(countdown.start_minutes), 60, 30, 10, 0]
      : [];
    const reminders = [
      ...new Set([...configuredReminders, ...countdownReminders]),
    ];
    for (const minutes of reminders) {
      const fireAt = addMinutes(new Date(row.start_time), -Number(minutes));
      if (fireAt < windowStart || fireAt > now) continue;
      await pool.query(
        `INSERT INTO notification_log (meeting_id, reminder_minutes, fire_at)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,
        [row.id, minutes, fireAt],
      );
      const label =
        Number(minutes) === 0
          ? "now"
          : Number(minutes) >= 1440 && Number(minutes) % 1440 === 0
            ? `${Number(minutes) / 1440} day${Number(minutes) >= 2880 ? "s" : ""}`
            : Number(minutes) >= 60
              ? `${Math.round(Number(minutes) / 60)} hour${Number(minutes) >= 120 ? "s" : ""}`
              : `${minutes} minutes`;
      await pool.query(
        `INSERT INTO user_notifications (user_id,type,title,body,meeting_id,dedupe_key)
        VALUES ($1,'reminder',$2,$3,$4,$5) ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          row.calendar_token,
          `Upcoming: ${row.title}`,
          Number(minutes) === 0 ? "Starting now" : `Starts in ${label}`,
          row.id,
          `reminder:${row.id}:${minutes}:${fireAt.toISOString()}`,
        ],
      );
      const subscriptions = await pool.query(
        "SELECT * FROM push_subscriptions WHERE calendar_token = $1",
        [row.calendar_token],
      );
      const payload = JSON.stringify({
        title:
          Number(minutes) === 0
            ? "Meeting starting now"
            : `Meeting in ${label}`,
        body:
          countdown?.privacy_mode === "private"
            ? "Open MeetMind for details"
            : row.title,
        tag: `meeting-${row.id}-${minutes}`,
        data: { url: "/app" },
      });
      for (const subscription of subscriptions.rows) {
        // Claim delivery per device. A failed or interrupted attempt can be
        // reclaimed after two minutes; successfully delivered pushes cannot.
        const deliveryClaim = await pool.query(
          `INSERT INTO push_delivery_log
            (meeting_id, reminder_minutes, fire_at, endpoint, claimed_at)
          VALUES ($1,$2,$3,$4,NOW())
          ON CONFLICT (meeting_id, reminder_minutes, fire_at, endpoint)
          DO UPDATE SET claimed_at=NOW()
          WHERE push_delivery_log.delivered_at IS NULL
            AND push_delivery_log.claimed_at < NOW() - interval '2 minutes'
          RETURNING endpoint`,
          [row.id, minutes, fireAt, subscription.endpoint],
        );
        if (!deliveryClaim.rowCount) continue;
        try {
          await webPush.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: { p256dh: subscription.p256dh, auth: subscription.auth },
            },
            payload,
          );
          await pool.query(
            `UPDATE push_delivery_log SET delivered_at=NOW()
            WHERE meeting_id=$1 AND reminder_minutes=$2 AND fire_at=$3 AND endpoint=$4`,
            [row.id, minutes, fireAt, subscription.endpoint],
          );
          sent++;
        } catch (error) {
          if (error?.statusCode === 404 || error?.statusCode === 410) {
            await pool.query(
              "DELETE FROM push_subscriptions WHERE endpoint = $1",
              [subscription.endpoint],
            );
          } else {
            // Permit the next scheduler run to retry transient failures.
            await pool.query(
              `DELETE FROM push_delivery_log
              WHERE meeting_id=$1 AND reminder_minutes=$2 AND fire_at=$3 AND endpoint=$4
                AND delivered_at IS NULL`,
              [row.id, minutes, fireAt, subscription.endpoint],
            );
            console.error("Push delivery failed", {
              meetingId: row.id,
              statusCode: error?.statusCode,
            });
          }
        }
      }
    }
  }
  return sent;
}

const defaultAvailability = [
  { day: 1, enabled: true, start: "09:00", end: "17:00" },
  { day: 2, enabled: true, start: "09:00", end: "17:00" },
  { day: 3, enabled: true, start: "09:00", end: "17:00" },
  { day: 4, enabled: true, start: "09:00", end: "17:00" },
  { day: 5, enabled: true, start: "09:00", end: "17:00" },
  { day: 6, enabled: false, start: "09:00", end: "17:00" },
  { day: 0, enabled: false, start: "09:00", end: "17:00" },
];

async function ensureSchedulingTables() {
  await ensureImportTables(pool);
  if (!schedulingReady)
    schedulingReady = pool.query(`
    CREATE TABLE IF NOT EXISTS scheduling_profiles (
      user_id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      timezone TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 30,
      buffer_minutes INTEGER NOT NULL DEFAULT 0,
      always_available BOOLEAN NOT NULL DEFAULT FALSE,
      max_bookings_per_day INTEGER,
      availability JSONB NOT NULL DEFAULT '[]'::jsonb,
      blackouts JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      meeting_id INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
      guest_name TEXT NOT NULL,
      guest_email TEXT NOT NULL,
      guest_timezone TEXT,
      notes TEXT,
      start_time TIMESTAMPTZ NOT NULL,
      end_time TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS scheduling_profile_aliases (
      alias TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES scheduling_profiles(user_id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS scheduling_polls (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      timezone TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 30,
      options JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      final_start TIMESTAMPTZ,
      meeting_id INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS poll_responses (
      id TEXT PRIMARY KEY,
      poll_id TEXT NOT NULL REFERENCES scheduling_polls(id) ON DELETE CASCADE,
      participant_name TEXT NOT NULL,
      participant_email TEXT,
      participant_timezone TEXT,
      selections JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS bookings_owner_time_idx ON bookings(owner_id, start_time, end_time);
    CREATE INDEX IF NOT EXISTS poll_responses_poll_idx ON poll_responses(poll_id);
    ALTER TABLE scheduling_profiles ADD COLUMN IF NOT EXISTS always_available BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE scheduling_profiles ADD COLUMN IF NOT EXISTS max_bookings_per_day INTEGER;
    ALTER TABLE scheduling_profiles ADD COLUMN IF NOT EXISTS blackouts JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS manage_token TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_manage_token_idx ON bookings(manage_token) WHERE manage_token IS NOT NULL;
  `);
  return schedulingReady;
}

function slugify(value) {
  return (
    String(value || "meetmind-user")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "meetmind-user"
  );
}

function validTimezone(value) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function validImageSignature(bytes, mimeType) {
  if (mimeType === "image/jpeg")
    return (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  if (mimeType === "image/png")
    return (
      bytes.length >= 8 &&
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  if (mimeType === "image/gif")
    return (
      bytes.length >= 6 &&
      ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
    );
  if (mimeType === "image/webp")
    return (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
    );
  return false;
}

function publicProfile(row) {
  return {
    slug: row.slug,
    displayName: row.display_name,
    timezone: row.timezone,
    durationMinutes: row.duration_minutes,
    bufferMinutes: row.buffer_minutes,
    minimumNoticeHours: 12,
  };
}

async function getProfileBySlug(slug) {
  await ensureSchedulingTables();
  const result = await pool.query(
    `SELECT * FROM scheduling_profiles WHERE slug = $1
    UNION ALL
    SELECT profile.* FROM scheduling_profile_aliases alias JOIN scheduling_profiles profile ON profile.user_id = alias.user_id WHERE alias.alias = $1
    LIMIT 1`,
    [slug],
  );
  return result.rows[0] || null;
}

function slotCandidates(profile, from = new Date(), days = 30) {
  const slots = [];
  const duration = Number(profile.duration_minutes);
  const availability = Array.isArray(profile.availability)
    ? profile.availability
    : defaultAvailability;
  const ownerDate = formatInTimeZone(from, profile.timezone, "yyyy-MM-dd");
  const baseDate = new Date(`${ownerDate}T12:00:00Z`);
  for (let offset = 0; offset < days; offset++) {
    const date = addDays(baseDate, offset);
    const dateText = date.toISOString().slice(0, 10);
    if (dateText === ownerDate) continue;
    const day = date.getUTCDay();
    const window = profile.always_available
      ? { enabled: true, allDay: true, start: "00:00", end: "24:00" }
      : availability.find((item) => Number(item.day) === day && item.enabled);
    if (!window) continue;
    const startText = window.allDay ? "00:00" : window.start;
    const endText = window.allDay ? "24:00" : window.end;
    let cursor = fromZonedTime(`${dateText}T${startText}:00`, profile.timezone);
    const end =
      endText === "24:00"
        ? fromZonedTime(
            `${addDays(date, 1).toISOString().slice(0, 10)}T00:00:00`,
            profile.timezone,
          )
        : fromZonedTime(`${dateText}T${endText}:00`, profile.timezone);
    while (addMinutes(cursor, duration) <= end) {
      if (cursor >= addHours(from, 12))
        slots.push({
          startTime: cursor.toISOString(),
          endTime: addMinutes(cursor, duration).toISOString(),
        });
      cursor = addMinutes(
        cursor,
        duration + Number(profile.buffer_minutes || 0),
      );
    }
  }
  return slots;
}

function overlapsBlackout(slot, profile) {
  const blackouts = Array.isArray(profile.blackouts) ? profile.blackouts : [];
  const ownerDate = formatInTimeZone(
    slot.startTime,
    profile.timezone,
    "yyyy-MM-dd",
  );
  return blackouts.some((blackout) => {
    if (blackout.date !== ownerDate) return false;
    if (blackout.allDay) return true;
    const start = fromZonedTime(
      `${blackout.date}T${blackout.start}:00`,
      profile.timezone,
    );
    const end = fromZonedTime(
      `${blackout.date}T${blackout.end}:00`,
      profile.timezone,
    );
    return new Date(slot.startTime) < end && new Date(slot.endTime) > start;
  });
}

async function availableSlots(
  profile,
  from = new Date(),
  days = 30,
  exclude = {},
) {
  await materializeSeries(pool, profile.user_id);
  const candidates = slotCandidates(profile, from, Math.min(days, 60)).filter(
    (slot) => !overlapsBlackout(slot, profile),
  );
  if (!candidates.length) return [];
  const end = candidates[candidates.length - 1].endTime;
  const buffer = Number(profile.buffer_minutes || 0);
  const firstOwnerDate = formatInTimeZone(
    candidates[0].startTime,
    profile.timezone,
    "yyyy-MM-dd",
  );
  const lastOwnerDate = formatInTimeZone(
    candidates[candidates.length - 1].startTime,
    profile.timezone,
    "yyyy-MM-dd",
  );
  const bookingRangeStart = fromZonedTime(
    `${firstOwnerDate}T00:00:00`,
    profile.timezone,
  ).toISOString();
  const bookingRangeEndDate = addDays(new Date(`${lastOwnerDate}T12:00:00Z`), 1)
    .toISOString()
    .slice(0, 10);
  const bookingRangeEnd = fromZonedTime(
    `${bookingRangeEndDate}T00:00:00`,
    profile.timezone,
  ).toISOString();
  const [busy, bookings] = await Promise.all([
    pool.query(
      "SELECT start_time, COALESCE(end_time, start_time + interval '30 minutes') AS end_time FROM meetings WHERE all_day = FALSE AND calendar_token = $1 AND ($5::int IS NULL OR id <> $5) AND start_time < ($2::timestamptz + ($4::int * interval '1 minute')) AND COALESCE(end_time, start_time + interval '30 minutes') > ($3::timestamptz - ($4::int * interval '1 minute'))",
      [
        profile.user_id,
        end,
        candidates[0].startTime,
        buffer,
        exclude.meetingId || null,
      ],
    ),
    profile.max_bookings_per_day
      ? pool.query(
          "SELECT start_time FROM bookings WHERE owner_id = $1 AND ($4::text IS NULL OR id <> $4) AND start_time >= $2 AND start_time < $3",
          [
            profile.user_id,
            bookingRangeStart,
            bookingRangeEnd,
            exclude.bookingId || null,
          ],
        )
      : Promise.resolve({ rows: [] }),
  ]);
  const bookingsPerDay = new Map();
  bookings.rows.forEach((item) => {
    const date = formatInTimeZone(
      item.start_time,
      profile.timezone,
      "yyyy-MM-dd",
    );
    bookingsPerDay.set(date, (bookingsPerDay.get(date) || 0) + 1);
  });
  return candidates.filter((slot) => {
    const date = formatInTimeZone(
      slot.startTime,
      profile.timezone,
      "yyyy-MM-dd",
    );
    if (
      profile.max_bookings_per_day &&
      (bookingsPerDay.get(date) || 0) >= profile.max_bookings_per_day
    )
      return false;
    return !busy.rows.some(
      (item) =>
        new Date(item.start_time) <
          addMinutes(new Date(slot.endTime), buffer) &&
        addMinutes(new Date(item.end_time), buffer) > new Date(slot.startTime),
    );
  });
}

function normalizeBlackouts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 200).flatMap((item) => {
    const date =
      typeof item?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date)
        ? item.date
        : null;
    if (!date) return [];
    if (item.allDay)
      return [
        {
          id: String(item.id || randomUUID()),
          date,
          allDay: true,
          start: "00:00",
          end: "24:00",
        },
      ];
    if (
      !/^\d{2}:\d{2}$/.test(item.start || "") ||
      !/^\d{2}:\d{2}$/.test(item.end || "") ||
      item.start >= item.end
    )
      return [];
    return [
      {
        id: String(item.id || randomUUID()),
        date,
        allDay: false,
        start: item.start,
        end: item.end,
      },
    ];
  });
}

function normalizeBufferMinutes(value) {
  const minutes = Number(value);
  return Number.isFinite(minutes)
    ? Math.max(0, Math.min(720, Math.round(minutes)))
    : 0;
}

function pollPayload(row, responses = []) {
  const counts = Object.fromEntries(
    (row.options || []).map((option) => [option, 0]),
  );
  responses.forEach((response) =>
    (response.selections || []).forEach((option) => {
      if (option in counts) counts[option]++;
    }),
  );
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    timezone: row.timezone,
    durationMinutes: row.duration_minutes,
    options: row.options,
    status: row.status,
    finalStart: row.final_start,
    counts,
    responseCount: responses.length,
  };
}

const extractedMeetingSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: ["string", "null"] },
    description: { type: ["string", "null"] },
    startTime: { type: ["string", "null"] },
    endTime: { type: ["string", "null"] },
    timezone: { type: ["string", "null"] },
    sourceStartLocal: { type: ["string", "null"] },
    sourceEndLocal: { type: ["string", "null"] },
    sourceTimezone: { type: ["string", "null"] },
    alternateStartLocal: { type: ["string", "null"] },
    alternateTimezone: { type: ["string", "null"] },
    location: { type: ["string", "null"] },
    organizer: { type: ["string", "null"] },
    meetingUrl: { type: ["string", "null"] },
    notes: { type: ["string", "null"] },
    confidence: { type: ["number", "null"], minimum: 0, maximum: 1 },
    reviewFlags: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          field: {
            type: "string",
            enum: [
              "title",
              "date",
              "startTime",
              "endTime",
              "timezone",
              "recurrence",
              "location",
              "organizer",
              "meetingUrl",
            ],
          },
          reason: { type: "string" },
        },
        required: ["field", "reason"],
      },
      description:
        "Only fields that are ambiguous, inferred, partly obscured, internally inconsistent, or otherwise need focused human review. Do not flag an optional field merely because it is absent.",
    },
    recurrence: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        frequency: {
          type: "string",
          enum: ["daily", "weekly", "monthly", "yearly"],
        },
        interval: { type: "integer", minimum: 1, maximum: 365 },
        timezone: { type: "string" },
        weekdays: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 6 },
        },
        count: { type: ["integer", "null"], minimum: 1, maximum: 1000 },
        until: { type: ["string", "null"] },
      },
      required: [
        "frequency",
        "interval",
        "timezone",
        "weekdays",
        "count",
        "until",
      ],
      description:
        "Repeat rule only when explicitly stated. Use the source event IANA timezone; Sunday=0. Until is an inclusive YYYY-MM-DD date. Null count and until means no stated end. Do not expand repeats into separate meetings.",
    },
  },
  required: [
    "title",
    "description",
    "startTime",
    "endTime",
    "timezone",
    "sourceStartLocal",
    "sourceEndLocal",
    "sourceTimezone",
    "alternateStartLocal",
    "alternateTimezone",
    "location",
    "organizer",
    "meetingUrl",
    "notes",
    "confidence",
    "reviewFlags",
    "recurrence",
  ],
};

const meetingBatchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    meetings: {
      type: "array",
      minItems: 1,
      maxItems: 25,
      items: extractedMeetingSchema,
    },
  },
  required: ["meetings"],
};

function meeting(row: Record<string, unknown>) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    allDay: Boolean(row.all_day),
    startDate: row.start_date ? String(row.start_date instanceof Date ? row.start_date.toISOString().slice(0,10) : row.start_date).slice(0,10) : null,
    endDate: row.end_date ? String(row.end_date instanceof Date ? row.end_date.toISOString().slice(0,10) : row.end_date).slice(0,10) : null,
    startTime: row.start_time,
    endTime: row.end_time,
    timezone: row.timezone,
    location: row.location,
    organizer: row.organizer,
    meetingUrl: row.meeting_url,
    notes: row.notes,
    reminderMinutes: row.reminder_minutes,
    reminderMinutes2: row.reminder_minutes_2,
    reminderMinutes3: row.reminder_minutes_3,
    reminderMinutes4: row.reminder_minutes_4,
    color: row.color,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasSourceImage: Boolean(row.scan_source_id),
    seriesId: row.series_id || null,
    recurrence: row.recurrence || null,
  };
}

function webRequest(request) {
  const protocol = request.headers["x-forwarded-proto"] || "https";
  const host = request.headers["x-forwarded-host"] || request.headers.host;
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (Array.isArray(value))
      value.forEach((item) => headers.append(key, item));
    else if (value != null) headers.set(key, String(value));
  }
  return new Request(`${protocol}://${host}${request.url}`, {
    method: request.method,
    headers,
  });
}

async function authenticatedUserId(request) {
  if (!process.env.CLERK_SECRET_KEY) throw new Error("Clerk is not configured");
  const configuredParties = (process.env.AUTHORIZED_PARTIES || "")
    .split(",")
    .map((party) => party.trim())
    .filter(Boolean);
  const parties = [
    "https://smart-meeting-minder.vercel.app",
    "https://meetminder.app",
    "https://www.meetminder.app",
    "https://meetmind.us",
    "https://www.meetmind.us",
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
    "http://localhost:5173",
    ...configuredParties,
  ].filter(Boolean);
  const state = await clerk.authenticateRequest(webRequest(request), {
    authorizedParties: parties,
    acceptsToken: "session_token",
  });
  if (!state.isAuthenticated) return null;
  return state.toAuth().userId || null;
}

const editableFields = {
  startDate: "start_date",
  endDate: "end_date",
  title: "title",
  description: "description",
  startTime: "start_time",
  endTime: "end_time",
  timezone: "timezone",
  location: "location",
  organizer: "organizer",
  meetingUrl: "meeting_url",
  notes: "notes",
  reminderMinutes: "reminder_minutes",
  reminderMinutes2: "reminder_minutes_2",
  reminderMinutes3: "reminder_minutes_3",
  reminderMinutes4: "reminder_minutes_4",
  color: "color",
};

function meetingValues(body, partial = false) {
  const result = {};
  for (const key of Object.keys(editableFields)) {
    if (Object.prototype.hasOwnProperty.call(body || {}, key))
      result[key] = body[key];
  }
  if (!partial && (typeof result.title !== "string" || !result.title.trim()))
    throw new Error("Title is required");
  if (!partial && !result.startTime) throw new Error("Start time is required");
  return result;
}

async function extractMeeting(request, response, userId) {
  const apiKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  const baseUrl = (
    process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || "https://api.openai.com/v1"
  ).replace(/\/$/, "");
  if (!apiKey)
    return response
      .status(503)
      .json({ error: "AI scanning is not configured" });

  const { imageBase64, mimeType, userTimezone } = request.body || {};
  if (typeof imageBase64 !== "string" || !allowedImageTypes.has(mimeType)) {
    return response
      .status(400)
      .json({ error: "Upload a PNG, JPEG, WebP, or GIF image" });
  }
  if (imageBase64.length > 11_000_000) {
    return response
      .status(413)
      .json({ error: "Image is too large; use an image under 8 MB" });
  }
  const imageBytes = Buffer.from(imageBase64, "base64");
  if (!imageBytes.length || imageBytes.length > 8 * 1024 * 1024) {
    return response
      .status(413)
      .json({ error: "Image is too large; use an image under 8 MB" });
  }
  if (!validImageSignature(imageBytes, mimeType)) {
    return response
      .status(400)
      .json({ error: "The file content does not match its image type" });
  }

  const openaiResponse = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-5.6-luna",
      reasoning: { effort: "low" },
      max_output_tokens: 1800,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `Extract EVERY distinct meeting, appointment, or schedule row visible in this image, in top-to-bottom order. Return one array item per distinct event; never merge separate rows. Identify the named person as organizer when appropriate. If no event title is shown, use "Meeting with [person's name]" rather than inventing a generic title. Resolve relative dates using today's date, ${new Date().toISOString().slice(0, 10)}. Return startTime and endTime as ISO 8601 timestamps with the correct UTC offset. Also return the original event wall-clock value without an offset as sourceStartLocal/sourceEndLocal (yyyy-MM-dd'T'HH:mm:ss) and its IANA zone as sourceTimezone. Treat the invitation's stated event timezone as the source, not a separately displayed viewer-local equivalent. If the image explicitly shows an equivalent time in a second timezone, return that wall-clock value as alternateStartLocal and its IANA zone as alternateTimezone. Preserve calendar dates exactly: equivalent times may fall on different dates. Only when the image gives no timezone, use ${validTimezone(userTimezone) ? userTimezone : "UTC"} as sourceTimezone and add a timezone reviewFlag explaining that the timezone was inferred from the user's device. Add a concise reviewFlag for every field that is ambiguous, inferred, partly obscured, or internally inconsistent, including dates with an unclear day/month/year or times with unclear AM/PM. Do not flag optional information merely because it is absent. When an end time, location, URL, alternate time, or other value is not visible, return null and do not guess.`,
            },
            {
              type: "input_image",
              image_url: `data:${mimeType};base64,${imageBase64}`,
              detail: "high",
            },
          ],
        },
      ],
      text: {
        format: {
          type: "json_schema",
          name: "meeting_batch",
          strict: true,
          schema: meetingBatchSchema,
        },
      },
    }),
  });

  const result = await openaiResponse.json();
  if (!openaiResponse.ok) {
    console.error(
      "OpenAI extraction failed",
      openaiResponse.status,
      result?.error?.code || "unknown",
    );
    return response.status(502).json({ error: "AI could not read this image" });
  }

  const outputText =
    result.output_text ||
    result.output
      ?.flatMap((item) => item.content || [])
      .find((item) => item.type === "output_text")?.text;
  if (!outputText)
    return response
      .status(502)
      .json({ error: "AI returned no meeting details" });

  const parsed = JSON.parse(outputText);
  if (!Array.isArray(parsed.meetings) || !parsed.meetings.length) {
    return response.status(502).json({ error: "AI found no meeting details" });
  }

  const localInstant = (value, timezone) => {
    if (
      !value ||
      !validTimezone(timezone) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)
    )
      return null;
    const instant = fromZonedTime(value, timezone);
    return Number.isNaN(instant.getTime()) ? null : instant;
  };
  for (const item of parsed.meetings) {
    if (!Array.isArray(item.reviewFlags)) item.reviewFlags = [];
    if (!item.title) {
      item.reviewFlags.push({
        field: "title",
        reason: "No meeting title was clearly visible.",
      });
    }
    if (!item.sourceStartLocal && !item.startTime) {
      item.reviewFlags.push({
        field: "startTime",
        reason: "No reliable meeting date and start time were found.",
      });
    }
    if (!validTimezone(item.sourceTimezone)) {
      item.reviewFlags.push({
        field: "timezone",
        reason: "The meeting timezone could not be verified.",
      });
    }
    item.reviewFlags = item.reviewFlags.filter(
      (flag, index, flags) =>
        flag?.field &&
        flag?.reason &&
        flags.findIndex(
          (candidate) =>
            candidate?.field === flag.field &&
            candidate?.reason === flag.reason,
        ) === index,
    );
    const sourceStart = localInstant(
      item.sourceStartLocal,
      item.sourceTimezone,
    );
    const alternateStart = localInstant(
      item.alternateStartLocal,
      item.alternateTimezone,
    );
    if (
      sourceStart &&
      alternateStart &&
      Math.abs(sourceStart.getTime() - alternateStart.getTime()) > 5 * 60_000
    ) {
      return response.status(422).json({
        error:
          "The times and timezones shown in this image do not resolve to the same moment. Please enter this meeting manually.",
      });
    }
    const verifiedStart = sourceStart || alternateStart;
    if (verifiedStart) item.startTime = verifiedStart.toISOString();
    const sourceEnd = localInstant(item.sourceEndLocal, item.sourceTimezone);
    if (sourceEnd) item.endTime = sourceEnd.toISOString();
    if (sourceStart && validTimezone(item.sourceTimezone))
      item.timezone = item.sourceTimezone;
  }

  await ensureScanStorageTables();
  await removeExpiredUnlinkedScans(userId);
  const extension = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
  }[mimeType];
  const scanId = randomUUID();
  const stored = await put(
    `scan-sources/${randomUUID()}.${extension}`,
    imageBytes,
    {
      access: "private",
      addRandomSuffix: false,
      contentType: mimeType,
    },
  );
  try {
    await pool.query(
      "INSERT INTO scan_sources (id,owner_id,blob_url,mime_type) VALUES ($1,$2,$3,$4)",
      [scanId, userId, stored.url, mimeType],
    );
  } catch (error) {
    await del(stored.url).catch(() => undefined);
    throw error;
  }
  parsed.meetings.forEach((item) => {
    item.sourceScanId = scanId;
    item.hasSourceImage = true;
  });
  return response.status(200).json(parsed);
}

export default async function handler(request, response) {
  response.setHeader("Cache-Control", "private, no-store, max-age=0");
  response.setHeader("Vary", "Authorization");
  const path = request.url.split("?")[0].replace(/^\/api/, "");

  try {
    if (path === "/healthz") return response.status(200).json({ status: "ok" });
    const publicCalendarFeed = path.match(
      /^\/calendar-subscription\/([A-Za-z0-9_-]{43})\.ics$/,
    );
    if (
      publicCalendarFeed &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      await ensureCalendarFeedTables();
      const tokenHash = calendarFeedTokenHash(publicCalendarFeed[1]);
      const subscription = await pool.query(
        `SELECT user_id FROM calendar_feed_tokens
        WHERE token_hash=$1 AND revoked_at IS NULL`,
        [tokenHash],
      );
      if (!subscription.rowCount)
        return response.status(404).send("Calendar subscription not found");

      const ownerId = subscription.rows[0].user_id;
      await ensureSchedulingTables();
      await materializeSeries(pool, ownerId);
      const [meetings, cancellations, profile] = await Promise.all([
        pool.query(
          `SELECT id,title,description,start_time,end_time,timezone,location,all_day,start_date,end_date,
            meeting_url,notes,series_id,created_at,updated_at
          FROM meetings WHERE calendar_token=$1 ORDER BY start_time,id`,
          [ownerId],
        ),
        pool.query(
          `SELECT event_uid,title,start_time,end_time,timezone,all_day,start_date,end_date,cancelled_at
          FROM calendar_feed_cancellations WHERE owner_id=$1
          ORDER BY cancelled_at,event_uid`,
          [ownerId],
        ),
        pool.query(
          "SELECT display_name,timezone FROM scheduling_profiles WHERE user_id=$1",
          [ownerId],
        ),
      ]);
      const calendarName = profile.rows[0]?.display_name?.trim()
        ? profile.rows[0].display_name.trim()
        : "MeetMinder Calendar";
      const calendarTimezone = profile.rows[0]?.timezone || "UTC";
      const feed = buildCalendarFeed(
        meetings.rows,
        cancellations.rows,
        calendarName,
        calendarTimezone,
      );
      response.setHeader("Content-Type", "text/calendar; charset=utf-8");
      response.setHeader(
        "Content-Disposition",
        'inline; filename="meetminder-calendar.ics"',
      );
      response.setHeader(
        "Cache-Control",
        "private, no-cache, no-store, must-revalidate, max-age=0, s-maxage=0",
      );
      response.setHeader("CDN-Cache-Control", "no-store");
      response.setHeader("Vercel-CDN-Cache-Control", "no-store");
      response.setHeader("Pragma", "no-cache");
      response.setHeader("Expires", "0");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("X-Robots-Tag", "noindex, nofollow");
      if (request.method === "HEAD") return response.status(200).end();
      return response.status(200).send(feed);
    }
    if (path === "/push/vapid-key" && request.method === "GET")
      return response.status(200).json(ensureVapidConfiguration());
    if (path === "/push/send-reminders" && request.method === "GET") {
      const cronSecret = requireSecret("CRON_SECRET");
      const isCron = request.headers.authorization === `Bearer ${cronSecret}`;
      if (!isCron && !(await authenticatedUserId(request)))
        return response.status(401).json({ error: "Unauthorized" });
      const sent = await sendPushReminders();
      console.log("Push reminder run completed", { sent });
      return response.status(200).json({ success: true, sent });
    }

    const publicBooking = path.match(/^\/booking\/([^/]+)$/);
    const publicSlots = path.match(/^\/booking\/([^/]+)\/slots$/);
    if (publicSlots && request.method === "GET") {
      const profile = await getProfileBySlug(
        decodeURIComponent(publicSlots[1]),
      );
      if (!profile)
        return response.status(404).json({ error: "Booking page not found" });
      const slots = await availableSlots(
        profile,
        new Date(),
        Number(request.query?.days || 30),
      );
      return response
        .status(200)
        .json({ profile: publicProfile(profile), slots });
    }
    if (publicBooking && request.method === "GET") {
      const profile = await getProfileBySlug(
        decodeURIComponent(publicBooking[1]),
      );
      if (!profile)
        return response.status(404).json({ error: "Booking page not found" });
      return response.status(200).json(publicProfile(profile));
    }
    if (publicBooking && request.method === "POST") {
      const profile = await getProfileBySlug(
        decodeURIComponent(publicBooking[1]),
      );
      if (!profile)
        return response.status(404).json({ error: "Booking page not found" });
      await ensurePushTables();
      const { startTime, guestName, guestEmail, guestTimezone, notes } =
        request.body || {};
      if (!startTime || !guestName?.trim() || !guestEmail?.includes("@"))
        return response
          .status(400)
          .json({ error: "Name, email, and a time are required" });
      const allowed = await availableSlots(profile, new Date(), 60);
      const selected = allowed.find(
        (slot) => slot.startTime === new Date(startTime).toISOString(),
      );
      if (!selected)
        return response
          .status(409)
          .json({ error: "That time is no longer available" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          profile.user_id,
        ]);
        if (profile.max_bookings_per_day) {
          const ownerDate = formatInTimeZone(
            selected.startTime,
            profile.timezone,
            "yyyy-MM-dd",
          );
          const dayStart = fromZonedTime(
            `${ownerDate}T00:00:00`,
            profile.timezone,
          );
          const nextDate = addDays(new Date(`${ownerDate}T12:00:00Z`), 1)
            .toISOString()
            .slice(0, 10);
          const dayEnd = fromZonedTime(
            `${nextDate}T00:00:00`,
            profile.timezone,
          );
          const dailyCount = await client.query(
            "SELECT COUNT(*)::int AS count FROM bookings WHERE owner_id = $1 AND start_time >= $2 AND start_time < $3",
            [profile.user_id, dayStart.toISOString(), dayEnd.toISOString()],
          );
          if (dailyCount.rows[0].count >= profile.max_bookings_per_day) {
            await client.query("ROLLBACK");
            return response
              .status(409)
              .json({ error: "This day has reached its booking limit" });
          }
        }
        const conflict = await client.query(
          "SELECT 1 FROM meetings WHERE all_day = FALSE AND calendar_token = $1 AND start_time < ($2::timestamptz + ($4::int * interval '1 minute')) AND COALESCE(end_time, start_time + interval '30 minutes') > ($3::timestamptz - ($4::int * interval '1 minute')) LIMIT 1",
          [
            profile.user_id,
            selected.endTime,
            selected.startTime,
            Number(profile.buffer_minutes || 0),
          ],
        );
        if (conflict.rowCount) {
          await client.query("ROLLBACK");
          return response
            .status(409)
            .json({ error: "That time was just booked" });
        }
        const inserted = await client.query(
          "INSERT INTO meetings (calendar_token,title,description,start_time,end_time,timezone,organizer,notes,color) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
          [
            profile.user_id,
            `Meeting with ${guestName.trim()}`,
            notes || `Booked by ${guestEmail}`,
            selected.startTime,
            selected.endTime,
            profile.timezone,
            guestName.trim(),
            `Guest: ${guestEmail}${guestTimezone ? ` • ${guestTimezone}` : ""}${notes ? `\n${notes}` : ""}`,
            "#10b981",
          ],
        );
        const manageToken = randomUUID();
        await client.query(
          "INSERT INTO bookings (id,owner_id,meeting_id,guest_name,guest_email,guest_timezone,notes,start_time,end_time,manage_token) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            randomUUID(),
            profile.user_id,
            inserted.rows[0].id,
            guestName.trim(),
            guestEmail.trim(),
            guestTimezone || null,
            notes || null,
            selected.startTime,
            selected.endTime,
            manageToken,
          ],
        );
        await client.query(
          `INSERT INTO user_notifications (user_id,type,title,body,meeting_id,dedupe_key)
          VALUES ($1,'booking',$2,$3,$4,$5) ON CONFLICT (dedupe_key) DO NOTHING`,
          [
            profile.user_id,
            "New meeting booked",
            `${guestName.trim()} booked ${formatInTimeZone(selected.startTime, profile.timezone, "MMM d, yyyy 'at' h:mm a zzz")}`,
            inserted.rows[0].id,
            `booking:${inserted.rows[0].id}`,
          ],
        );
        await client.query("COMMIT");
        return response.status(201).json({
          success: true,
          meeting: meeting(inserted.rows[0]),
          ownerTimezone: profile.timezone,
          manageToken,
        });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    const bookingManagement = path.match(/^\/booking-management\/([^/]+)$/);
    const bookingManagementSlots = path.match(
      /^\/booking-management\/([^/]+)\/slots$/,
    );
    if (
      (bookingManagement || bookingManagementSlots) &&
      request.method === "GET"
    ) {
      await ensureSchedulingTables();
      const token = decodeURIComponent(
        (bookingManagementSlots || bookingManagement)[1],
      );
      const result = await pool.query(
        `SELECT booking.*, profile.user_id, profile.slug, profile.display_name, profile.timezone,
        profile.duration_minutes, profile.buffer_minutes, profile.always_available,
        profile.max_bookings_per_day, profile.availability, profile.blackouts
        FROM bookings booking JOIN scheduling_profiles profile ON profile.user_id = booking.owner_id
        WHERE booking.manage_token = $1 AND booking.meeting_id IS NOT NULL`,
        [token],
      );
      if (!result.rowCount)
        return response
          .status(404)
          .json({ error: "Rescheduling link not found" });
      const booking = result.rows[0];
      if (new Date(booking.start_time) <= new Date())
        return response.status(410).json({
          error:
            "This meeting has started or passed and can no longer be rescheduled",
        });
      const payload = {
        profile: publicProfile(booking),
        booking: {
          guestName: booking.guest_name,
          startTime: booking.start_time,
          endTime: booking.end_time,
        },
      };
      if (bookingManagementSlots) {
        payload.slots = await availableSlots(
          booking,
          new Date(),
          Number(request.query?.days || 30),
          { meetingId: booking.meeting_id, bookingId: booking.id },
        );
      }
      return response.status(200).json(payload);
    }
    if (
      bookingManagement &&
      (request.method === "POST" || request.method === "PUT")
    ) {
      await ensureSchedulingTables();
      const token = decodeURIComponent(bookingManagement[1]);
      const initial = await pool.query(
        `SELECT booking.*, profile.user_id, profile.slug, profile.display_name, profile.timezone,
        profile.duration_minutes, profile.buffer_minutes, profile.always_available,
        profile.max_bookings_per_day, profile.availability, profile.blackouts
        FROM bookings booking JOIN scheduling_profiles profile ON profile.user_id = booking.owner_id
        WHERE booking.manage_token = $1 AND booking.meeting_id IS NOT NULL`,
        [token],
      );
      if (!initial.rowCount)
        return response
          .status(404)
          .json({ error: "Rescheduling link not found" });
      if (new Date(initial.rows[0].start_time) <= new Date())
        return response
          .status(410)
          .json({ error: "This meeting can no longer be rescheduled" });
      const requestedStart = request.body?.startTime;
      if (!requestedStart)
        return response.status(400).json({ error: "Choose a new time" });
      const allowed = await availableSlots(initial.rows[0], new Date(), 60, {
        meetingId: initial.rows[0].meeting_id,
        bookingId: initial.rows[0].id,
      });
      const selected = allowed.find(
        (slot) => slot.startTime === new Date(requestedStart).toISOString(),
      );
      if (!selected)
        return response
          .status(409)
          .json({ error: "That time is no longer available" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          initial.rows[0].owner_id,
        ]);
        const locked = await client.query(
          "SELECT * FROM bookings WHERE manage_token = $1 AND meeting_id IS NOT NULL FOR UPDATE",
          [token],
        );
        if (
          !locked.rowCount ||
          new Date(locked.rows[0].start_time) <= new Date()
        ) {
          await client.query("ROLLBACK");
          return response
            .status(410)
            .json({ error: "This meeting can no longer be rescheduled" });
        }
        const current = locked.rows[0];
        const profile = initial.rows[0];
        if (profile.max_bookings_per_day) {
          const ownerDate = formatInTimeZone(
            selected.startTime,
            profile.timezone,
            "yyyy-MM-dd",
          );
          const dayStart = fromZonedTime(
            `${ownerDate}T00:00:00`,
            profile.timezone,
          );
          const nextDate = addDays(new Date(`${ownerDate}T12:00:00Z`), 1)
            .toISOString()
            .slice(0, 10);
          const dayEnd = fromZonedTime(
            `${nextDate}T00:00:00`,
            profile.timezone,
          );
          const count = await client.query(
            "SELECT COUNT(*)::int AS count FROM bookings WHERE owner_id = $1 AND id <> $2 AND start_time >= $3 AND start_time < $4",
            [
              profile.user_id,
              current.id,
              dayStart.toISOString(),
              dayEnd.toISOString(),
            ],
          );
          if (count.rows[0].count >= profile.max_bookings_per_day) {
            await client.query("ROLLBACK");
            return response
              .status(409)
              .json({ error: "This day has reached its booking limit" });
          }
        }
        const conflict = await client.query(
          "SELECT 1 FROM meetings WHERE all_day = FALSE AND calendar_token = $1 AND id <> $2 AND start_time < ($3::timestamptz + ($5::int * interval '1 minute')) AND COALESCE(end_time, start_time + interval '30 minutes') > ($4::timestamptz - ($5::int * interval '1 minute')) LIMIT 1",
          [
            profile.user_id,
            current.meeting_id,
            selected.endTime,
            selected.startTime,
            Number(profile.buffer_minutes || 0),
          ],
        );
        if (conflict.rowCount) {
          await client.query("ROLLBACK");
          return response
            .status(409)
            .json({ error: "That time was just booked" });
        }
        await client.query(
          "UPDATE meetings SET start_time = $1, end_time = $2, timezone = $3, updated_at = NOW() WHERE id = $4 AND calendar_token = $5",
          [
            selected.startTime,
            selected.endTime,
            profile.timezone,
            current.meeting_id,
            profile.user_id,
          ],
        );
        await client.query(
          "UPDATE bookings SET start_time = $1, end_time = $2 WHERE id = $3",
          [selected.startTime, selected.endTime, current.id],
        );
        await client.query("COMMIT");
        return response.status(200).json({
          success: true,
          profile: publicProfile(profile),
          booking: {
            guestName: current.guest_name,
            startTime: selected.startTime,
            endTime: selected.endTime,
          },
        });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    const publicPoll = path.match(/^\/polls\/([^/]+)$/);
    const pollResponse = path.match(/^\/polls\/([^/]+)\/responses$/);
    if (publicPoll && request.method === "GET") {
      await ensureSchedulingTables();
      const result = await pool.query(
        "SELECT * FROM scheduling_polls WHERE slug = $1",
        [decodeURIComponent(publicPoll[1])],
      );
      if (!result.rowCount)
        return response.status(404).json({ error: "Poll not found" });
      const responses = await pool.query(
        "SELECT selections FROM poll_responses WHERE poll_id = $1",
        [result.rows[0].id],
      );
      return response
        .status(200)
        .json(pollPayload(result.rows[0], responses.rows));
    }
    if (pollResponse && request.method === "POST") {
      await ensureSchedulingTables();
      const poll = await pool.query(
        "SELECT * FROM scheduling_polls WHERE slug = $1",
        [decodeURIComponent(pollResponse[1])],
      );
      if (!poll.rowCount || poll.rows[0].status !== "open")
        return response.status(404).json({ error: "This poll is not open" });
      const {
        participantName,
        participantEmail,
        participantTimezone,
        selections,
      } = request.body || {};
      const valid =
        Array.isArray(selections) &&
        selections.filter((option) => poll.rows[0].options.includes(option));
      if (!participantName?.trim() || !valid?.length)
        return response.status(400).json({
          error: "Your name and at least one available time are required",
        });
      await pool.query(
        "INSERT INTO poll_responses (id,poll_id,participant_name,participant_email,participant_timezone,selections) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          randomUUID(),
          poll.rows[0].id,
          participantName.trim(),
          participantEmail || null,
          participantTimezone || null,
          JSON.stringify(valid),
        ],
      );
      return response.status(201).json({ success: true });
    }

    const userId = await authenticatedUserId(request);
    if (!userId)
      return response.status(401).json({ error: "Sign in required" });

    if (path === "/countdown-settings" && request.method === "GET") {
      await ensureCountdownTables();
      const current = await pool.query(
        `SELECT enabled,start_minutes,privacy_mode
        FROM countdown_settings WHERE user_id=$1`,
        [userId],
      );
      const row = current.rows[0];
      return response.status(200).json({
        enabled: Boolean(row?.enabled),
        startMinutes: Number(row?.start_minutes || 120),
        privacyMode: row?.privacy_mode === "private" ? "private" : "title",
      });
    }

    if (path === "/countdown-settings" && request.method === "PUT") {
      await ensureCountdownTables();
      const enabled = request.body?.enabled === true;
      const requestedStart = Number(request.body?.startMinutes);
      const startMinutes = [60, 120, 240, 480, 1440].includes(requestedStart)
        ? requestedStart
        : 120;
      const privacyMode =
        request.body?.privacyMode === "private" ? "private" : "title";
      await pool.query(
        `INSERT INTO countdown_settings
          (user_id,enabled,start_minutes,privacy_mode,updated_at)
        VALUES ($1,$2,$3,$4,NOW())
        ON CONFLICT (user_id) DO UPDATE SET
          enabled=EXCLUDED.enabled,start_minutes=EXCLUDED.start_minutes,
          privacy_mode=EXCLUDED.privacy_mode,updated_at=NOW()`,
        [userId, enabled, startMinutes, privacyMode],
      );
      return response.status(200).json({ enabled, startMinutes, privacyMode });
    }

    if (path === "/calendar-subscription" && request.method === "GET") {
      await ensureCalendarFeedTables();
      const current = await pool.query(
        `SELECT created_at,updated_at,encrypted_link FROM calendar_feed_tokens
        WHERE user_id=$1 AND revoked_at IS NULL`,
        [userId],
      );
      return response.status(200).json({
        feedUrl: current.rows[0]?.encrypted_link
          ? decryptCalendarLink(current.rows[0].encrypted_link, userId)
          : null,
        active: Boolean(current.rowCount),
        createdAt: current.rows[0]?.created_at || null,
        updatedAt: current.rows[0]?.updated_at || null,
      });
    }
    if (path === "/calendar-subscription" && request.method === "POST") {
      await ensureCalendarFeedTables();
      const token = randomBytes(32).toString("base64url");
      const tokenHash = calendarFeedTokenHash(token);
      const forwardedProto = String(
        request.headers["x-forwarded-proto"] || "https",
      ).split(",")[0];
      const forwardedHost = String(
        request.headers["x-forwarded-host"] || request.headers.host || "",
      ).split(",")[0];
      const origin =
        process.env.VERCEL_ENV === "production"
          ? "https://www.meetminder.app"
          : `${forwardedProto}://${forwardedHost}`;
      const feedUrl = `${origin}/api/calendar-subscription/${token}.ics`;
      const current = await pool.query(
        `INSERT INTO calendar_feed_tokens
          (user_id,token_hash,encrypted_link,created_at,updated_at,revoked_at)
        VALUES ($1,$2,$3,NOW(),NOW(),NULL)
        ON CONFLICT (user_id) DO UPDATE SET
          token_hash=EXCLUDED.token_hash,encrypted_link=EXCLUDED.encrypted_link,updated_at=NOW(),revoked_at=NULL
        RETURNING created_at,updated_at`,
        [userId, tokenHash, encryptCalendarLink(feedUrl, userId)],
      );
      return response.status(201).json({
        active: true,
        createdAt: current.rows[0].created_at,
        updatedAt: current.rows[0].updated_at,
        feedUrl,
      });
    }
    if (path === "/calendar-subscription" && request.method === "PUT") {
      await ensureCalendarFeedTables();
      const feedUrl =
        typeof request.body?.feedUrl === "string"
          ? request.body.feedUrl.trim()
          : "";
      const token = calendarLinkToken(feedUrl);
      if (!token)
        return response
          .status(400)
          .json({ error: "Enter a valid calendar subscription link." });
      const current = await pool.query(
        `UPDATE calendar_feed_tokens SET encrypted_link=$3
         WHERE user_id=$1 AND token_hash=$2 AND revoked_at IS NULL
         RETURNING created_at,updated_at`,
        [
          userId,
          calendarFeedTokenHash(token),
          encryptCalendarLink(feedUrl, userId),
        ],
      );
      if (!current.rowCount)
        return response
          .status(400)
          .json({
            error: "This link does not match your active subscription.",
          });
      return response
        .status(200)
        .json({
          active: true,
          feedUrl,
          createdAt: current.rows[0].created_at,
          updatedAt: current.rows[0].updated_at,
        });
    }
    if (path === "/calendar-subscription" && request.method === "DELETE") {
      await ensureCalendarFeedTables();
      await pool.query(
        `UPDATE calendar_feed_tokens
        SET revoked_at=NOW(),updated_at=NOW(),encrypted_link=NULL WHERE user_id=$1`,
        [userId],
      );
      return response.status(200).json({ active: false });
    }

    if (path.startsWith("/meetings")) await ensureImportTables(pool);
    if (
      (path === "/meetings/import-preview" || path === "/meetings/import") &&
      request.method === "POST"
    ) {
      const { text, timezone, selectedUids, confirmed } = request.body || {};
      const preview = parseIcs(text, timezone);
      if (path === "/meetings/import-preview") {
        const prior = await pool.query(
          "SELECT uid FROM calendar_imports WHERE owner_id=$1 AND uid=ANY($2::text[])",
          [userId, preview.events.map((event) => event.uid)],
        );
        const imported = new Set(prior.rows.map((row) => row.uid));
        return response.status(200).json({
          ...preview,
          events: preview.events.map((event) => ({
            ...event,
            alreadyImported: imported.has(event.uid),
          })),
        });
      }
      if (
        confirmed !== true ||
        !Array.isArray(selectedUids) ||
        !selectedUids.length ||
        selectedUids.length > 200
      )
        return response.status(400).json({
          error: "Review the preview and confirm which events to import.",
        });
      const selected = new Set(selectedUids);
      const events = preview.events.filter((event) => selected.has(event.uid));
      if (events.length !== selected.size)
        return response.status(400).json({
          error: "Some selected entries are no longer valid. Preview again.",
        });
      return response
        .status(200)
        .json(await importEvents(pool, userId, events));
    }

    if (path === "/push/subscribe" && request.method === "POST") {
      await ensurePushTables();
      const { endpoint, keys } = request.body || {};
      if (!endpoint || !keys?.p256dh || !keys?.auth)
        return response
          .status(400)
          .json({ error: "Invalid push subscription" });
      await pool.query(
        `INSERT INTO push_subscriptions (endpoint, calendar_token, p256dh, auth)
        VALUES ($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET calendar_token=EXCLUDED.calendar_token,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth`,
        [endpoint, userId, keys.p256dh, keys.auth],
      );
      return response.status(200).json({ success: true });
    }
    if (path === "/push/unsubscribe" && request.method === "POST") {
      await ensurePushTables();
      const endpoint = request.body?.endpoint;
      if (endpoint)
        await pool.query(
          "DELETE FROM push_subscriptions WHERE endpoint = $1 AND calendar_token = $2",
          [endpoint, userId],
        );
      return response.status(200).json({ success: true });
    }

    if (path === "/notifications" && request.method === "GET") {
      await ensurePushTables();
      const result = await pool.query(
        `SELECT id,type,title,body,meeting_id,created_at,read_at
        FROM user_notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [userId],
      );
      return response.status(200).json({
        notifications: result.rows.map((row) => ({
          id: String(row.id),
          type: row.type,
          title: row.title,
          body: row.body,
          meetingId: row.meeting_id,
          createdAt: row.created_at,
          readAt: row.read_at,
        })),
        unreadCount: result.rows.filter((row) => !row.read_at).length,
      });
    }
    if (path === "/notifications/read" && request.method === "POST") {
      await ensurePushTables();
      await pool.query(
        "UPDATE user_notifications SET read_at = COALESCE(read_at, NOW()) WHERE user_id = $1 AND read_at IS NULL",
        [userId],
      );
      return response.status(200).json({ success: true });
    }

    if (path === "/received-bookings" && request.method === "GET") {
      await ensureSchedulingTables();
      const result = await pool.query(
        `SELECT booking.id,booking.meeting_id,booking.guest_name,booking.guest_email,
          booking.guest_timezone,booking.notes,booking.start_time,booking.end_time,booking.created_at,
          profile.timezone AS owner_timezone
        FROM bookings booking
        JOIN scheduling_profiles profile ON profile.user_id=booking.owner_id
        WHERE booking.owner_id=$1 AND booking.meeting_id IS NOT NULL
        ORDER BY booking.start_time`,
        [userId],
      );
      return response.status(200).json(
        result.rows.map((row) => ({
          id: row.id,
          meetingId: row.meeting_id,
          guestName: row.guest_name,
          guestEmail: row.guest_email,
          guestTimezone: row.guest_timezone,
          ownerTimezone: row.owner_timezone,
          notes: row.notes,
          startTime: row.start_time,
          endTime: row.end_time,
          createdAt: row.created_at,
        })),
      );
    }

    if (path === "/guest-bookings" && request.method === "GET") {
      await ensureSchedulingTables();
      const clerkUser = await clerk.users.getUser(userId);
      const verifiedEmails = clerkUser.emailAddresses
        .filter((item) => item.verification?.status === "verified")
        .map((item) => item.emailAddress.toLowerCase());
      if (!verifiedEmails.length)
        return response
          .status(403)
          .json({ error: "Verify your account email to recover bookings" });
      const result = await pool.query(
        `SELECT booking.id, booking.manage_token, booking.start_time, booking.end_time,
        booking.guest_name, booking.guest_email, profile.display_name, profile.timezone
        FROM bookings booking JOIN scheduling_profiles profile ON profile.user_id = booking.owner_id
        WHERE LOWER(booking.guest_email) = ANY($1::text[]) AND booking.meeting_id IS NOT NULL
        ORDER BY booking.start_time`,
        [verifiedEmails],
      );
      return response.status(200).json(
        result.rows.map((row) => ({
          id: row.id,
          manageToken: row.manage_token,
          guestName: row.guest_name,
          guestEmail: row.guest_email,
          hostName: row.display_name,
          ownerTimezone: row.timezone,
          startTime: row.start_time,
          endTime: row.end_time,
        })),
      );
    }

    if (path === "/scheduling/profile" && request.method === "GET") {
      await ensureSchedulingTables();
      const existing = await pool.query(
        "SELECT * FROM scheduling_profiles WHERE user_id = $1",
        [userId],
      );
      if (!existing.rowCount) return response.status(200).json(null);
      const row = existing.rows[0];
      const availability = row.always_available
        ? defaultAvailability.map((item) => ({
            ...item,
            enabled: true,
            allDay: true,
            start: "00:00",
            end: "24:00",
          }))
        : (row.availability || []).map((item) => ({
            ...item,
            allDay: Boolean(item.allDay),
          }));
      return response.status(200).json({
        ...publicProfile(row),
        availability,
        maxBookingsPerDay: row.max_bookings_per_day,
        blackouts: row.blackouts,
      });
    }
    if (path === "/scheduling/profile" && request.method === "PUT") {
      await ensureSchedulingTables();
      const body = request.body || {};
      if (!body.displayName?.trim() || !validTimezone(body.timezone))
        return response
          .status(400)
          .json({ error: "A display name and valid timezone are required" });
      const baseSlug = slugify(body.slug || body.displayName);
      const current = await pool.query(
        "SELECT slug FROM scheduling_profiles WHERE user_id = $1",
        [userId],
      );
      let slug = current.rows[0]?.slug || baseSlug;
      if (!current.rowCount || (body.slug && body.slug !== slug)) {
        slug = baseSlug;
        const taken = await pool.query(
          `SELECT 1 FROM scheduling_profiles WHERE slug = $1 AND user_id <> $2
          UNION ALL SELECT 1 FROM scheduling_profile_aliases WHERE alias = $1 AND user_id <> $2 LIMIT 1`,
          [slug, userId],
        );
        if (taken.rowCount)
          slug = `${slug}-${Math.random().toString(36).slice(2, 7)}`;
      }
      const availability = Array.isArray(body.availability)
        ? body.availability.map((item) => ({
            day: Number(item.day),
            enabled: Boolean(item.enabled),
            allDay: Boolean(item.allDay),
            start: item.allDay ? "00:00" : item.start,
            end: item.allDay ? "24:00" : item.end,
          }))
        : defaultAvailability;
      const maxBookingsPerDay = [1, 2, 3, 4, 5].includes(
        Number(body.maxBookingsPerDay),
      )
        ? Number(body.maxBookingsPerDay)
        : null;
      const blackouts = normalizeBlackouts(body.blackouts);
      if (current.rowCount && current.rows[0].slug !== slug) {
        await pool.query(
          "DELETE FROM scheduling_profile_aliases WHERE alias = $1 AND user_id = $2",
          [slug, userId],
        );
        await pool.query(
          "INSERT INTO scheduling_profile_aliases (alias,user_id) VALUES ($1,$2) ON CONFLICT (alias) DO NOTHING",
          [current.rows[0].slug, userId],
        );
      }
      const bufferMinutes = normalizeBufferMinutes(body.bufferMinutes);
      const result = await pool.query(
        `INSERT INTO scheduling_profiles (user_id,slug,display_name,timezone,duration_minutes,buffer_minutes,availability,always_available,max_bookings_per_day,blackouts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (user_id) DO UPDATE SET slug=EXCLUDED.slug,display_name=EXCLUDED.display_name,timezone=EXCLUDED.timezone,duration_minutes=EXCLUDED.duration_minutes,buffer_minutes=EXCLUDED.buffer_minutes,availability=EXCLUDED.availability,always_available=EXCLUDED.always_available,max_bookings_per_day=EXCLUDED.max_bookings_per_day,blackouts=EXCLUDED.blackouts,updated_at=NOW() RETURNING *`,
        [
          userId,
          slug,
          body.displayName.trim(),
          body.timezone,
          Math.max(15, Math.min(180, Number(body.durationMinutes || 30))),
          bufferMinutes,
          JSON.stringify(availability),
          false,
          maxBookingsPerDay,
          JSON.stringify(blackouts),
        ],
      );
      const row = result.rows[0];
      return response.status(200).json({
        ...publicProfile(row),
        availability: row.availability,
        maxBookingsPerDay: row.max_bookings_per_day,
        blackouts: row.blackouts,
      });
    }
    if (path === "/scheduling/polls" && request.method === "GET") {
      await ensureSchedulingTables();
      const polls = await pool.query(
        "SELECT * FROM scheduling_polls WHERE owner_id = $1 ORDER BY created_at DESC",
        [userId],
      );
      const output = [];
      for (const row of polls.rows) {
        const responses = await pool.query(
          "SELECT selections FROM poll_responses WHERE poll_id = $1",
          [row.id],
        );
        output.push(pollPayload(row, responses.rows));
      }
      return response.status(200).json(output);
    }
    if (path === "/scheduling/polls" && request.method === "POST") {
      await ensureSchedulingTables();
      const { title, description, timezone, durationMinutes, options } =
        request.body || {};
      const normalized = Array.isArray(options)
        ? [
            ...new Set(options.map((item) => new Date(item).toISOString())),
          ].sort()
        : [];
      if (!title?.trim() || !validTimezone(timezone) || normalized.length < 2)
        return response.status(400).json({
          error: "Title, timezone, and at least two times are required",
        });
      const id = randomUUID();
      const slug = `${slugify(title)}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await pool.query(
        "INSERT INTO scheduling_polls (id,owner_id,slug,title,description,timezone,duration_minutes,options) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [
          id,
          userId,
          slug,
          title.trim(),
          description || null,
          timezone,
          Number(durationMinutes || 30),
          JSON.stringify(normalized),
        ],
      );
      return response.status(201).json(pollPayload(result.rows[0]));
    }
    const finalizePoll = path.match(/^\/scheduling\/polls\/([^/]+)\/finalize$/);
    if (finalizePoll && request.method === "POST") {
      await ensureSchedulingTables();
      const poll = await pool.query(
        "SELECT * FROM scheduling_polls WHERE id = $1 AND owner_id = $2",
        [finalizePoll[1], userId],
      );
      if (!poll.rowCount || poll.rows[0].status !== "open")
        return response.status(404).json({ error: "Open poll not found" });
      const startTime = new Date(request.body?.startTime).toISOString();
      if (!poll.rows[0].options.includes(startTime))
        return response.status(400).json({ error: "Choose a proposed time" });
      const endTime = addMinutes(
        new Date(startTime),
        poll.rows[0].duration_minutes,
      ).toISOString();
      const conflict = await pool.query(
        "SELECT 1 FROM meetings WHERE all_day = FALSE AND calendar_token=$1 AND start_time < $2 AND COALESCE(end_time,start_time + interval '30 minutes') > $3 LIMIT 1",
        [userId, endTime, startTime],
      );
      if (conflict.rowCount)
        return response
          .status(409)
          .json({ error: "That time now conflicts with your calendar" });
      const inserted = await pool.query(
        "INSERT INTO meetings (calendar_token,title,description,start_time,end_time,timezone,notes,color) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
        [
          userId,
          poll.rows[0].title,
          poll.rows[0].description,
          startTime,
          endTime,
          poll.rows[0].timezone,
          "Confirmed from a MeetMind group poll",
          "#8b5cf6",
        ],
      );
      await pool.query(
        "UPDATE scheduling_polls SET status='finalized',final_start=$1,meeting_id=$2 WHERE id=$3",
        [startTime, inserted.rows[0].id, poll.rows[0].id],
      );
      return response
        .status(200)
        .json({ success: true, meeting: meeting(inserted.rows[0]) });
    }

    if (path === "/ai/extract-meeting" && request.method === "POST") {
      return await extractMeeting(request, response, userId);
    }

    const scanSourceMatch = path.match(/^\/scan-sources\/([^/]+)$/);
    if (scanSourceMatch && request.method === "DELETE") {
      await ensureScanStorageTables();
      const removed = await pool.query(
        `DELETE FROM scan_sources source
        WHERE source.id=$1 AND source.owner_id=$2
          AND NOT EXISTS (SELECT 1 FROM meetings WHERE scan_source_id=source.id)
        RETURNING blob_url`,
        [decodeURIComponent(scanSourceMatch[1]), userId],
      );
      if (removed.rowCount) await del(removed.rows[0].blob_url);
      return response
        .status(200)
        .json({ success: true, deleted: Boolean(removed.rowCount) });
    }

    const sourceImageMatch = path.match(/^\/meetings\/(\d+)\/source-image$/);
    if (sourceImageMatch && request.method === "GET") {
      await ensureScanStorageTables();
      const result = await pool.query(
        `SELECT source.blob_url,source.mime_type
        FROM meetings meeting JOIN scan_sources source ON source.id=meeting.scan_source_id
        WHERE meeting.id=$1 AND meeting.calendar_token=$2 AND source.owner_id=$2`,
        [Number(sourceImageMatch[1]), userId],
      );
      if (!result.rowCount)
        return response.status(404).json({ error: "Original scan not found" });
      const stored = await get(result.rows[0].blob_url, { access: "private" });
      if (!stored || stored.statusCode !== 200 || !stored.stream)
        return response.status(404).json({ error: "Original scan not found" });
      response.setHeader("Content-Type", result.rows[0].mime_type);
      response.setHeader("Content-Disposition", "inline");
      response.setHeader("Cache-Control", "private, no-store, max-age=0");
      response.setHeader("X-Content-Type-Options", "nosniff");
      return Readable.fromWeb(stored.stream).pipe(response);
    }

    if (path === "/meetings" && request.method === "GET") {
      await materializeSeries(pool, userId);
      const result = await pool.query(
        "SELECT * FROM meetings WHERE calendar_token = $1 ORDER BY start_time",
        [userId],
      );
      return response.status(200).json(result.rows.map(meeting));
    }

    if (path === "/meetings" && request.method === "POST") {
      await ensureScanStorageTables();
      await ensureRecurrenceTables(pool);
      const values = meetingValues(request.body);
      const keys = Object.keys(values);
      const sourceScanId =
        typeof request.body?.sourceScanId === "string"
          ? request.body.sourceScanId
          : null;
      if (sourceScanId) {
        const source = await pool.query(
          "SELECT 1 FROM scan_sources WHERE id=$1 AND owner_id=$2",
          [sourceScanId, userId],
        );
        if (!source.rowCount)
          return response.status(400).json({ error: "Invalid original scan" });
      }
      if (request.body?.recurrence) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const row = await createSeries(
            client,
            userId,
            { ...values, sourceScanId },
            request.body.recurrence,
          );
          await client.query("COMMIT");
          return response.status(201).json(meeting(row));
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      const columns = [
        "calendar_token",
        ...keys.map((key) => editableFields[key]),
        ...(sourceScanId ? ["scan_source_id"] : []),
      ];
      const params = [
        userId,
        ...keys.map((key) => values[key]),
        ...(sourceScanId ? [sourceScanId] : []),
      ];
      const placeholders = params.map((_, index) => `$${index + 1}`);
      const result = await pool.query(
        `INSERT INTO meetings (${columns.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`,
        params,
      );
      return response.status(201).json(meeting(result.rows[0]));
    }

    const seriesMatch = path.match(/^\/meetings\/(\d+)\/series$/);
    if (seriesMatch && request.method === "POST") {
      await ensureRecurrenceTables(pool);
      await ensureCalendarFeedTables();
      const { action, scope } = request.body || {};
      if (
        !["update", "delete"].includes(action) ||
        !["all", "future"].includes(scope)
      )
        return response.status(400).json({ error: "Invalid series action" });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const found = await client.query(
          "SELECT * FROM meetings WHERE id=$1 AND calendar_token=$2",
          [Number(seriesMatch[1]), userId],
        );
        if (!found.rowCount) {
          await client.query("ROLLBACK");
          return response.status(404).json({ error: "Meeting not found" });
        }
        let selected = found.rows[0];
        const series = selected.series_id
          ? (
              await client.query(
                "SELECT * FROM meeting_series WHERE id=$1 AND owner_id=$2 FOR UPDATE",
                [selected.series_id, userId],
              )
            ).rows[0]
          : null;
        const locked = await client.query(
          "SELECT * FROM meetings WHERE id=$1 AND calendar_token=$2 FOR UPDATE",
          [selected.id, userId],
        );
        if (!locked.rowCount)
          throw new RecurrenceError(
            "This occurrence changed in another window. Refresh before editing.",
          );
        selected = locked.rows[0];
        let replacement = null;
        if (action === "update") {
          const values = meetingValues(request.body.meeting);
          // Preserve the series' first date when editing the entire series from
          // a later occurrence; shift by the reviewed local calendar delta.
          if (series && scope === "all") {
            const zone =
              request.body.recurrence?.timezone || series.rule.timezone;
            const wall = (value) =>
              Date.parse(
                formatInTimeZone(value, zone, "yyyy-MM-dd'T'HH:mm:ss") + "Z",
              );
            const duration = values.endTime
              ? Date.parse(values.endTime) - Date.parse(values.startTime)
              : null;
            const shifted = new Date(
              wall(series.template.startTime) +
                wall(values.startTime) -
                wall(selected.start_time),
            )
              .toISOString()
              .slice(0, 19);
            values.startTime = fromZonedTime(shifted, zone).toISOString();
            values.endTime =
              duration === null
                ? null
                : new Date(
                    Date.parse(values.startTime) + duration,
                  ).toISOString();
          }
          replacement = await createSeries(
            client,
            userId,
            { ...values, sourceScanId: selected.scan_source_id },
            request.body.recurrence,
          );
        }
        if (series) {
          await recordCalendarFeedCancellations(
            client,
            userId,
            "m.series_id=$2 AND ($3::text='all' OR m.recurrence_key >= $4)",
            [series.id, scope, selected.recurrence_key],
          );
          if (scope === "all")
            await client.query(
              "UPDATE meeting_series SET active=FALSE WHERE id=$1",
              [series.id],
            );
          else
            await client.query(
              "UPDATE meeting_series SET stop_before=$2 WHERE id=$1",
              [series.id, selected.recurrence_key],
            );
          await client.query(
            "DELETE FROM meetings WHERE calendar_token=$1 AND series_id=$2 AND ($3::text='all' OR recurrence_key >= $4)",
            [userId, series.id, scope, selected.recurrence_key],
          );
        } else {
          // Direct bookings keep their management link: they cannot be turned
          // into recurring series through a calendar edit.
          const linked = await client.query(
            "SELECT 1 FROM bookings WHERE meeting_id=$1",
            [selected.id],
          );
          if (linked.rowCount)
            throw new RecurrenceError(
              "A guest booking cannot be converted into a recurring series.",
            );
          await recordCalendarFeedCancellations(client, userId, "m.id=$2", [
            selected.id,
          ]);
          await client.query(
            "DELETE FROM meetings WHERE id=$1 AND calendar_token=$2",
            [selected.id, userId],
          );
        }
        await client.query("COMMIT");
        return response
          .status(200)
          .json(replacement ? meeting(replacement) : { success: true });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    const match = path.match(/^\/meetings\/(\d+)$/);
    if (match) {
      await ensureRecurrenceTables(pool);
      const id = Number(match[1]);
      if (request.method === "GET") {
        const result = await pool.query(
          "SELECT * FROM meetings WHERE id = $1 AND calendar_token = $2",
          [id, userId],
        );
        if (!result.rowCount)
          return response.status(404).json({ error: "Meeting not found" });
        return response.status(200).json(meeting(result.rows[0]));
      }
      if (request.method === "PUT" || request.method === "PATCH") {
        const existing = await pool.query("SELECT * FROM meetings WHERE id=$1 AND calendar_token=$2",[id,userId]);
        if(!existing.rowCount)return response.status(404).json({error:"Meeting not found"});
        const body={...request.body};
        if(existing.rows[0].all_day){
          const start=body.startDate || String(existing.rows[0].start_date instanceof Date ? existing.rows[0].start_date.toISOString() : existing.rows[0].start_date).slice(0,10);
          const end=body.endDate || String(existing.rows[0].end_date instanceof Date ? existing.rows[0].end_date.toISOString() : existing.rows[0].end_date).slice(0,10);
          const valid=day=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;
          if(!valid(start)||!valid(end)||end<=start)return response.status(400).json({error:"Choose valid start and exclusive end dates"});
          Object.assign(body,{startDate:start,endDate:end,startTime:start+'T00:00:00Z',endTime:end+'T00:00:00Z',timezone:'UTC',reminderMinutes:null,reminderMinutes2:null,reminderMinutes3:null,reminderMinutes4:null});
        }else{delete body.startDate;delete body.endDate;}
        const values = meetingValues(body, true);
        const keys = Object.keys(values);
        if (!keys.length)
          return response
            .status(400)
            .json({ error: "No meeting fields supplied" });
        const assignments = keys.map(
          (key, index) => `${editableFields[key]} = $${index + 1}`,
        );
        const params = keys.map((key) => values[key]);
        params.push(id, userId);
        const result = await pool.query(
          `UPDATE meetings SET ${assignments.join(", ")}, updated_at = NOW() WHERE id = $${keys.length + 1} AND calendar_token = $${keys.length + 2} RETURNING *`,
          params,
        );
        if (!result.rowCount)
          return response.status(404).json({ error: "Meeting not found" });
        return response.status(200).json(meeting(result.rows[0]));
      }
      if (request.method === "DELETE") {
        await ensureScanStorageTables();
        await ensureCalendarFeedTables();
        const client = await pool.connect();
        let orphanedBlobUrl = null;
        let scanSourceId = null;
        try {
          await client.query("BEGIN");
          // Always lock the parent series before its occurrence, matching the
          // materializer and series editor lock order.
          const parent = await client.query(
            "SELECT series_id FROM meetings WHERE id=$1 AND calendar_token=$2",
            [id, userId],
          );
          if (parent.rows[0]?.series_id)
            await client.query(
              "SELECT id FROM meeting_series WHERE id=$1 AND owner_id=$2 FOR UPDATE",
              [parent.rows[0].series_id, userId],
            );
          const source = await client.query(
            "SELECT scan_source_id,series_id,recurrence_key FROM meetings WHERE id=$1 AND calendar_token=$2 FOR UPDATE",
            [id, userId],
          );
          if (source.rows[0]) await excludeOccurrence(client, source.rows[0]);
          await recordCalendarFeedCancellations(client, userId, "m.id=$2", [
            id,
          ]);
          await client.query(
            `DELETE FROM bookings
            WHERE owner_id = $2 AND meeting_id IN (
              SELECT id FROM meetings WHERE id = $1 AND calendar_token = $2
            )`,
            [id, userId],
          );
          const result = await client.query(
            "DELETE FROM meetings WHERE id = $1 AND calendar_token = $2",
            [id, userId],
          );
          if (!result.rowCount) {
            await client.query("ROLLBACK");
            return response.status(404).json({ error: "Meeting not found" });
          }
          scanSourceId = source.rows[0]?.scan_source_id;
          if (scanSourceId) {
            const references = await client.query(
              "SELECT COUNT(*)::int AS count FROM meetings WHERE scan_source_id=$1",
              [scanSourceId],
            );
            if (references.rows[0].count === 0) {
              const removed = await client.query(
                "DELETE FROM scan_sources WHERE id=$1 AND owner_id=$2 RETURNING blob_url",
                [scanSourceId, userId],
              );
              orphanedBlobUrl = removed.rows[0]?.blob_url || null;
            }
          }
          await client.query("COMMIT");
          if (orphanedBlobUrl)
            await del(orphanedBlobUrl).catch((error) =>
              console.error("Could not delete private scan blob", {
                scanSourceId,
                error: String(error),
              }),
            );
          return response.status(200).json({ success: true });
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
    }

    return response.status(404).json({ error: "Not found" });
  } catch (error) {
    if (error instanceof IcsError)
      return response.status(400).json({ error: error.message });
    if (error instanceof RecurrenceError)
      return response.status(400).json({ error: error.message });
    console.error("Meeting API error", error);
    const message = error instanceof Error ? error.message : "Request failed";
    if (
      message === "Title is required" ||
      message === "Start time is required"
    ) {
      return response.status(400).json({ error: message });
    }
    return response.status(500).json({ error: "Meeting request failed" });
  }
}
