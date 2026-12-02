export const TZ_OFFSET_MIN = 330;
export const MIN_VERIFY_SECONDS = 10;
export const RATE_MAX = 8;
export const RATE_WINDOW_MS = 10000;

export const ROLES = {
  source: {
    emoji: "📥", name: "Source Channels", multi: true,
    help: "Channels or groups where you upload your files. I watch these for new files. (For a group, make me an admin so I can see the files. Only group admins can add files.)",
  },
  lectures: {
    emoji: "🎬", name: "Movies / Series Channel", multi: true, max: 50,
    help: "The main channel where movie and series posts will be published and auto-updated.",
  },
  pdfs: {
    emoji: "📄", name: "PDFs Channel", multi: false,
    help: "The channel where PDF posts will be published.",
  },
  forcesub: {
    emoji: "🔐", name: "ForceSub Channels", multi: true,
    help: "Users must join all of these before they can get a file. Make me an admin in each one (with Invite Users permission for private channels). No channels = ForceSub is off.",
  },
};

export const PLANS = {
  week: { name: "1 Week", price: 20, days: 7 },
  month: { name: "1 Month", price: 60, days: 30 },
  two: { name: "2 Months", price: 100, days: 60 },
  year: { name: "1 Year", price: 500, days: 365 },
};

export const STAR_DEFAULTS = { week: 12, month: 35, two: 58, year: 290 };

export let APP_ORIGIN = null;
export function setAppOrigin(origin) { APP_ORIGIN = origin; }

export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function dayString(daysAgo = 0) {
  const t = Date.now() + TZ_OFFSET_MIN * 60000 - daysAgo * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

export function fmtDate(ms) {
  return new Date(ms + TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}

export function formatSize(bytes) {
  if (!bytes) return "Unknown";
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : mb.toFixed(0) + " MB";
}

export function formatDelay(mins) {
  if (!mins) return "Off";
  if (mins >= 60 && mins % 60 === 0) {
    const h = mins / 60;
    return h === 1 ? "1 hour" : `${h} hours`;
  }
  return `${mins} min`;
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function tg(env, method, data, retried = false) {
  let json;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(15000),
    });
    const raw = (await res.text()).trim();
    try {
      json = JSON.parse(raw);
    } catch (_) {
      return { ok: false, error_code: res.status, description: `Non-JSON Telegram response: ${raw.slice(0, 120)}` };
    }
  } catch (err) {
    return { ok: false, error_code: 0, description: String(err).split(env.BOT_TOKEN).join("***") };
  }
  if (!json.ok && json.error_code === 429 && !retried) {
    const wait = (json.parameters && json.parameters.retry_after) || 1;
    if (wait <= 2) {
      await new Promise((r) => setTimeout(r, wait * 1000 + 100));
      return tg(env, method, data, true);
    }
  }
  return json;
}

const SCHEMA_READY_DBS = new WeakSet();
export async function ensureExtraTables(env) {
  if (!env || !env.DB || SCHEMA_READY_DBS.has(env.DB)) return;
  try {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS media_posts (group_key TEXT PRIMARY KEY, chat_id TEXT, message_id INTEGER, has_photo INTEGER, meta_json TEXT, items_json TEXT, updated INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS media_post_channels (group_key TEXT, chat_id TEXT, message_id INTEGER, has_photo INTEGER, PRIMARY KEY (group_key, chat_id))"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS batches (batch_id INTEGER PRIMARY KEY AUTOINCREMENT, group_key TEXT, quality TEXT, title TEXT, items_json TEXT, updated INTEGER)"),
      env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_batches_gk_q ON batches(group_key, quality)"),
    ]);
    SCHEMA_READY_DBS.add(env.DB);
  } catch (err) {
    console.log("Table init note:", err);
  }
}

export async function getSetting(env, key) {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return r ? r.value : null;
}

export async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, value).run();
}

export async function getChannels(env, role) {
  const r = await env.DB.prepare("SELECT chat_id, title, link FROM channels WHERE role = ?").bind(role).all();
  return r.results || [];
}

export async function addChannel(env, role, chatId, title, link) {
  const steps = [];
  if (!ROLES[role].multi) steps.push(env.DB.prepare("DELETE FROM channels WHERE role = ?").bind(role));
  steps.push(env.DB.prepare("INSERT OR REPLACE INTO channels (role, chat_id, title, link) VALUES (?, ?, ?, ?)").bind(role, String(chatId), title, link || null));
  await env.DB.batch(steps);
}

export async function removeChannel(env, role, chatId) {
  await env.DB.prepare("DELETE FROM channels WHERE role = ? AND chat_id = ?").bind(role, String(chatId)).run();
}

export async function setState(env, userId, action) {
  await env.DB.prepare("INSERT OR REPLACE INTO state (user_id, action) VALUES (?, ?)").bind(String(userId), action).run();
}

export async function getState(env, userId) {
  const r = await env.DB.prepare("SELECT action FROM state WHERE user_id = ?").bind(String(userId)).first();
  return r ? r.action : null;
}

export async function clearState(env, userId) {
  await env.DB.prepare("DELETE FROM state WHERE user_id = ?").bind(String(userId)).run();
}

export async function saveFile(env, f) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO files (file_id, file_unique_id, kind, send_as, title, size) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(f.file_id, f.file_unique_id, f.kind, f.send_as, f.title, f.size).run();
  if (r.meta.changes > 0) return r.meta.last_row_id;
  const ex = await env.DB.prepare("SELECT id FROM files WHERE file_unique_id = ?").bind(f.file_unique_id).first();
  return ex ? ex.id : null;
}

export async function getFileRow(env, id) {
  return env.DB.prepare("SELECT * FROM files WHERE id = ?").bind(id).first();
}

export async function getBatchRow(env, batchId) {
  await ensureExtraTables(env);
  return env.DB.prepare("SELECT * FROM batches WHERE batch_id = ?").bind(batchId).first();
}

let CACHED_BOT_USERNAME = null;
let CACHED_BOT_TOKEN = null;
export async function getBotUsername(env) {
  if (CACHED_BOT_USERNAME && CACHED_BOT_TOKEN === env.BOT_TOKEN) return CACHED_BOT_USERNAME;
  const me = await tg(env, "getMe", {});
  if (me.ok && me.result && me.result.username) {
    CACHED_BOT_USERNAME = me.result.username;
    CACHED_BOT_TOKEN = env.BOT_TOKEN;
    await setSetting(env, "bot_username", CACHED_BOT_USERNAME);
    return CACHED_BOT_USERNAME;
  }
  return (await getSetting(env, "bot_username")) || "";
}

export async function getHttpsOrigin(env) {
  if (APP_ORIGIN && APP_ORIGIN.startsWith("https://")) return APP_ORIGIN;
  const saved = await getSetting(env, "app_origin");
  return saved && saved.startsWith("https://") ? saved : null;
}

export async function makeDeepLink(env, startParam) {
  const shieldOn = (await getSetting(env, "shield_redirect")) !== "0";
  const origin = shieldOn ? await getHttpsOrigin(env) : null;
  if (shieldOn && origin) return `${origin}/get/${startParam}`;
  const username = await getBotUsername(env);
  return username ? `https://t.me/${username}?start=${startParam}` : "";
}

export async function alertOwner(env, key, text) {
  try {
    const last = parseInt((await getSetting(env, `alert_${key}`)) || "0", 10);
    if (Date.now() - last < 30 * 60 * 1000) return;
    await setSetting(env, `alert_${key}`, String(Date.now()));
    await tg(env, "sendMessage", { chat_id: env.OWNER_ID, text: `🚨 ${text}` });
  } catch (err) {
    console.log("Alert failed:", err);
  }
}

export async function isRateLimited(env, userId, chatId) {
  const now = Date.now();
  const r = await env.DB.prepare("SELECT window_start, count FROM rate WHERE user_id = ?").bind(String(userId)).first();
  if (!r || now - r.window_start > RATE_WINDOW_MS) {
    await env.DB.prepare("INSERT OR REPLACE INTO rate (user_id, window_start, count) VALUES (?, ?, 1)").bind(String(userId), now).run();
    return false;
  }
  const count = r.count + 1;
  await env.DB.prepare("UPDATE rate SET count = ? WHERE user_id = ?").bind(count, String(userId)).run();
  if (count === RATE_MAX + 1) {
    await tg(env, "sendMessage", { chat_id: chatId, text: "⏳ You're going too fast. Please wait a few seconds." });
    await alertOwner(env, `rl${userId}`, `User ${userId} is sending requests very fast. To block them: /ban ${userId}`);
  }
  return count > RATE_MAX;
}

export async function recordUser(env, from) {
  const r = await env.DB.prepare(
    "INSERT INTO users (user_id, first_name, joined_day, last_seen, active) VALUES (?, ?, ?, ?, 1) " +
    "ON CONFLICT(user_id) DO UPDATE SET first_name = excluded.first_name, last_seen = excluded.last_seen, active = 1 RETURNING banned"
  ).bind(String(from.id), from.first_name || "", dayString(0), Date.now()).first();
  return !!(r && r.banned);
}

// ---------- Subscriptions ----------
export async function getStarPrices(env) {
  const out = {};
  for (const key of Object.keys(PLANS)) {
    const v = parseInt((await getSetting(env, `stars_${key}`)) || "", 10);
    out[key] = v > 0 ? v : STAR_DEFAULTS[key];
  }
  return out;
}

export async function starsEnabled(env) {
  return (await getSetting(env, "stars_off")) !== "1";
}

export async function getSubExpiry(env, userId) {
  const r = await env.DB.prepare("SELECT expires_at FROM subscriptions WHERE user_id = ?").bind(String(userId)).first();
  return r && r.expires_at > Date.now() ? r.expires_at : 0;
}

export async function hasActiveSub(env, userId) {
  return (await getSubExpiry(env, userId)) > 0;
}

export async function activateSubscription(env, userId, planKey) {
  const cur = await env.DB.prepare("SELECT expires_at FROM subscriptions WHERE user_id = ?").bind(String(userId)).first();
  const start = Math.max(Date.now(), cur ? cur.expires_at : 0);
  const expires = start + PLANS[planKey].days * 86400000;
  await env.DB.prepare("INSERT OR REPLACE INTO subscriptions (user_id, expires_at, plan) VALUES (?, ?, ?)").bind(String(userId), expires, planKey).run();
  return expires;
}

// ---------- Shortlink & ForceSub ----------
export function normalizeShortlinkDomain(raw) {
  let d = String(raw || "").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  d = d.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "").replace(/\.+$/, "").trim().toLowerCase();
  if (
    d === "www.linkmorph.in" ||
    d === "www.oxiana.io" ||
    d === "www.shortxlinks.in" ||
    d === "www.shortxlinks.com" ||
    d === "www.shortxurl.in" ||
    d === "www.softurl.in"
  ) {
    d = d.slice(4);
  }
  return d;
}

export function isValidShortlinkDomain(raw) {
  const d = normalizeShortlinkDomain(raw);
  if (!d || !/^[a-z0-9.-]+(?::\d+)?$/i.test(d)) return false;
  const host = d.split(":")[0];
  if (host === "localhost") return true;
  return host.includes(".") && !host.startsWith(".") && !host.endsWith(".") && !host.includes("..");
}

export function normalizeShortlinkKey(raw) {
  let k = String(raw || "").trim();
  if (!k) return "";

  const stripOuterQuotes = (s) => String(s || "").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  const decodeSafe = (s) => {
    try { return decodeURIComponent(s); } catch (_) { return s; }
  };

  let sawStructured = false;

  // 1. Extract from Authorization: Bearer ... / Bearer ... / X-API-Key: ...
  const bearerMatch = k.match(/(?:^|[\s"'`])authorization[ \t]*:[ \t]*["']?bearer[ \t]+([^\s"'`\\]+)["']?|(?:^|[\s"'`])bearer[ \t]+["']?([^\s"'`\\]+)["']?/i);
  if (bearerMatch) {
    const val = stripOuterQuotes(bearerMatch[1] || bearerMatch[2]);
    if (val) return val;
    sawStructured = true;
  } else if (/(?:^|[\s"'`])(?:authorization[ \t]*:[ \t]*["']?)?bearer\b/i.test(k)) {
    sawStructured = true;
  }

  const headerKeyMatch = k.match(/(?:^|[\s"'`])x-api-key[ \t]*:[ \t]*["']?([^\s"'`\\]+)["']?/i);
  if (headerKeyMatch) {
    const val = stripOuterQuotes(headerKeyMatch[1]);
    if (val) return val;
    sawStructured = true;
  } else if (/(?:^|[\s"'`])x-api-key[ \t]*:/i.test(k)) {
    sawStructured = true;
  }

  // 2. Extract from JSON / curl -d '{"api_key":"...","url":"..."}' or escaped \"api_key\":\"...\"
  for (const jm of k.matchAll(/\\?["'](?:api_key|apikey|api|token|key)\\?["']\s*:\s*\\?["']([^"'\\]*)\\?["']/gi)) {
    sawStructured = true;
    const val = stripOuterQuotes(jm[1]);
    if (val) return val;
  }

  // 3. Extract from full HTTP/HTTPS URLs (skipping destination URLs under url=/link=/"url":)
  for (const urlMatch of k.matchAll(/https?:\/\/[^\s"'<>`\\]+/gi)) {
    sawStructured = true;
    const before = k.slice(Math.max(0, urlMatch.index - 48), urlMatch.index);
    if (
      /(?:^|[?&\s"'`])(?:url|link|dest(?:ination)?|target|redirect)\s*=\s*["']?$/i.test(before) ||
      /\\?["'](?:url|urls|link|links|dest(?:ination)?|target|redirect)\\?["']\s*:\s*(?:\[\s*)?\\?["']?$/i.test(before)
    ) {
      continue;
    }
    try {
      const parsed = new URL(urlMatch[0]);
      for (const param of ["api", "api_key", "apikey", "token", "key"]) {
        if (parsed.searchParams.has(param)) {
          const val = stripOuterQuotes(parsed.searchParams.get(param));
          if (val) return val;
        }
      }
    } catch (_) {}
  }

  // 4. Extract from non-URL query-string or form-encoded snippets (e.g. api=...&url=..., -d "api_key=...&url=...")
  const nonUrlText = k
    .replace(/https?:\/\/[^\s"'<>`\\]+/gi, " ")
    .replace(/(?:^|[?&\s"'`])(?:url|link|dest(?:ination)?|target|redirect)\s*=\s*[^\s"'`&]*/gi, " ");
  for (const pm of nonUrlText.matchAll(/(?:^|[?&\s"'`])(?:api_key|apikey|api|token|key)\s*=\s*(?:["']([^"'\s`]*)["']|([^&\s"'`\\]*))/gi)) {
    sawStructured = true;
    const rawVal = pm[1] !== undefined ? pm[1] : pm[2];
    const val = stripOuterQuotes(decodeSafe(rawVal));
    if (val) return val;
  }

  // Never fall back to returning an unextracted URL, curl command, JSON object, or parameter snippet
  if (sawStructured || /^curl(?:\s|$)/i.test(k) || /^\s*\{[\s\S]*\}\s*$/.test(k)) {
    return "";
  }

  // 5. Plain key with optional simple label prefix (e.g. "api_key: <key>")
  k = k.replace(/^(?:authorization\s*:\s*)?bearer\s+/i, "").trim();
  k = k.replace(/^(?:x-api-key|api_?key|api|token|key)\s*[=:]\s*/i, "").trim();
  return stripOuterQuotes(k);
}

export async function shortlinkReady(env) {
  const on = await getSetting(env, "shortlink_enabled");
  const domain = await getSetting(env, "shortlink_domain");
  const key = await getSetting(env, "shortlink_key");
  const cleanKey = normalizeShortlinkKey(key);
  return on === "1" && isValidShortlinkDomain(domain) && !!cleanKey && !/[^\x21-\x7E]/.test(cleanKey);
}

export async function shortenUrlDetailed(env, longUrl) {
  const targetUrl = String(longUrl || "").trim();
  if (!/^https?:\/\/\S+$/i.test(targetUrl)) {
    return { url: null, error: "Invalid destination URL" };
  }
  let canonicalTargetUrl = targetUrl;
  try { canonicalTargetUrl = new URL(targetUrl).href; } catch (_) {}

  const domain = await getSetting(env, "shortlink_domain");
  const key = await getSetting(env, "shortlink_key");
  if (!domain || !key) {
    return { url: null, error: "Shortlink domain or API key not configured" };
  }

  const cleanDomain = normalizeShortlinkDomain(domain);
  const cleanKey = normalizeShortlinkKey(key);
  if (!isValidShortlinkDomain(cleanDomain) || !cleanKey) {
    return { url: null, error: "Invalid shortlink domain or API key" };
  }
  if (/•/.test(cleanKey) || /[^\x21-\x7E]/.test(cleanKey)) {
    return { url: null, error: "API key looks masked or contains invalid characters. Copy the full key." };
  }

  const rawDomainStr = String(domain).trim().toLowerCase();
  const forceHttpsHost =
    cleanDomain.includes("linkmorph") ||
    cleanDomain.includes("shortxlinks") ||
    cleanDomain.includes("oxiana") ||
    cleanDomain.includes("shortxurl") ||
    cleanDomain.includes("softurl");
  const isHttp =
    (/^http:\/\//i.test(rawDomainStr) ||
      cleanDomain.startsWith("127.0.0.1") ||
      cleanDomain.startsWith("localhost")) &&
    !forceHttpsHost;
  const proto = isHttp ? "http" : "https";

  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
  };

  const BAD_LITERALS = new Set([
    "null", "undefined", "false", "true", "error", "failed", "success",
    "ok", "active", "inactive", "unauthorized", "forbidden", "invalid", "0",
  ]);
  const FILE_EXT_TLDS = new Set([
    "html", "htm", "php", "txt", "json", "xml", "js", "css", "asp", "aspx", "jsp", "py", "rb", "err",
  ]);

  const normalizeResolvedUrl = (rawCandidate, baseHost, allowSlug = false) => {
    if (!rawCandidate || typeof rawCandidate !== "string") return null;
    let result = rawCandidate.trim();
    if (!result || result.includes("<") || /\s/.test(result) || result.length > 512) return null;
    if (BAD_LITERALS.has(result.toLowerCase())) return null;
    if (result === targetUrl || result === canonicalTargetUrl) return null;

    if (/^\/\//.test(result)) {
      result = `${proto}:${result}`;
    } else if (/^https?:\/\//i.test(result)) {
      if (/^http:\/\//i.test(result) && proto === "https") {
        try {
          const u = new URL(result);
          const h = u.hostname.toLowerCase();
          if (
            h === baseHost.split(":")[0] ||
            h === cleanDomain.split(":")[0] ||
            h.includes("linkmorph") ||
            h.includes("shortxlinks") ||
            h.includes("oxiana") ||
            h.includes("shortxurl") ||
            h.includes("softurl")
          ) {
            result = result.replace(/^http:\/\//i, "https://");
          }
        } catch (_) {}
      }
    } else if (result.startsWith("/")) {
      if (result === "/") return null;
      result = `${proto}://${baseHost}${result}`;
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/.+$/i.test(result)) {
      const hostPart = result.split("/")[0].split(":")[0].toLowerCase();
      const tld = hostPart.split(".").pop();
      if (FILE_EXT_TLDS.has(tld) && hostPart !== cleanDomain.split(":")[0] && hostPart !== baseHost.split(":")[0]) {
        return null;
      }
      result = `${proto}://${result}`;
    } else if (allowSlug && /^[A-Za-z0-9_-]{2,128}$/.test(result)) {
      result = `${proto}://${baseHost}/${result}`;
    } else {
      return null;
    }

    try {
      const parsed = new URL(result);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.href === targetUrl || parsed.href === canonicalTargetUrl || result === targetUrl) return null;
      return result;
    } catch (_) {
      return null;
    }
  };

  const parseShortUrl = (data, baseHost, resOk = true) => {
    if (!data || typeof data !== "object") return null;
    const stStr = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
    const hasExplicitError =
      stStr === "error" ||
      stStr === "fail" ||
      stStr === "failed" ||
      stStr === "false" ||
      stStr === "0" ||
      stStr.startsWith("err") ||
      (typeof data.status === "number" && data.status >= 400) ||
      (typeof data.statusCode === "number" && data.statusCode >= 400) ||
      data.status === false ||
      data.status === 0 ||
      data.success === false ||
      data.success === 0 ||
      data.ok === false ||
      data.ok === 0 ||
      Boolean(data.error) ||
      Boolean(data.errors);
    if (hasExplicitError) return null;

    const containers = [];
    const pushObj = (v) => {
      if (v && typeof v === "object" && !Array.isArray(v)) containers.push(v);
    };

    if (Array.isArray(data)) {
      for (const item of data.slice(0, 3)) {
        if (typeof item === "string") {
          const u = normalizeResolvedUrl(item, baseHost, false);
          if (u) return u;
        } else {
          pushObj(item);
          if (item && typeof item === "object") pushObj(item.link);
        }
      }
    } else {
      pushObj(data);
      pushObj(data.link);
      if (Array.isArray(data.links)) {
        for (const item of data.links.slice(0, 3)) {
          if (typeof item === "string") {
            const u = normalizeResolvedUrl(item, baseHost, false);
            if (u) return u;
          } else {
            pushObj(item);
            if (item && typeof item === "object") pushObj(item.link);
          }
        }
      }
      if (Array.isArray(data.results)) {
        for (const item of data.results.slice(0, 3)) {
          if (typeof item === "string") {
            const u = normalizeResolvedUrl(item, baseHost, false);
            if (u) return u;
          } else {
            pushObj(item);
          }
        }
      }
      if (data.data && typeof data.data === "object") {
        if (Array.isArray(data.data)) {
          for (const item of data.data.slice(0, 3)) {
            if (typeof item === "string") {
              const u = normalizeResolvedUrl(item, baseHost, false);
              if (u) return u;
            } else {
              pushObj(item);
            }
          }
        } else {
          pushObj(data.data);
          pushObj(data.data.link);
          if (Array.isArray(data.data.links)) {
            for (const item of data.data.links.slice(0, 3)) {
              pushObj(item);
              if (item && typeof item === "object") pushObj(item.link);
            }
          }
        }
      }
      if (data.result && typeof data.result === "object") {
        if (Array.isArray(data.result)) {
          for (const item of data.result.slice(0, 3)) pushObj(item);
        } else {
          pushObj(data.result);
          pushObj(data.result.link);
        }
      }
    }

    const strictKeys = [
      "shortenedUrl", "shortUrl", "short_url", "shortened_url",
      "shorturl", "shortLink", "short_link", "short", "tiny_url", "tinyurl",
    ];
    for (const obj of containers) {
      for (const k of strictKeys) {
        if (typeof obj[k] === "string") {
          const u = normalizeResolvedUrl(obj[k], baseHost, true);
          if (u) return u;
        }
      }
    }

    const genericKeys = ["url", "link", "href"];
    for (const obj of containers) {
      for (const k of genericKeys) {
        if (typeof obj[k] === "string") {
          const u = normalizeResolvedUrl(obj[k], baseHost, false);
          if (u) return u;
        }
      }
    }

    const isExplicitOk = stStr === "success" || stStr === "ok" || data.status === 200 || stStr === "200" || data.success === true || data.ok === true;
    if (resOk && !(data.message && !isExplicitOk)) {
      const slugKeys = ["alias", "short_code", "shortCode", "code", "slug"];
      for (const obj of containers) {
        for (const k of slugKeys) {
          if (typeof obj[k] === "string") {
            if (
              k === "code" &&
              (/^[A-Z0-9]+_[A-Z0-9_]+$/.test(obj[k]) ||
                /^(?:err(?:or)?|invalid|unauth|forbidden|not_found|bad_|failed?|rate_limit|expired|revoked|denied|blocked|disabled)/i.test(obj[k]))
            ) {
              continue;
            }
            const u = normalizeResolvedUrl(obj[k], baseHost, true);
            if (u) return u;
          }
        }
      }
    }

    return null;
  };

  const extractApiError = (data, status) => {
    if (!data || typeof data !== "object") return `HTTP ${status}`;
    const rawMsg = data.message || data.error || data.msg || data.detail || data.errors;
    if (typeof rawMsg === "string" && rawMsg.trim()) return rawMsg.trim();
    if (Array.isArray(rawMsg)) {
      const firstStr = rawMsg.find((x) => typeof x === "string" && x.trim());
      if (firstStr) return firstStr.trim();
    }
    if (rawMsg && typeof rawMsg === "object") {
      if (typeof rawMsg.message === "string" && rawMsg.message.trim()) return rawMsg.message.trim();
      const vals = Object.values(rawMsg).flat();
      const firstVal = vals.find((x) => typeof x === "string" && x.trim());
      if (firstVal) return firstVal.trim();
    }
    const stLower = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
    if (stLower === "error" || stLower === "fail" || stLower === "failed") return "API returned status=error";
    return `HTTP ${status}`;
  };

  const isDefinitiveAuthError = (msg) => {
    if (!msg) return false;
    const lower = String(msg).toLowerCase();
    if (/format|missing|required|parameter|method|endpoint|not found/i.test(lower)) return false;
    return /(invalid|expired|revoked|unauthorized|disabled|incorrect|bad)\b.*(api|key|token)|\b(token|api\s*key)\s+(revoked|expired|invalid|disabled)/i.test(lower);
  };

  let bestError = null;
  const noteError = (errStr, isStructuredApiError = false) => {
    if (!errStr) return;
    if (!bestError || (!bestError.structured && isStructuredApiError)) {
      bestError = { msg: String(errStr).slice(0, 140), structured: isStructuredApiError };
    }
  };

  const tryFetch = async (label, reqUrl, init, baseHost, timeoutMs = 6000) => {
    try {
      const res = await fetch(reqUrl, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      let resolvedHost = baseHost;
      if (res.url) {
        try {
          const u = new URL(res.url);
          if (u.host) resolvedHost = u.host;
        } catch (_) {}
      }
      const rawText = (await res.text()).trim();
      if (res.ok && rawText) {
        const plain = normalizeResolvedUrl(rawText, resolvedHost, false);
        if (plain) return { url: plain, status: res.status, apiErr: null, structured: false };
      }
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch (_) {
        const isShortPlain = rawText && !rawText.startsWith("<") && rawText.length <= 120;
        const msg = isShortPlain ? rawText : `HTTP ${res.status}`;
        console.log(`${label} non-JSON (${res.status}) from ${baseHost}:`, rawText.slice(0, 200));
        noteError(msg, false);
        return { url: null, status: res.status, apiErr: msg, structured: false };
      }
      if (data) {
        const short = parseShortUrl(data, resolvedHost, res.ok);
        if (short) return { url: short, status: res.status, apiErr: null, structured: false };
        const apiErr = extractApiError(data, res.status);
        const stLower = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
        const structured = Boolean(
          data.message || data.error || data.msg || data.detail || data.errors ||
          stLower === "error" || stLower === "fail" || stLower === "failed" ||
          (typeof data.status === "number" && data.status >= 400)
        );
        console.log(`${label} error (${res.status}) from ${baseHost}:`, apiErr);
        noteError(apiErr, structured);
        return { url: null, status: res.status, apiErr, structured };
      }
    } catch (err) {
      const m = err && err.message ? err.message : String(err);
      console.log(`${label} fetch error (${baseHost}):`, m);
      noteError(m, false);
      return { url: null, status: 0, apiErr: m, structured: false };
    }
    return { url: null, status: 0, apiErr: null, structured: false };
  };

  const isLinkMorph =
    cleanDomain === "linkmorph.in" ||
    cleanDomain.endsWith(".linkmorph.in") ||
    cleanKey.startsWith("lm_api_");

  if (isLinkMorph) {
    const lmHosts = cleanDomain.includes("linkmorph") || cleanDomain.startsWith("127.0.0.1") || cleanDomain.startsWith("localhost")
      ? [cleanDomain]
      : [cleanDomain, "linkmorph.in"];

    for (const host of lmHosts) {
      const scheme = (host.startsWith("127.0.0.1") || host.startsWith("localhost")) && isHttp ? "http" : "https";

      const r1 = await tryFetch(
        "LinkMorph /api",
        `${scheme}://${host}/api?api=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
        { method: "GET", headers },
        host,
        7500
      );
      if (r1.url) return { url: r1.url, error: null };

      // Skip redundant quick-shorten GET/POST if /api already processed the key as valid format and rejected it
      const skipQuickShorten = r1.structured && r1.status !== 404 && r1.status !== 405 && !/method|endpoint|not found/i.test(r1.apiErr || "");

      if (!skipQuickShorten) {
        const r2 = await tryFetch(
          "LinkMorph /quick-shorten GET",
          `${scheme}://${host}/api/v1/quick-shorten?api_key=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
          { method: "GET", headers },
          host,
          5000
        );
        if (r2.url) return { url: r2.url, error: null };
      }

      const r3 = await tryFetch(
        "LinkMorph /links/batch",
        `${scheme}://${host}/api/v1/links/batch`,
        {
          method: "POST",
          headers: { ...headers, "Authorization": `Bearer ${cleanKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ urls: [targetUrl] }),
        },
        host,
        5000
      );
      if (r3.url) return { url: r3.url, error: null };

      if (!skipQuickShorten && !(r3.structured && isDefinitiveAuthError(r3.apiErr))) {
        const r4 = await tryFetch(
          "LinkMorph /quick-shorten POST",
          `${scheme}://${host}/api/v1/quick-shorten`,
          {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: cleanKey, url: targetUrl }),
          },
          host,
          4000
        );
        if (r4.url) return { url: r4.url, error: null };
      }

      if (r1.structured && isDefinitiveAuthError(r1.apiErr) && r3.structured && isDefinitiveAuthError(r3.apiErr)) {
        break;
      }
    }
    return { url: null, error: bestError ? bestError.msg : "LinkMorph API request failed" };
  }

  // Standard ShortX / ShortXLinks / Oxiana / SoftURL / AdLinkFly & compatible REST endpoints
  const isOxiana = cleanDomain === "oxiana.io" || cleanDomain.endsWith(".oxiana.io");
  const apiAttempt = [
    "Shortlink /api",
    `${proto}://${cleanDomain}/api?api=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
    { method: "GET", headers },
    8000,
  ];
  const oxianaAttempt = [
    "Shortlink /api/v1/shorten",
    `${proto}://${cleanDomain}/api/v1/shorten?api=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
    { method: "GET", headers },
    isOxiana ? 8000 : 5000,
  ];
  const standardAttempts = isOxiana
    ? [oxianaAttempt, apiAttempt]
    : [
        apiAttempt,
        oxianaAttempt,
        [
          "Shortlink /api?api_key",
          `${proto}://${cleanDomain}/api?api_key=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
          { method: "GET", headers },
          4000,
        ],
        [
          "Shortlink /api/v1/quick-shorten",
          `${proto}://${cleanDomain}/api/v1/quick-shorten?api_key=${encodeURIComponent(cleanKey)}&url=${encodeURIComponent(targetUrl)}`,
          { method: "GET", headers },
          4000,
        ],
        [
          "Shortlink /api/v1/links/batch",
          `${proto}://${cleanDomain}/api/v1/links/batch`,
          {
            method: "POST",
            headers: { ...headers, "Authorization": `Bearer ${cleanKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({ urls: [targetUrl] }),
          },
          4000,
        ],
      ];

  for (const [label, reqUrl, init, timeoutMs] of standardAttempts) {
    const r = await tryFetch(label, reqUrl, init, cleanDomain, timeoutMs);
    if (r.url) return { url: r.url, error: null };
    if (r.structured && isDefinitiveAuthError(r.apiErr)) {
      break;
    }
  }

  if ((cleanDomain === "shortxurl.in" || cleanDomain === "www.shortxurl.in") && (!bestError || !bestError.structured)) {
    return {
      url: null,
      error: `${cleanDomain} has no active shortener API (${bestError ? bestError.msg : "HTTP 404"}). For ShortXLinks/Oxiana, use shortxlinks.com or oxiana.io`,
    };
  }

  return { url: null, error: bestError ? bestError.msg : "Shortlink API request failed" };
}

export async function shortenUrl(env, longUrl) {
  const res = await shortenUrlDetailed(env, longUrl);
  return res.url;
}

export async function isVerifiedLast6Hours(env, userId) {
  if (await hasActiveSub(env, userId)) return true;
  const passEnabled = (await getSetting(env, "vpass_enabled")) !== "0";
  if (!passEnabled) return false;
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(`vpass_${userId}`).first();
  return Boolean(r && Number(r.value) > Date.now());
}

export async function isVerifiedForTarget(env, userId, targetId) {
  if (await isVerifiedLast6Hours(env, userId)) return true;
  const g = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(`vgrace_${userId}`).first();
  if (!g || !g.value) return false;
  try {
    const parsed = JSON.parse(g.value);
    return Boolean(parsed && Number(parsed.exp) > Date.now() && Number(parsed.target) === Number(targetId));
  } catch (_) {
    return false;
  }
}

export async function sendVerifyLink(env, chatId, userId, targetId, displayTitle) {
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  await env.DB.prepare("DELETE FROM tokens WHERE created < ?").bind(Date.now() - 24 * 3600 * 1000).run();
  await env.DB.prepare("INSERT INTO tokens (token, user_id, file_row_id, created) VALUES (?, ?, ?, ?)")
    .bind(token, String(userId), targetId, Date.now()).run();

  const tutorialUrl = await getSetting(env, "tutorial_url");
  const vpassOn = (await getSetting(env, "vpass_enabled")) !== "0";
  const username = await getBotUsername(env);
  if (!username) {
    await alertOwner(env, "bot_username", "Bot username could not be resolved during verification.");
    await tg(env, "sendMessage", { chat_id: chatId, text: "⚠️ Verification is temporarily unavailable. Please try again in a minute." });
    return;
  }

  const httpsOrigin = await getHttpsOrigin(env);
  const keyboard = [];
  if (httpsOrigin) {
    keyboard.push([{ text: "🔓 Click Here to Verify", web_app: { url: `${httpsOrigin}/verify?t=${token}` } }]);
  } else {
    const res = await shortenUrlDetailed(env, `https://t.me/${username}?start=v_${token}`);
    if (!res.url) {
      await alertOwner(env, "shortlink_verify", `Shortlink generation failed: ${res.error || "unknown error"}`);
      await tg(env, "sendMessage", { chat_id: chatId, text: "⚠️ Verification server is temporarily busy. Please try again in a minute." });
      return;
    }
    keyboard.push([{ text: "🔓 Click Here to Verify (Open Browser)", url: res.url }]);
  }

  if (tutorialUrl) keyboard.push([{ text: "🎬 How to Verify (Tutorial Video)", url: tutorialUrl }]);

  const modeNote = vpassOn
    ? "⏱️ <b>1 Verification unlocks ALL movies & series for 6 Hours!</b>"
    : "🔓 <b>Complete 1 quick verification to unlock this file!</b>";

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text:
      `🔐 <b>Verification Required</b>\n\n` +
      `🎬 <b>${esc(displayTitle || "Media File")}</b>\n\n` +
      `${modeNote}\n` +
      `1️⃣ Tap <b>Click Here to Verify</b> below.\n` +
      `2️⃣ Complete the shortlink step — it will automatically bring you back here and deliver your file!`,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: keyboard },
  });
}

export async function getMissingChannels(env, userId) {
  const channels = await getChannels(env, "forcesub");
  const checks = await Promise.all(channels.map(async (c) => {
    const r = await tg(env, "getChatMember", { chat_id: c.chat_id, user_id: userId });
    if (!r.ok) {
      if (/user not found|PARTICIPANT_ID_INVALID/i.test(r.description || "")) return c;
      await alertOwner(env, `fs${c.chat_id}`, `ForceSub can't check "${c.title}": ${r.description}. Make sure I'm still an admin there.`);
      return null;
    }
    const st = r.result.status;
    const joined = st === "member" || st === "administrator" || st === "creator" || (st === "restricted" && r.result.is_member);
    return joined ? null : c;
  }));
  return checks.filter(Boolean);
}

export async function ensureLink(env, c) {
  if (c.link) return c.link;
  const chat = await tg(env, "getChat", { chat_id: c.chat_id });
  let link = chat.ok && chat.result && chat.result.username ? `https://t.me/${chat.result.username}` : null;
  if (!link && chat.ok && chat.result && chat.result.invite_link) link = chat.result.invite_link;
  if (!link) {
    const inv = await tg(env, "exportChatInviteLink", { chat_id: c.chat_id });
    if (inv.ok) link = inv.result;
  }
  if (link) {
    await env.DB.prepare("UPDATE channels SET link = ? WHERE role = 'forcesub' AND chat_id = ?").bind(link, c.chat_id).run();
  } else {
    await alertOwner(env, `lnk${c.chat_id}`, `I have no join link for ForceSub channel "${c.title}". Give me Invite Users permission.`);
  }
  return link;
}

// ---------- Sending Files & Batches to User ----------
export async function sendFileToUser(env, chatId, row, skipNotice = false) {
  const asVideo = row.send_as === "video";
  const protect = (await getSetting(env, "protect_files")) === "1";
  const sent = await tg(env, asVideo ? "sendVideo" : "sendDocument", {
    chat_id: chatId,
    [asVideo ? "video" : "document"]: row.file_id,
    caption: `🎬 <b>${esc(row.title)}</b>\n📦 <b>Size:</b> ${formatSize(row.size || 0)}`,
    parse_mode: "HTML",
    protect_content: protect,
  });

  if (!sent.ok) {
    if (sent.error_code !== 403 && !skipNotice) {
      await tg(env, "sendMessage", { chat_id: chatId, text: "⚠️ I couldn't send the file right now. Please try again in a minute." });
      await alertOwner(env, `send${row.id}`, `Could not send file #${row.id} "${row.title}": ${sent.description}`);
    }
    return null;
  }

  await env.DB.prepare("INSERT INTO downloads (user_id, file_row_id, day) VALUES (?, ?, ?)").bind(String(chatId), row.id, dayString(0)).run();

  const rawMins = await getSetting(env, "delete_minutes");
  const mins = rawMins === null ? 5 : parseInt(rawMins, 10);
  if (!mins) return sent.result.message_id;

  const deleteAt = Date.now() + mins * 60 * 1000;
  const ids = [sent.result.message_id];

  if (!skipNotice) {
    const notice = await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `⏳ <b>Auto-Delete Notice:</b> This file will be deleted in <b>${formatDelay(mins)}</b>. Forward or share it to your Saved Messages now!`,
      parse_mode: "HTML",
    });
    if (notice.ok) ids.push(notice.result.message_id);
  }

  for (const id of ids) {
    await env.DB.prepare("INSERT INTO deletions (chat_id, message_id, delete_at) VALUES (?, ?, ?)").bind(String(chatId), id, deleteAt).run();
  }
  return sent.result.message_id;
}

export async function sendBatchMenuToUser(env, chatId, batch, page = 0, editMsgId = null) {
  let items = [];
  try { items = JSON.parse(batch.items_json || "[]"); } catch (e) { items = []; }

  if (!items.length) {
    await tg(env, "sendMessage", { chat_id: chatId, text: "Sorry, no files found for this title." });
    return;
  }

  items.sort((a, b) => {
    if (a.episode || b.episode) {
      return (a.season || 1) - (b.season || 1) || (a.episode || 0) - (b.episode || 0) || (b.size || 0) - (a.size || 0);
    }
    return (b.size || 0) - (a.size || 0);
  });

  const perPage = 10;
  const totalPages = Math.ceil(items.length / perPage);
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = items.slice(curPage * perPage, (curPage + 1) * perPage);

  const lines = [
    `📁 <b>Found ✨ ${items.length} Files For : #${esc(batch.title)} 👇</b>`,
    `📄 <b>Page:</b> ${curPage + 1} of ${totalPages}`,
    "",
    `🔻 <b>Choose your file from the buttons below to start downloading</b> 🔻`,
  ];

  const buttons = [];
  for (const ep of slice) {
    const sizeStr = formatSize(ep.size);
    let label = ep.fileName || "";
    if (!label) {
      const sStr = ep.season ? `S${String(ep.season).padStart(2, "0")}` : "";
      const eStr = ep.episode ? `E${String(ep.episode).padStart(2, "0")}` : "";
      const seTag = (sStr || eStr) ? `${sStr}${eStr} • ` : "";
      const langTag = ep.audioLangs && ep.audioLangs.length ? ` • ${ep.audioLangs.join("+")}` : "";
      label = `${seTag}${ep.quality || "HD"}${langTag}`;
    }
    buttons.push([{ text: `${sizeStr} - ${label}`.slice(0, 62), callback_data: `bep:${ep.rowId}` }]);
  }

  if (totalPages > 1) {
    const navRow = [];
    if (curPage > 0) navRow.push({ text: "⏪ PREVIOUS", callback_data: `bpage:${batch.batch_id}:${curPage - 1}` });
    if (curPage < totalPages - 1) navRow.push({ text: "⏩ NEXT", callback_data: `bpage:${batch.batch_id}:${curPage + 1}` });
    if (navRow.length) buttons.push(navRow);
  }

  if (items.length > 1) {
    buttons.push([{ text: `📦 Send All ${items.length} Files`, callback_data: `ball:${batch.batch_id}` }]);
  }

  if (editMsgId) {
    await tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: editMsgId,
      text: lines.join("\n"),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttons },
    });
    return;
  }

  const sent = await tg(env, "sendMessage", {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttons },
  });

  const rawMins = await getSetting(env, "delete_minutes");
  const mins = rawMins === null ? 5 : parseInt(rawMins, 10);
  if (mins && sent.ok) {
    await env.DB.prepare("INSERT INTO deletions (chat_id, message_id, delete_at) VALUES (?, ?, ?)")
      .bind(String(chatId), sent.result.message_id, Date.now() + mins * 60 * 1000).run();
  }
}

export async function deliverFile(env, chatId, userId, row, justVerified = false) {
  const passEnabled = (await getSetting(env, "vpass_enabled")) !== "0";
  if (justVerified && passEnabled) {
    const cur = await getSetting(env, `vpass_${userId}`);
    if (!cur || Number(cur) <= Date.now()) {
      await setSetting(env, `vpass_${userId}`, String(Date.now() + 6 * 3600 * 1000));
    }
  }

  if (!justVerified && (await shortlinkReady(env)) && !(await isVerifiedLast6Hours(env, userId))) {
    await sendVerifyLink(env, chatId, userId, row.id, row.title);
    return;
  }

  const missing = await getMissingChannels(env, userId);
  if (missing.length) {
    if (justVerified && !passEnabled) {
      await setSetting(env, `vgrace_${userId}`, JSON.stringify({ target: row.id, exp: Date.now() + 15 * 60 * 1000 }));
    }
    const buttons = [];
    for (const c of missing) {
      const link = await ensureLink(env, c);
      if (link) buttons.push([{ text: `📢 Join ${c.title}`.slice(0, 60), url: link }]);
    }
    buttons.push([{ text: "🔄 Try Again / Get File", callback_data: `chk:${row.id}` }]);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "🔐 <b>Almost there!</b>\n\nJoin our backup channel(s) below and tap <b>Try Again / Get File</b> to receive your file instantly:",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttons },
    });
    return;
  }

  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(`vgrace_${userId}`).run();
  await sendFileToUser(env, chatId, row, false);
}

export async function deliverBatch(env, chatId, userId, batch, justVerified = false) {
  const passEnabled = (await getSetting(env, "vpass_enabled")) !== "0";
  if (justVerified && passEnabled) {
    const cur = await getSetting(env, `vpass_${userId}`);
    if (!cur || Number(cur) <= Date.now()) {
      await setSetting(env, `vpass_${userId}`, String(Date.now() + 6 * 3600 * 1000));
    }
  }

  if (!justVerified && (await shortlinkReady(env)) && !(await isVerifiedLast6Hours(env, userId))) {
    await sendVerifyLink(env, chatId, userId, -batch.batch_id, `${batch.title} (${batch.quality})`);
    return;
  }

  const missing = await getMissingChannels(env, userId);
  if (missing.length) {
    if (justVerified && !passEnabled) {
      await setSetting(env, `vgrace_${userId}`, JSON.stringify({ target: -batch.batch_id, exp: Date.now() + 15 * 60 * 1000 }));
    }
    const buttons = [];
    for (const c of missing) {
      const link = await ensureLink(env, c);
      if (link) buttons.push([{ text: `📢 Join ${c.title}`.slice(0, 60), url: link }]);
    }
    buttons.push([{ text: "🔄 Try Again / Get Files", callback_data: `chkb:${batch.batch_id}` }]);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "🔐 <b>Almost there!</b>\n\nJoin our backup channel(s) below and tap <b>Try Again / Get Files</b> to unlock all files:",
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttons },
    });
    return;
  }

  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(`vgrace_${userId}`).run();
  let items = [];
  try { items = JSON.parse(batch.items_json || "[]"); } catch (e) { items = []; }
  if (items.length === 1) {
    const fRow = await getFileRow(env, items[0].rowId);
    if (fRow) {
      await sendFileToUser(env, chatId, fRow, false);
      return;
    }
  }
  await sendBatchMenuToUser(env, chatId, batch, 0, null);
}
