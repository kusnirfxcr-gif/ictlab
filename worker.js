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
    "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=" + maxAge, "access-control-allow-origin": "*" } });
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/bars") {
      if (request.method !== "GET") return json({ error: "method" }, 405, 0);
      try { return await bars(url, ctx); } catch (e) { return json({ error: "server" }, 500, 0); }
    }
    return env.ASSETS.fetch(request);
  }
};
