import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";

import worker, { shortenUrl as indexShortenUrl, shortenUrlDetailed as indexShortenUrlDetailed } from "../src/index.js";
import {
  setAppOrigin,
  setSetting,
  getSetting,
  addChannel,
  ensureExtraTables,
  shortenUrl,
  shortenUrlDetailed,
  normalizeShortlinkDomain,
  isValidShortlinkDomain,
  normalizeShortlinkKey,
  shortlinkReady,
  isVerifiedLast6Hours,
  isVerifiedForTarget,
  sendVerifyLink,
  MIN_VERIFY_SECONDS,
} from "../src/core.js";
import { sendDailyDigest } from "../src/digest.js";
import { tg, getChannels, makeDeepLink } from "../src/core.js";
import { buildShortlinkMenu, sendSkipAds } from "../src/menus.js";
import { VERIFY_HTML, APP_HTML } from "../src/webapp.js";

function createTestDB() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE channels (role TEXT, chat_id TEXT, title TEXT, link TEXT, PRIMARY KEY (role, chat_id));
    CREATE TABLE state (user_id TEXT PRIMARY KEY, action TEXT);
    CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, file_id TEXT, file_unique_id TEXT UNIQUE, kind TEXT, send_as TEXT, title TEXT, size INTEGER);
    CREATE TABLE tokens (token TEXT PRIMARY KEY, user_id TEXT, file_row_id INTEGER, created INTEGER);
    CREATE TABLE users (user_id TEXT PRIMARY KEY, first_name TEXT, joined_day TEXT, last_seen INTEGER, banned INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
    CREATE TABLE rate (user_id TEXT PRIMARY KEY, window_start INTEGER, count INTEGER);
    CREATE TABLE subscriptions (user_id TEXT PRIMARY KEY, expires_at INTEGER, plan TEXT);
    CREATE TABLE payments (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, plan TEXT, amount INTEGER, status TEXT, method TEXT, utr TEXT UNIQUE, created INTEGER, decided INTEGER);
    CREATE TABLE broadcasts (id INTEGER PRIMARY KEY AUTOINCREMENT, from_chat TEXT, message_id INTEGER, owner_chat TEXT, total INTEGER, last_rowid INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0, status TEXT DEFAULT 'running');
    CREATE TABLE deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, message_id INTEGER, delete_at INTEGER, attempts INTEGER DEFAULT 0);
    CREATE TABLE verifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, file_row_id INTEGER, day TEXT);
    CREATE TABLE downloads (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, file_row_id INTEGER, day TEXT);
  `);

  class Stmt {
    constructor(sql) {
      this.sql = sql;
      this.params = [];
    }
    bind(...args) {
      this.params = args;
      return this;
    }
    async first() {
      const s = raw.prepare(this.sql);
      const row = s.get(...this.params);
      return row === undefined ? null : { ...row };
    }
    async all() {
      const s = raw.prepare(this.sql);
      const rows = s.all(...this.params).map((r) => ({ ...r }));
      return { results: rows };
    }
    async run() {
      const s = raw.prepare(this.sql);
      const res = s.run(...this.params);
      return { meta: { changes: Number(res.changes), last_row_id: Number(res.lastInsertRowid) } };
    }
  }

  return {
    raw,
    prepare(sql) {
      return new Stmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
  };
}

function makeInitData(botToken, userObj, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(userObj));
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secret).update(check).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

describe("autoposter shortener & core flows", () => {
  const realFetch = globalThis.fetch;
  let db;
  let env;
  let tgCalls;
  let fetchHandler;

  beforeEach(() => {
    db = createTestDB();
    tgCalls = [];
    env = {
      DB: db,
      BOT_TOKEN: "123456:TEST_BOT_TOKEN",
      OWNER_ID: "999000",
    };
    setAppOrigin(null);

    fetchHandler = async () => new Response("Not mocked", { status: 500 });

    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://api.telegram.org/bot")) {
        const method = url.split("/").pop();
        const body = init.body ? JSON.parse(init.body) : {};
        tgCalls.push({ method, body });
        if (method === "getMe") {
          return Response.json({ ok: true, result: { id: 111, username: "MyTestAutoBot" } });
        }
        if (method === "getChatMember") {
          return Response.json({ ok: true, result: { status: "member" } });
        }
        if (method === "sendMessage" || method === "sendPhoto" || method === "sendVideo" || method === "sendDocument") {
          return Response.json({ ok: true, result: { message_id: 100 + tgCalls.length, photo: [{ file_id: "photo_1" }] } });
        }
        return Response.json({ ok: true, result: true });
      }
      return fetchHandler(url, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("normalizes shortlink domains and API keys robustly", () => {
    assert.equal(normalizeShortlinkDomain("https://WWW.LinkMorph.in/api?x=1"), "linkmorph.in");
    assert.equal(normalizeShortlinkDomain("https://shortxlinks.in/member/tools"), "shortxlinks.in");
    assert.equal(normalizeShortlinkDomain("  'http://127.0.0.1:8787/'  "), "127.0.0.1:8787");

    assert.equal(normalizeShortlinkKey("lm_api_123_abc"), "lm_api_123_abc");
    assert.equal(normalizeShortlinkKey("Bearer lm_api_123_abc"), "lm_api_123_abc");
    assert.equal(normalizeShortlinkKey("Authorization: Bearer lm_api_123_abc"), "lm_api_123_abc");
    assert.equal(normalizeShortlinkKey("api=my_sx_token_99"), "my_sx_token_99");
    assert.equal(normalizeShortlinkKey("api_key: lm_api_123_abc"), "lm_api_123_abc");
    assert.equal(
      normalizeShortlinkKey("https://linkmorph.in/api?api=lm_api_987_xyz&url=https://example.com"),
      "lm_api_987_xyz"
    );
    assert.equal(
      normalizeShortlinkKey("https://shortxlinks.com/api?api=sxl_tok_55&url="),
      "sxl_tok_55"
    );
    assert.equal(normalizeShortlinkKey("abc123=="), "abc123==");
  });

  it("handles LinkMorph /api, /api/v1/quick-shorten, /api/v1/links/batch, and nested {link:{short_url}}", async () => {
    await setSetting(env, "shortlink_domain", "www.linkmorph.in");
    await setSetting(env, "shortlink_key", "Bearer lm_api_0000_secret");

    // 1. LinkMorph 1-step GET /api
    const hits = [];
    fetchHandler = async (url, init) => {
      hits.push({ url, method: init.method || "GET", headers: init.headers });
      if (url.startsWith("https://linkmorph.in/api?")) {
        return Response.json({ status: "success", short_url: "https://linkmorph.in/ab12", shortenedUrl: "https://linkmorph.in/ab12" });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=v_123"), "https://linkmorph.in/ab12");
    assert.ok(hits[0].url.includes("api=lm_api_0000_secret"));

    // 2. Fallback to /api/v1/quick-shorten GET if /api returns 404
    fetchHandler = async (url) => {
      if (url.startsWith("https://linkmorph.in/api?")) return new Response("Not found", { status: 404 });
      if (url.startsWith("https://linkmorph.in/api/v1/quick-shorten?")) {
        return Response.json({ status: "success", short_url: "http://linkmorph.in/qs88" });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=v_123"), "https://linkmorph.in/qs88");

    // 3. Fallback to POST /api/v1/links/batch and nested { link: { short_url } }
    fetchHandler = async (url, init) => {
      if (url.includes("/api/v1/links/batch") && init.method === "POST") {
        assert.equal(init.headers.Authorization, "Bearer lm_api_0000_secret");
        return Response.json({ links: [{ id: "1", link: { short_url: "https://linkmorph.in/batch99" } }] });
      }
      return Response.json({ status: "error", message: "Method unavailable" }, { status: 401 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=v_123"), "https://linkmorph.in/batch99");

    // 4. Never return original longUrl when { url: longUrl, alias: "slug1" } is returned
    const orig = "https://t.me/MyTestAutoBot?start=v_123";
    fetchHandler = async (url) => {
      if (url.startsWith("https://linkmorph.in/api?")) {
        return Response.json({ links: [{ url: orig, alias: "slug1" }] });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, orig), "https://linkmorph.in/slug1");
  });

  it("handles ShortXLinks / ShortXURL / Oxiana APIs and rejects false-positive error strings", async () => {
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    await setSetting(env, "shortlink_key", "sxl_token_xyz");

    // 1. Standard ShortXLinks GET /api
    fetchHandler = async (url) => {
      if (url.startsWith("https://shortxlinks.in/api?")) {
        return Response.json({ status: "success", shortenedUrl: "https://shortxlinks.com/sX99" });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), "https://shortxlinks.com/sX99");

    // 2. Oxiana /api/v1/shorten when /api returns 404
    await setSetting(env, "shortlink_domain", "oxiana.io");
    fetchHandler = async (url) => {
      if (url.startsWith("https://oxiana.io/api?")) return new Response("Not found", { status: 404 });
      if (url.startsWith("https://oxiana.io/api/v1/shorten?")) {
        return Response.json({ status: "success", shortenedUrl: "https://oxiana.io/ox123", code: "ox123", brand: "shortxlinks" });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), "https://oxiana.io/ox123");

    // 3. Structured API error preserved instead of overwritten by 404 fallback
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    fetchHandler = async (url) => {
      if (url.startsWith("https://shortxlinks.in/api?")) {
        return Response.json({ status: "error", message: "Invalid API token", shortenedUrl: "" });
      }
      return new Response("404", { status: 404 });
    };
    const errRes = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.equal(errRes.url, null);
    assert.equal(errRes.error, "Invalid API token");

    // 4. Plain-text 200 error words must NOT become fake URLs
    fetchHandler = async () => new Response("Unauthorized", { status: 200 });
    const badPlain = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.equal(badPlain.url, null);

    // 5. Plain-text full URL IS accepted
    fetchHandler = async (url) => {
      if (url.startsWith("https://shortxlinks.in/api?")) {
        return new Response("https://shortxlinks.com/plain123", { status: 200 });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), "https://shortxlinks.com/plain123");
  });

  it("configures shortlink via owner /settings, auto-enables on first success, and gates media posts", async () => {
    // Owner starts domain setup
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq1",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 10 },
          data: "sl:domain",
        },
      }),
    }), env);

    // Owner sends domain with https:// and path
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 11,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: "https://linkmorph.in/",
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_domain"), "linkmorph.in");

    // Owner starts API key setup
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq2",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 12 },
          data: "sl:key",
        },
      }),
    }), env);

    fetchHandler = async (url) => {
      if (url.startsWith("https://linkmorph.in/api?")) {
        return Response.json({ status: "success", shortenedUrl: "https://linkmorph.in/testok" });
      }
      return new Response("404", { status: 404 });
    };

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 13,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: "Bearer lm_api_live_key_1234",
        },
      }),
    }), env);

    assert.equal(await getSetting(env, "shortlink_key"), "lm_api_live_key_1234");
    assert.equal(await shortlinkReady(env), true);
    const lastMsg = tgCalls.filter((c) => c.method === "sendMessage").pop();
    assert.match(lastMsg.body.text, /Test shortlink worked/);

    // Configure source and movies channels, test channel post shortening ON vs OFF
    await addChannel(env, "source", "-1001001", "Source", null);
    await addChannel(env, "lectures", "-1002002", "Movies", null);

    fetchHandler = async (url) => {
      if (url.startsWith("https://linkmorph.in/api?")) {
        return Response.json({ status: "success", short_url: "https://linkmorph.in/dl1" });
      }
      return new Response("404", { status: 404 });
    };

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        channel_post: {
          message_id: 50,
          chat: { id: -1001001, type: "channel" },
          sender_chat: { id: -1001001, type: "channel" },
          document: {
            file_id: "file_id_1",
            file_unique_id: "uniq_1",
            file_name: "Inception.2010.1080p.WEB-DL.Hindi.mkv",
            mime_type: "video/x-matroska",
            file_size: 1500000000,
          },
        },
      }),
    }), env);

    const post1 = tgCalls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === "-1002002").pop();
    assert.equal(post1.body.reply_markup.inline_keyboard[0][0].url, "https://linkmorph.in/dl1");

    // Turn shortlink OFF -> media post must NOT shorten
    await setSetting(env, "shortlink_enabled", "0");
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        channel_post: {
          message_id: 51,
          chat: { id: -1001001, type: "channel" },
          sender_chat: { id: -1001001, type: "channel" },
          document: {
            file_id: "file_id_2",
            file_unique_id: "uniq_2",
            file_name: "Interstellar.2014.1080p.WEB-DL.mkv",
            mime_type: "video/x-matroska",
            file_size: 1500000000,
          },
        },
      }),
    }), env);

    const post2 = tgCalls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === "-1002002").pop();
    assert.match(post2.body.reply_markup.inline_keyboard[0][0].url, /^https:\/\/bot\.example\.workers\.dev\/get\/b\d+$/);
  });

  it("verifies Mini App flow, bypass protection, 6-hour pass vs per-movie mode with ForceSub", async () => {
    await setSetting(env, "shortlink_enabled", "1");
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    await setSetting(env, "shortlink_key", "sx_live_key");
    await setSetting(env, "vpass_enabled", "0"); // Verify every movie mode!
    await addChannel(env, "forcesub", "-1003003", "Backup", "https://t.me/backup");

    // Insert 2 files
    await db.prepare("INSERT INTO files (file_id, file_unique_id, kind, send_as, title, size) VALUES (?, ?, 'lecture', 'document', ?, 1000)")
      .bind("fid1", "uq1", "Movie One").run();
    await db.prepare("INSERT INTO files (file_id, file_unique_id, kind, send_as, title, size) VALUES (?, ?, 'lecture', 'document', ?, 1000)")
      .bind("fid2", "uq2", "Movie Two").run();

    // User 555111 requests file 1
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 200,
          chat: { id: 555111, type: "private" },
          from: { id: 555111, first_name: "Alice" },
          text: "/start f1",
        },
      }),
    }), env);

    const verifyPrompt = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555111).pop();
    const webAppUrl = verifyPrompt.body.reply_markup.inline_keyboard[0][0].web_app.url;
    const token = new URL(webAppUrl).searchParams.get("t");
    assert.ok(token);

    // Call /api/verify-link inside Mini App
    fetchHandler = async (url) => {
      if (url.startsWith("https://shortxlinks.in/api?")) {
        return Response.json({ status: "success", shortenedUrl: "https://shortxlinks.com/vlink1" });
      }
      return new Response("404", { status: 404 });
    };
    const initData = makeInitData(env.BOT_TOKEN, { id: 555111, first_name: "Alice" });
    const apiRes = await worker.fetch(new Request("https://bot.example.workers.dev/api/verify-link", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Init-Data": initData },
      body: JSON.stringify({ token }),
    }), env);
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.url, "https://shortxlinks.com/vlink1");

    // Attempting immediate bypass (< MIN_VERIFY_SECONDS) fails without consuming token
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 201,
          chat: { id: 555111, type: "private" },
          from: { id: 555111, first_name: "Alice" },
          text: `/start v_${token}`,
        },
      }),
    }), env);
    assert.match(tgCalls.pop().body.text, /Bypass detected/);

    // Age token past MIN_VERIFY_SECONDS and redeem; ForceSub says user has NOT joined yet ("left")
    await db.prepare("UPDATE tokens SET created = ? WHERE token = ?").bind(Date.now() - (MIN_VERIFY_SECONDS + 2) * 1000, token).run();
    const realTgFetch = globalThis.fetch;
    let joinedForceSub = false;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/getChatMember")) {
        tgCalls.push({ method: "getChatMember", body: JSON.parse(init.body) });
        return Response.json({ ok: true, result: { status: joinedForceSub ? "member" : "left" } });
      }
      return realTgFetch(input, init);
    };

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 202,
          chat: { id: 555111, type: "private" },
          from: { id: 555111, first_name: "Alice" },
          text: `/start v_${token}`,
        },
      }),
    }), env);

    // Should prompt ForceSub "Try Again / Get File" (chk:1)
    const fsMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555111).pop();
    assert.equal(fsMsg.body.reply_markup.inline_keyboard[1][0].callback_data, "chk:1");

    // Even in vpass=0 mode, targeted ForceSub grace works for file 1, NOT for file 2!
    assert.equal(await isVerifiedLast6Hours(env, "555111"), false);
    assert.equal(await isVerifiedForTarget(env, "555111", 1), true);
    assert.equal(await isVerifiedForTarget(env, "555111", 2), false);

    // Now user joins ForceSub and taps chk:1 -> receives Movie One without re-verifying!
    joinedForceSub = true;
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_chk",
          from: { id: 555111, first_name: "Alice" },
          message: { chat: { id: 555111, type: "private" }, message_id: 203 },
          data: "chk:1",
        },
      }),
    }), env);

    const docSent = tgCalls.find((c) => c.method === "sendDocument" && c.body.chat_id === 555111);
    assert.ok(docSent);
    assert.equal(docSent.body.document, "fid1");

    // Requesting file 2 immediately must require a fresh verification because vpass_enabled = "0"!
    const beforeVerifyCount = tgCalls.filter((c) => c.method === "sendMessage" && /Verification Required/.test(c.body.text || "")).length;
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 204,
          chat: { id: 555111, type: "private" },
          from: { id: 555111, first_name: "Alice" },
          text: "/start f2",
        },
      }),
    }), env);
    const afterVerifyCount = tgCalls.filter((c) => c.method === "sendMessage" && /Verification Required/.test(c.body.text || "")).length;
    assert.equal(afterVerifyCount, beforeVerifyCount + 1);
  });

  it("caps daily digest length cleanly under Telegram 4096 chars and preserves persisted app_origin", async () => {
    await setSetting(env, "app_origin", "https://persisted.example.workers.dev");
    await addChannel(env, "forcesub", "-100999", "Updates", "https://t.me/updates");
    await ensureExtraTables(env);

    for (let i = 1; i <= 30; i++) {
      await db.prepare("INSERT INTO batches (group_key, quality, title, items_json, updated) VALUES (?, 'ALL', ?, ?, ?)")
        .bind(
          `movie:very_long_movie_title_${i}:2026`,
          `A Very Long Movie Title Number ${i} Extended Edition Part ${i} With Extra Words`,
          JSON.stringify([{ rowId: i, quality: "1080p", audioLangs: ["Hindi", "English", "Tamil", "Telugu"] }]),
          Date.now()
        ).run();
    }

    const res = await sendDailyDigest(env, { tg, getChannels, getSetting, setSetting, makeDeepLink });
    assert.equal(res.ok, true);
    const sent = tgCalls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "-100999");
    assert.ok(sent);
    assert.ok(sent.body.text.length <= 4096, `Digest length ${sent.body.text.length} exceeded 4096`);
    assert.ok(sent.body.text.includes("https://persisted.example.workers.dev/get/b"));
  });

  it("blocks non-owners from admin callbacks", async () => {
    await setSetting(env, "shortlink_domain", "linkmorph.in");
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_unauth",
          from: { id: 12345, first_name: "Intruder" },
          message: { chat: { id: 12345, type: "private" }, message_id: 1 },
          data: "sl:toggle",
        },
      }),
    }), env);
    const ans = tgCalls.find((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "cq_unauth");
    assert.ok(ans);
    assert.equal(ans.body.show_alert, true);
    assert.equal(await getSetting(env, "shortlink_enabled"), null);
  });

  it("handles edge cases: error objects with dummy shortenedUrl, !APP_ORIGIN failure safety, /status diagnostics, and legacy rm:", async () => {
    // 1. Error object containing a non-empty shortenedUrl or object error must still return null
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    await setSetting(env, "shortlink_key", "bad_key");
    fetchHandler = async () => Response.json({
      status: "error",
      error: { message: "Token revoked" },
      shortenedUrl: "https://shortxlinks.com/error",
    });
    const rErr = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=f1");
    assert.equal(rErr.url, null);
    assert.equal(rErr.error, "Token revoked");

    // 2. When shortlink fails and !APP_ORIGIN (non-https origin), sendVerifyLink must NOT send unshortened bypass link
    await setSetting(env, "shortlink_enabled", "1");
    await db.prepare("INSERT INTO files (file_id, file_unique_id, kind, send_as, title, size) VALUES (?, ?, 'lecture', 'document', ?, 1000)")
      .bind("fid_bypass_check", "uq_bypass", "Test Movie").run();
    await worker.fetch(new Request("http://127.0.0.1:8787/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 300,
          chat: { id: 777001, type: "private" },
          from: { id: 777001, first_name: "Bob" },
          text: "/start f1",
        },
      }),
    }), env);
    const bobMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 777001).pop();
    assert.match(bobMsg.body.text, /temporarily busy/);
    assert.equal(bobMsg.body.reply_markup, undefined);

    // 3. Owner /status reports detailed shortlink error
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 301,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: "/status",
        },
      }),
    }), env);
    const statusMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 999000).pop();
    assert.match(statusMsg.body.text, /Shortlink: NOT working \(Token revoked\)/);

    // 4. Legacy 3-part rm:role:chatId callback removes negative channel ID cleanly
    await addChannel(env, "source", "-100888777", "Legacy Source", null);
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_rm_legacy",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 302 },
          data: "rm:source:-100888777",
        },
      }),
    }), env);
    const remaining = await getChannels(env, "source");
    assert.equal(remaining.length, 0);
  });

  it("handles pasted templates/curl/masked keys, oxiana routing, filename false-positives, and early auth-error exit", async () => {
    assert.equal(normalizeShortlinkDomain("https://www.oxiana.io/developers"), "oxiana.io");
    assert.equal(normalizeShortlinkDomain("www.shortxlinks.in"), "shortxlinks.in");
    assert.equal(normalizeShortlinkDomain("www.shortxlinks.com"), "shortxlinks.com");
    assert.equal(normalizeShortlinkDomain("www.softurl.in"), "softurl.in");

    assert.equal(normalizeShortlinkKey("api=sx_key_1&url=https://example.com"), "sx_key_1");
    assert.equal(normalizeShortlinkKey("api_key=lm_api_abc_123&url=https://example.com"), "lm_api_abc_123");
    assert.equal(normalizeShortlinkKey('curl "https://linkmorph.in/api?api=lm_api_curl_99"'), "lm_api_curl_99");
    assert.equal(normalizeShortlinkKey('curl -H "Authorization: Bearer lm_api_hdr_77"'), "lm_api_hdr_77");

    // Masked key rejected cleanly without throwing ByteString error
    await setSetting(env, "shortlink_domain", "linkmorph.in");
    await setSetting(env, "shortlink_key", "lm_api_id_••••••••••••");
    assert.equal(await shortlinkReady(env), false);
    const maskedRes = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=f1");
    assert.equal(maskedRes.url, null);
    assert.match(maskedRes.error, /masked/i);

    // Owner sending masked key in /settings gets clear warning
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_masked",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 400 },
          data: "sl:key",
        },
      }),
    }), env);
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 401,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: "lm_api_1234_••••••••",
        },
      }),
    }), env);
    assert.match(tgCalls.filter((c) => c.method === "sendMessage").pop().body.text, /masked API key/i);

    // Oxiana hits /api/v1/shorten FIRST (1 request, not /api HTML)
    await setSetting(env, "shortlink_domain", "www.oxiana.io");
    await setSetting(env, "shortlink_key", "ox_token_123");
    const oxCalls = [];
    fetchHandler = async (url) => {
      oxCalls.push(url);
      if (url.startsWith("https://oxiana.io/api/v1/shorten?")) {
        return Response.json({ status: "success", shortenedUrl: "https://oxiana.io/fast1" });
      }
      return new Response("<html>200</html>", { status: 200 });
    };
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), "https://oxiana.io/fast1");
    assert.equal(oxCalls.length, 1);

    // Definitive auth error stops early (1 request instead of 4+)
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    const authCalls = [];
    fetchHandler = async (url) => {
      authCalls.push(url);
      return Response.json({ status: "error", message: "Invalid API token", shortenedUrl: "" });
    };
    const authErr = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.equal(authErr.url, null);
    assert.equal(authErr.error, "Invalid API token");
    assert.equal(authCalls.length, 1);

    // Trailing-slash echo must NOT return original URL; plain-text filenames must NOT become fake URLs
    await setSetting(env, "shortlink_domain", "linkmorph.in");
    await setSetting(env, "shortlink_key", "lm_api_0000_valid");
    fetchHandler = async (url) => {
      if (url.startsWith("https://linkmorph.in/api?")) {
        return Response.json({ links: [{ url: "https://example.com/", alias: "abc12" }] });
      }
      return new Response("404", { status: 404 });
    };
    assert.equal(await shortenUrl(env, "https://example.com"), "https://linkmorph.in/abc12");

    await setSetting(env, "shortlink_domain", "shortxlinks.com");
    await setSetting(env, "shortlink_key", "sx_live");
    fetchHandler = async () => new Response("error.txt", { status: 200 });
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), null);

    // CakePHP/AdLinkFly array error extraction
    fetchHandler = async () => Response.json({ status: "error", message: ["Invalid URL format"] });
    const arrErr = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.equal(arrErr.error, "Invalid URL format");

    // shortxurl.in 404 gives helpful guidance
    await setSetting(env, "shortlink_domain", "shortxurl.in");
    fetchHandler = async () => new Response("<html>404</html>", { status: 404 });
    const sxuErr = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.match(sxuErr.error, /shortxlinks\.com or oxiana\.io/);
  });

  it("handles double-tap /start v_ in per-movie mode, anonymous channel posts, caption cap, /skipads origin, and digest failures", async () => {
    // 1. Double-tap /start v_token in vpass_enabled = "0" when user ALREADY passed ForceSub
    await setSetting(env, "shortlink_enabled", "1");
    await setSetting(env, "vpass_enabled", "0");
    await db.prepare("INSERT INTO files (file_id, file_unique_id, kind, send_as, title, size) VALUES (?, ?, 'lecture', 'document', ?, 1000)")
      .bind("fid_dbl", "uq_dbl", "Movie Dbl").run();
    await db.prepare("INSERT INTO tokens (token, user_id, file_row_id, created) VALUES (?, ?, ?, ?)")
      .bind("tokdbl1234", "555222", 1, Date.now() - (MIN_VERIFY_SECONDS + 2) * 1000).run();

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: { message_id: 500, chat: { id: 555222, type: "private" }, from: { id: 555222, first_name: "U" }, text: "/start v_tokdbl1234" },
      }),
    }), env);
    assert.equal(tgCalls.filter((c) => c.method === "sendDocument" && c.body.chat_id === 555222).length, 1);

    // Second tap within 120s must NOT emit false "invalid or has expired" error!
    const beforeMsgs = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555222).length;
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: { message_id: 501, chat: { id: 555222, type: "private" }, from: { id: 555222, first_name: "U" }, text: "/start v_tokdbl1234" },
      }),
    }), env);
    const afterMsgs = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555222).length;
    assert.equal(afterMsgs, beforeMsgs);

    // 2. Anonymous channel_post without from or sender_chat + 1024-char photo caption guard
    await addChannel(env, "source", "-1006001", "Src", null);
    await addChannel(env, "lectures", "-1006002", "Dst", null);
    await setSetting(env, "shortlink_enabled", "0");
    await setSetting(env, "meta_enabled", "1");
    await setSetting(env, "tmdb_key", "tmdb_fake");
    fetchHandler = async (url) => {
      if (url.includes("themoviedb.org")) {
        return Response.json({
          results: [{
            title: "Very Long Movie Title",
            release_date: "2025-01-01",
            vote_average: 8.5,
            overview: "X".repeat(950),
            poster_path: "/poster.jpg",
          }],
        });
      }
      return new Response("404", { status: 404 });
    };
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        channel_post: {
          message_id: 600,
          chat: { id: -1006001, type: "channel" },
          document: {
            file_id: "fid_anon",
            file_unique_id: "uq_anon",
            file_name: "Long.Movie.2025.1080p.Hindi.English.mkv",
            mime_type: "video/x-matroska",
            file_size: 2000000000,
          },
        },
      }),
    }), env);
    const photoPost = tgCalls.find((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "-1006002");
    assert.ok(photoPost);
    assert.ok(photoPost.body.caption.length <= 1024, `Caption ${photoPost.body.caption.length} exceeded 1024`);

    // 3. /skipads blocks non-https origin (uses persisted https origin or refuses gracefully)
    await db.prepare("DELETE FROM settings WHERE key = 'app_origin'").run();
    await worker.fetch(new Request("http://127.0.0.1:8787/", {
      method: "POST",
      body: JSON.stringify({
        message: { message_id: 610, chat: { id: 555222, type: "private" }, from: { id: 555222, first_name: "U" }, text: "/skipads" },
      }),
    }), env);
    const skipMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555222).pop();
    assert.match(skipMsg.body.text, /isn't available yet/);

    // 4. Digest returns ok:false if Telegram rejects all channel posts
    await addChannel(env, "forcesub", "-1007001", "DeadChan", "https://t.me/dead");
    const realTgFetch2 = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/sendMessage") || url.endsWith("/sendPhoto")) {
        return Response.json({ ok: false, error_code: 403, description: "Forbidden" });
      }
      return realTgFetch2(input, init);
    };
    const dRes = await sendDailyDigest(env, { tg, getChannels, getSetting, setSetting, makeDeepLink });
    assert.equal(dRes.ok, false);
    globalThis.fetch = realTgFetch2;

    // 5. sl:toggle by owner turns ON and runs live check
    await setSetting(env, "shortlink_domain", "shortxlinks.com");
    await setSetting(env, "shortlink_key", "sx_good_key");
    await setSetting(env, "shortlink_enabled", "0");
    fetchHandler = async () => Response.json({ status: "success", shortenedUrl: "https://shortxlinks.com/ok9" });
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_sl_on",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 620 },
          data: "sl:toggle",
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_enabled"), "1");
    const editMsg = tgCalls.filter((c) => c.method === "editMessageText").pop();
    assert.match(editMsg.body.text, /turned ON & test worked/);

    // 6. checkChannel handles getMe transient failure without crashing
    const { checkChannel } = await import("../src/menus.js");
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -100777, type: "channel", title: "C" } });
      if (url.endsWith("/getMe")) return Response.json({ ok: false, error_code: 502, description: "Bad Gateway" });
      return realTgFetch2(input, init);
    };
    const chkErr = await checkChannel(env, "-100777", "lectures");
    assert.match(chkErr.error, /Could not verify bot info/);
  });

  it("extracts JSON/curl keys, rejects empty ?api= URLs, guards sl:toggle/menu, non-https fallback, PDF caption/fallback, and webapp scripts", async () => {
    // Re-exports from index.js remain intact
    assert.equal(typeof indexShortenUrl, "function");
    assert.equal(typeof indexShortenUrlDetailed, "function");

    // 1. JSON & curl POST key extraction + empty parameter rejection
    assert.equal(
      normalizeShortlinkKey(`curl -X POST https://linkmorph.in/api/v1/quick-shorten -H "Content-Type: application/json" -d '{"api_key":"lm_api_post_123","url":"https://example.com"}'`),
      "lm_api_post_123"
    );
    assert.equal(
      normalizeShortlinkKey(`curl -X POST https://linkmorph.in/api/v1/quick-shorten -d "{\\"api_key\\":\\"lm_api_win_45\\",\\"url\\":\\"https://example.com\\"}"`),
      "lm_api_win_45"
    );
    assert.equal(
      normalizeShortlinkKey(`{"api_key": "lm_api_json_789", "url": "https://example.com"}`),
      "lm_api_json_789"
    );
    assert.equal(
      normalizeShortlinkKey(`curl -d "api_key=lm_form_11&url=https://example.com"`),
      "lm_form_11"
    );
    assert.equal(normalizeShortlinkKey(`api_key="lm_quoted_22"`), "lm_quoted_22");
    assert.equal(normalizeShortlinkKey(`"api_key": "lm_api_pair_33"`), "lm_api_pair_33");
    assert.equal(normalizeShortlinkKey("https://linkmorph.in/api?api=&url=https://example.com"), "");
    assert.equal(normalizeShortlinkKey("https://linkmorph.in/api?api_key=&url=https://example.com"), "");
    assert.equal(normalizeShortlinkKey("https://linkmorph.in/api"), "");
    assert.equal(normalizeShortlinkKey(`curl -X POST https://linkmorph.in/api/v1/quick-shorten -d '{"api_key":"","url":"https://example.com"}'`), "");
    assert.equal(normalizeShortlinkKey("api=&url=https://example.com"), "");

    // handleSettingInput rejects empty-key template URL without saving it, then accepts POST curl
    await setSetting(env, "shortlink_domain", "linkmorph.in");
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_key_empty",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 700 },
          data: "sl:key",
        },
      }),
    }), env);
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 701,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: "https://linkmorph.in/api?api=&url=https://example.com",
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_key"), null);
    assert.match(tgCalls.filter((c) => c.method === "sendMessage").pop().body.text, /Invalid API key/);

    fetchHandler = async (url, init) => {
      if (url.includes("/api/v1/quick-shorten") && init.method === "POST") {
        const b = JSON.parse(init.body);
        assert.equal(b.api_key, "lm_api_curl_post_ok");
        return Response.json({ status: "success", short_url: "https://linkmorph.in/postok" });
      }
      return new Response("404", { status: 404 });
    };
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        message: {
          message_id: 702,
          chat: { id: 999000, type: "private" },
          from: { id: 999000, first_name: "Owner" },
          text: `curl -X POST https://linkmorph.in/api/v1/quick-shorten -d '{"api_key":"lm_api_curl_post_ok","url":"https://example.com"}'`,
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_key"), "lm_api_curl_post_ok");
    assert.equal(await getSetting(env, "shortlink_enabled"), "1");

    // 2. parseShortUrl must NOT treat error response { code: "UNAUTHORIZED", message: "..." } as a slug
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    await setSetting(env, "shortlink_key", "sx_test_key");
    fetchHandler = async () => Response.json({ code: "UNAUTHORIZED", message: "Bad API key" }, { status: 401 });
    const errCodeRes = await shortenUrlDetailed(env, "https://t.me/MyTestAutoBot?start=b1");
    assert.equal(errCodeRes.url, null);
    assert.equal(errCodeRes.error, "Bad API key");

    // 3. sl:toggle refuses to enable if saved shortlink_key is masked / non-ASCII, and buildShortlinkMenu doesn't show ✅ ON
    await setSetting(env, "shortlink_enabled", "0");
    await setSetting(env, "shortlink_key", "lm_api_••••_bad");
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_toggle_masked",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 710 },
          data: "sl:toggle",
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_enabled"), "0");
    const maskedToggleEdit = tgCalls.filter((c) => c.method === "editMessageText").pop();
    assert.match(maskedToggleEdit.body.text, /masked/i);

    await setSetting(env, "shortlink_enabled", "1");
    const badMenu = await buildShortlinkMenu(env);
    assert.doesNotMatch(badMenu.text, /✅ ON/);
    assert.match(badMenu.text, /Invalid\/Masked/);

    // 4. makeDeepLink, sendVerifyLink, and sendSkipAds fall back to persisted https app_origin even if APP_ORIGIN is non-https
    await setSetting(env, "app_origin", "https://persisted.example.workers.dev");
    setAppOrigin("http://127.0.0.1:8787");
    const deep = await makeDeepLink(env, "b99");
    assert.equal(deep, "https://persisted.example.workers.dev/get/b99");

    await sendVerifyLink(env, 555333, 555333, 1, "Fallback Test");
    const vMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555333).pop();
    assert.match(vMsg.body.reply_markup.inline_keyboard[0][0].web_app.url, /^https:\/\/persisted\.example\.workers\.dev\/verify\?t=/);

    await sendSkipAds(env, 555333, 555333);
    const sMsg = tgCalls.filter((c) => c.method === "sendMessage" && c.body.chat_id === 555333).pop();
    assert.equal(sMsg.body.reply_markup.inline_keyboard[0][0].web_app.url, "https://persisted.example.workers.dev/app");

    // 5. PDF channel post guards 1024-char photo caption and falls back to sendMessage if sendPhoto fails
    await addChannel(env, "source", "-1008001", "SrcPDF", null);
    await addChannel(env, "pdfs", "-1008002", "DstPDF", null);
    await setSetting(env, "cover_pdf", "bad_cover_file_id");
    await setSetting(env, "shortlink_enabled", "0");

    const realTgFetch3 = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/sendPhoto")) {
        const body = JSON.parse(init.body);
        tgCalls.push({ method: "sendPhoto", body });
        assert.ok(body.caption.length <= 1024, `PDF caption ${body.caption.length} exceeded 1024`);
        return Response.json({ ok: false, error_code: 400, description: "Bad Request: wrong file identifier" });
      }
      return realTgFetch3(input, init);
    };
    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        channel_post: {
          message_id: 800,
          chat: { id: -1008001, type: "channel" },
          sender_chat: { id: -1008001, type: "channel" },
          document: {
            file_id: "pdf_fid_1",
            file_unique_id: "pdf_uq_1",
            file_name: "notes.pdf",
            mime_type: "application/pdf",
            file_size: 4096000,
          },
          caption: "A & B ".repeat(220),
        },
      }),
    }), env);
    globalThis.fetch = realTgFetch3;

    const pdfPhotoAttempt = tgCalls.find((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "-1008002");
    assert.ok(pdfPhotoAttempt);
    assert.ok(pdfPhotoAttempt.body.caption.length <= 1024);
    const pdfFallbackMsg = tgCalls.find((c) => c.method === "sendMessage" && String(c.body.chat_id) === "-1008002");
    assert.ok(pdfFallbackMsg);
    assert.match(pdfFallbackMsg.body.reply_markup.inline_keyboard[0][0].url, /\/get\/f\d+$/);

    // 6. WebApp inline scripts compile cleanly and behave properly at runtime (openTelegramLink + APP_HTML error UI)
    const verifyScript = VERIFY_HTML.match(/<script>([\s\S]*?)<\/script>/g).pop().replace(/^<script>|<\/script>$/g, "");
    const appScript = APP_HTML.match(/<script>([\s\S]*?)<\/script>/g).pop().replace(/^<script>|<\/script>$/g, "");
    new vm.Script(verifyScript);
    new vm.Script(appScript);

    // Execute VERIFY_HTML script in sandbox with https://t.me/ URL
    const verifyNodes = { title: { textContent: "" }, desc: { textContent: "" }, go: { style: {}, disabled: false }, err: { textContent: "" } };
    let openedTgUrl = null;
    let openedExtUrl = null;
    vm.runInNewContext(verifyScript, {
      document: { getElementById: (id) => verifyNodes[id] },
      location: { search: "?t=tok123", href: "" },
      URLSearchParams,
      setTimeout: () => {},
      fetch: async () => ({ json: async () => ({ url: "https://t.me/MyTestAutoBot?start=v_tok123" }) }),
      window: {
        open: (u) => { openedExtUrl = u; },
        Telegram: {
          WebApp: {
            initData: "user=1",
            ready() {},
            expand() {},
            close() {},
            openTelegramLink: (u) => { openedTgUrl = u; },
            openLink: (u) => { openedExtUrl = u; },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    verifyNodes.go.onclick();
    assert.equal(openedTgUrl, "https://t.me/MyTestAutoBot?start=v_tok123");
    assert.equal(openedExtUrl, null);

    // Execute APP_HTML script in sandbox and verify startPay / startStars surface d.error
    const appElements = [];
    const makeEl = (tag) => {
      const node = {
        tagName: tag, className: "", id: "", textContent: "", children: [],
        appendChild(c) { this.children.push(c); return c; },
        removeChild(c) { this.children = this.children.filter((x) => x !== c); },
        get firstChild() { return this.children[0] || null; },
      };
      appElements.push(node);
      return node;
    };
    const appRoot = makeEl("div");
    appRoot.id = "root";
    const appCtx = {
      document: {
        getElementById: (id) => (id === "root" ? appRoot : appElements.find((e) => e.id === id) || null),
        createElement: makeEl,
      },
      window: {
        Telegram: { WebApp: { initData: "user=1", ready() {}, expand() {}, openInvoice() {} } },
      },
      fetch: async (path) => {
        if (path === "/api/me") {
          return {
            json: async () => ({
              premium_until: null,
              upi_ready: true,
              stars_ready: true,
              plans: [{ key: "week", name: "1 Week", price: 20, stars: 12 }],
            }),
          };
        }
        return { json: async () => ({ error: "Payment gateway limit reached" }) };
      },
    };
    vm.runInNewContext(appScript, appCtx);
    await new Promise((r) => setTimeout(r, 10));
    const planBtn = appRoot.children.find((c) => c.tagName === "button");
    planBtn.onclick();
    const payUpiBtn = appRoot.children.find((c) => c.tagName === "button" && c.textContent.includes("Pay with UPI"));
    payUpiBtn.onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appCtx.document.getElementById("app-err").textContent, "Payment gateway limit reached");

    const payStarsBtn = appRoot.children.find((c) => c.tagName === "button" && c.textContent.includes("Pay with Stars"));
    payStarsBtn.onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appCtx.document.getElementById("app-err").textContent, "Payment gateway limit reached");
  });

  it("resists destination ?token= leaks, quoted headers, invalid domains, status=Error/401 slugs, and emoji surrogate truncation", async () => {
    // 1. Destination URL ?token= / ?key= inside curl, JSON, or ?api=&url= must NOT leak as API key
    assert.equal(
      normalizeShortlinkKey(`curl -X POST https://linkmorph.in/api/v1/quick-shorten -d '{"url":"https://example.com?token=not_me","api_key":"lm_api_real"}'`),
      "lm_api_real"
    );
    assert.equal(normalizeShortlinkKey("https://linkmorph.in/api?api=&url=https://example.com?token=not_me"), "");
    assert.equal(normalizeShortlinkKey("https://shortxlinks.in/api?url=https://example.com?token=not_me"), "");
    assert.equal(normalizeShortlinkKey("api=&url=example.com?token=not_me"), "");
    assert.equal(
      normalizeShortlinkKey(`curl -X POST https://linkmorph.in/api/v1/quick-shorten -d '{"api_key":"","url":"https://example.com?token=not_me"}'`),
      ""
    );
    assert.equal(normalizeShortlinkKey('X-API-Key: "my_key_123"'), "my_key_123");
    assert.equal(normalizeShortlinkKey('Authorization: "Bearer my_key_123"'), "my_key_123");
    assert.equal(normalizeShortlinkKey("Authorization: Bearer\n-d '{\"api_key\":\"lm_line_ok\"}'"), "lm_line_ok");

    // 2. Domain validation parity across isValidShortlinkDomain, shortlinkReady, sl:toggle, and handleSettingInput
    assert.equal(isValidShortlinkDomain("linkmorph.in"), true);
    assert.equal(isValidShortlinkDomain("http://127.0.0.1:8787/"), true);
    assert.equal(isValidShortlinkDomain("localhost:8787"), true);
    assert.equal(isValidShortlinkDomain("localhostfoo"), false);
    assert.equal(isValidShortlinkDomain("bad domain"), false);
    assert.equal(isValidShortlinkDomain("example..com"), false);

    await setSetting(env, "shortlink_domain", "bad domain");
    await setSetting(env, "shortlink_key", "sx_valid_key");
    await setSetting(env, "shortlink_enabled", "0");
    assert.equal(await shortlinkReady(env), false);

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        callback_query: {
          id: "cq_bad_dom",
          from: { id: 999000, first_name: "Owner" },
          message: { chat: { id: 999000, type: "private" }, message_id: 800 },
          data: "sl:toggle",
        },
      }),
    }), env);
    assert.equal(await getSetting(env, "shortlink_enabled"), "0");
    assert.match(tgCalls.filter((c) => c.method === "editMessageText").pop().body.text, /invalid/i);

    await setSetting(env, "shortlink_enabled", "1");
    assert.equal(await shortlinkReady(env), false);
    const badDomMenu = await buildShortlinkMenu(env);
    assert.match(badDomMenu.text, /Invalid\/Masked/);

    // 3. parseShortUrl rejects capitalized/numeric error statuses and uppercase constant codes on HTTP 200, accepts status="ok" slug
    await setSetting(env, "shortlink_domain", "shortxlinks.in");
    await setSetting(env, "shortlink_key", "sx_key");
    fetchHandler = async () => Response.json({ status: "Error", code: "BAD_KEY" }, { status: 200 });
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), null);

    fetchHandler = async () => Response.json({ status: 401, code: "KEY_EXPIRED" }, { status: 200 });
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), null);

    fetchHandler = async () => Response.json({ code: "INVALID_API_KEY" }, { status: 200 });
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), null);

    fetchHandler = async () => Response.json({ status: "ok", message: "Shortened", code: "ab12" }, { status: 200 });
    assert.equal(await shortenUrl(env, "https://t.me/MyTestAutoBot?start=b1"), "https://shortxlinks.in/ab12");

    // 4. Emoji PDF caption truncation > 1024 chars never splits a UTF-16 surrogate pair
    await addChannel(env, "source", "-1009101", "SrcEmojiPDF", null);
    await addChannel(env, "pdfs", "-1009102", "DstEmojiPDF", null);
    await setSetting(env, "cover_pdf", "valid_cover_fid");
    await setSetting(env, "shortlink_enabled", "0");

    await worker.fetch(new Request("https://bot.example.workers.dev/", {
      method: "POST",
      body: JSON.stringify({
        channel_post: {
          message_id: 900,
          chat: { id: -1009101, type: "channel" },
          sender_chat: { id: -1009101, type: "channel" },
          document: {
            file_id: "pdf_emoji_fid",
            file_unique_id: "pdf_emoji_uq",
            file_name: "emoji.pdf",
            mime_type: "application/pdf",
            file_size: 2048000,
          },
          caption: "🔥".repeat(600),
        },
      }),
    }), env);
    const emojiPdfPhoto = tgCalls.find((c) => c.method === "sendPhoto" && String(c.body.chat_id) === "-1009102");
    assert.ok(emojiPdfPhoto);
    assert.ok(emojiPdfPhoto.body.caption.length <= 1024);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiPdfPhoto.body.caption), false);
  });
});
