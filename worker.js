import { DurableObject } from "cloudflare:workers";
// Tape: static site plus one small API.
// GET /api/bars?s=NQ&d=2026-11-25 -> {d, s, tf, b: [[minuteOfNewYorkDay, open, high, low, close], ...]}
// Minute candles of the CME front-month future for one New York calendar day, fetched from Yahoo's public chart
// endpoint on demand and cached at the edge. Nothing is stored in the repo. Yahoo keeps 1-minute data for about
// 30 days and 5-minute data for about 60 days; older days answer 404 and the app falls back to its sketch.

const SYMS = { NQ: "NQ=F", MNQ: "NQ=F", ES: "ES=F", MES: "ES=F", YM: "YM=F", MYM: "YM=F", RTY: "RTY=F", M2K: "RTY=F", GC: "GC=F", MGC: "GC=F", CL: "CL=F", MCL: "CL=F" };
const DAY = 864e5;

// minutes to add to UTC to get New York wall time at the instant ms
function nyOffset(ms) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(ms)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return Math.round((Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 6e4) * 6e4) / 6e4);
}
// UTC ms of New York midnight that starts the given day
function nyMidnight(day) {
  const [y, m, d] = day.split("-").map(Number), guess = Date.UTC(y, m - 1, d);
  let t = guess - nyOffset(guess) * 6e4; t = guess - nyOffset(t) * 6e4; return t;
}

function json(body, status, maxAge) {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + maxAge, "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
}

export function toBars(chart, start) {
  const r = chart && chart.chart && chart.chart.result && chart.chart.result[0]; if (!r || !r.timestamp) return [];
  const q = r.indicators && r.indicators.quote && r.indicators.quote[0]; if (!q) return [];
  const out = [];
  r.timestamp.forEach((ts, i) => {
    const ms = ts * 1000, o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
    if (ms < start || ms >= start + DAY || ![o, h, l, c].every(v => typeof v === "number" && isFinite(v)) || h < l) return;
    const mn = Math.floor((ms - start) / 6e4); const k = (n) => Math.round(n * 100) / 100;
    if (out.length && out[out.length - 1][0] === mn) return;
    out.push([mn, k(o), k(h), k(l), k(c)]);
  });
  return out;
}

async function bars(url, ctx) {
  const s = String(url.searchParams.get("s") || "NQ").toUpperCase(), d = String(url.searchParams.get("d") || "");
  const ticker = SYMS[s]; if (!ticker || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: "bad request" }, 400, 3600);
  const start = nyMidnight(d), now = Date.now(), age = now - start;
  if (age < -DAY) return json({ error: "future" }, 404, 600);
  const tf = age < 29 * DAY ? "1m" : age < 58 * DAY ? "5m" : null;
  if (!tf) return json({ error: "too old" }, 404, 86400);

  const cache = caches.default, key = new Request("https://bars.tape/" + ticker + "/" + d + "/" + tf);
  const hit = await cache.match(key); if (hit) return hit;

  const qs = "?period1=" + Math.floor(start / 1000) + "&period2=" + Math.floor((start + DAY) / 1000) + "&interval=" + tf + "&includePrePost=true";
  let data = null;
  for (const host of ["query1", "query2"]) {
    try {
      const r = await fetch("https://" + host + ".finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ticker) + qs, { headers: { "user-agent": "Mozilla/5.0 (compatible; TapeLab/1.0)", "accept": "application/json" } });
      if (r.ok) { data = await r.json(); break; }
    } catch (e) {}
  }
  if (!data) return json({ error: "upstream" }, 502, 60);
  const b = toBars(data, start);
  if (b.length < 8) return json({ error: "no data" }, 404, start + DAY < now ? 21600 : 300);
  const done = start + DAY + 3600e3 < now, res = json({ d, s, tf, src: "yahoo", b }, 200, done ? 7 * 86400 : 120);
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---------- Setup watcher: TradingView alert webhooks, kept per user in a small Durable Object ----------
// POST /api/hook/open   {k}  + Authorization: Bearer <Supabase session>   opens the room for a Smart Money / Ultra account
// POST /api/hook?k=KEY  body = the alert message (JSON or text)           what TradingView calls
// GET  /api/hook/events?k=KEY&after=ID                                    the app reads new events
// KEY is 32 hex characters made on the user's device; whoever holds it can post and read, nobody else.
const SB_URL = "https://eqzcsmqfykihipzppdih.supabase.co", SB_KEY = "sb_publishable_lYAf4dK6PbTx0aZ4W-8hNQ_FnoS7nhZ";   // publishable key, the same one the page uses
const KEY_RE = /^[a-f0-9]{32}$/, HOOK_PLANS = { ultra: 1 };

export class HookRoom extends DurableObject {
  async open(uid) { await this.ctx.storage.put("uid", String(uid)); const early = (await this.ctx.storage.get("early")) || [];
    if (early.length) { let list = (await this.ctx.storage.get("ev")) || [], n = (await this.ctx.storage.get("n")) || 0; early.forEach(e => { n++; list.push({ id: n, ts: e.ts, d: e.d }); }); await this.ctx.storage.put({ ev: list.slice(-40), n }); await this.ctx.storage.delete("early"); }
    return true; }
  // last time TradingView reached this room (also counts posts that arrived before the room was opened)
  async seen() { return (await this.ctx.storage.get("hit")) || 0; }
  // per-account index: one key for the whole account, whichever device opens first; a key that TradingView actually uses wins
  async claim(k, kHit, curHit) { const cur = await this.ctx.storage.get("k");
    if (!cur || (k !== cur && kHit > curHit)) { await this.ctx.storage.put("k", k); return k; } return cur; }
  async cur() { return (await this.ctx.storage.get("k")) || ""; }
  async push(d) {
    const now = Date.now(); await this.ctx.storage.put("hit", now);
    const uid = await this.ctx.storage.get("uid"); if (!uid) { await this.ctx.storage.put("early", [...((await this.ctx.storage.get("early")) || []), { ts: now, d }].slice(-10)); return "closed"; } let list = (await this.ctx.storage.get("ev")) || [], n = (await this.ctx.storage.get("n")) || 0;
    if (list.filter(e => now - e.ts < 60000).length >= 30) return "busy";   // a runaway alert cannot flood the room
    n++; list.push({ id: n, ts: now, d }); if (list.length > 40) list = list.slice(-40);
    await this.ctx.storage.put({ ev: list, n }); return "ok";
  }
  async list(after) {
    const uid = await this.ctx.storage.get("uid"); if (!uid) return null;
    const list = (await this.ctx.storage.get("ev")) || []; return list.filter(e => e.id > after);
  }
}

function hjson(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
}
async function hookOpen(request, env) {
  const tok = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""); let k = "";
  try { k = String((await request.json()).k || ""); } catch (e) {}
  if (!tok || !KEY_RE.test(k)) return hjson({ error: "bad request" }, 400);
  const sb = (env && env.SB_URL) || SB_URL, h = { apikey: SB_KEY, authorization: "Bearer " + tok };
  // who is this: the auth server first; if it says no, the database itself checks the token and row-level security returns only the caller's own row
  let uid = null, ust = 0;
  try { const ur = await fetch(sb + "/auth/v1/user", { headers: h }); ust = ur.status; if (ur.ok){ const user = await ur.json(); uid = user && user.id; } } catch (e) { ust = -1; }
  const ar = await fetch(sb + "/rest/v1/tape_access?select=user_id,plan,valid_until" + (uid ? "&user_id=eq." + encodeURIComponent(uid) : ""), { headers: h });
  if (!ar.ok) return hjson({ error: "sign in", a: ust, r: ar.status }, 401);
  const rows = await ar.json(), row = Array.isArray(rows) ? rows.find(x => !uid || x.user_id === uid) : null;
  if (!uid && row) uid = row.user_id;
  if (!uid) return hjson({ error: "sign in", a: ust, r: ar.status }, 401);
  if (!row || !HOOK_PLANS[row.plan] || (row.valid_until && Date.parse(row.valid_until) < Date.now())) return hjson({ error: "plan" }, 403);
  const idx = env.HOOK.get(env.HOOK.idFromName("u:" + uid)), cur = await idx.cur();
  let use = k;
  if (cur && cur !== k) { const [a, b] = await Promise.all([env.HOOK.get(env.HOOK.idFromName(k)).seen(), env.HOOK.get(env.HOOK.idFromName(cur)).seen()]); use = await idx.claim(k, a, b); }
  else if (!cur) use = await idx.claim(k, 0, 0);
  await env.HOOK.get(env.HOOK.idFromName(use)).open(uid);
  return hjson({ ok: true, k: use }, 200);
}
async function hookPost(request, env, url) {
  const k = url.searchParams.get("k") || ""; if (!KEY_RE.test(k)) return hjson({ error: "bad key" }, 400);
  const raw = (await request.text()).slice(0, 2000); let d;
  try { d = JSON.parse(raw); if (!d || typeof d !== "object" || Array.isArray(d)) d = { text: String(raw) }; } catch (e) { d = { text: raw }; }
  const res = await env.HOOK.get(env.HOOK.idFromName(k)).push(d);
  return res === "ok" ? hjson({ ok: true }, 200) : res === "busy" ? hjson({ error: "too many" }, 429) : hjson({ error: "unknown key" }, 404);
}
async function hookEvents(env, url) {
  const k = url.searchParams.get("k") || ""; if (!KEY_RE.test(k)) return hjson({ error: "bad key" }, 400);
  const list = await env.HOOK.get(env.HOOK.idFromName(k)).list(Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0));
  return list ? hjson({ ev: list, now: Date.now() }, 200) : hjson({ error: "unknown key" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/hook")) {
      try {
        if (url.pathname === "/api/hook/open" && request.method === "POST") return await hookOpen(request, env);
        if (url.pathname === "/api/hook" && request.method === "POST") return await hookPost(request, env, url);
        if (url.pathname === "/api/hook/events" && request.method === "GET") return await hookEvents(env, url);
        return hjson({ error: "not found" }, 404);
      } catch (e) { return hjson({ error: "server" }, 500); }
    }
    if (url.pathname === "/api/bars") {
      if (request.method !== "GET") return json({ error: "method" }, 405, 0);
      try { return await bars(url, ctx); } catch (e) { return json({ error: "server" }, 500, 0); }
    }
    return env.ASSETS.fetch(request);
  }
};
