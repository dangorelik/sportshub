// Runs on Vercel's server (NBA and MLB). The key comes from the secret YOUTUBE_API_KEY.
// The league schedule is the reference: one entry per real game, videos are attached to games.
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
const pad = (s) => String(s).padStart(2, "0");

const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const addDays = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nd = (d) => d.replace(/-/g, "");

async function yt(path, params) {
  const url = new URL("https://www.googleapis.com/youtube/v3/" + path);
  url.search = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const r = await fetch(url);
  if (!r.ok) throw new Error("YouTube API error " + r.status);
  return r.json();
}

/* ---------- NBA schedule: nba.com first, ESPN as backup ---------- */
const HDRS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept": "application/json", "Referer": "https://www.nba.com/", "Origin": "https://www.nba.com",
};
const ESPN_HDRS = { "User-Agent": HDRS["User-Agent"], "Accept": "application/json" };
/* ---------- ESPN scoreboard helper (single day, range, or day-by-day fallback) ---------- */
async function espnGet(path, dates, limit) {
  const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/" + path + "/scoreboard?" + (limit ? "limit=" + limit + "&" : "") + "dates=" + dates, { headers: ESPN_HDRS });
  if (!r.ok) throw new Error("Backup schedule error " + r.status + " (" + path + " " + dates + ")");
  return ((await r.json()).events) || [];
}
async function espnEvents(path, from, to) {
  if (from === to) return espnGet(path, nd(from));
  for (const lim of [1000, 0]) { try { return await espnGet(path, nd(from) + "-" + nd(to), lim); } catch (e) { /* try the next form */ } }
  {
    const days = [];
    for (let d = from; d <= to && days.length < 45; d = addDays(d, 1)) days.push(d);
    const parts = await Promise.all(days.map((d) => espnGet(path, nd(d))));
    return parts.flat();
  }
}

const NBA_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2_1.json";

async function scheduleNbaOfficial() {
  const hit = fresh("sched", 6 * 3600e3);
  if (hit) return hit;
  const r = await fetch(NBA_URL, { headers: HDRS });
  if (!r.ok) throw new Error("Schedule source error " + r.status);
  const j = await r.json();
  const days = j && j.leagueSchedule && j.leagueSchedule.gameDates;
  if (!Array.isArray(days)) throw new Error("Unexpected schedule format");
  const games = [];
  for (const d of days) for (const g of d.games || []) {
    games.push({
      id: g.gameId,
      date: (g.gameDateEst || g.gameDateTimeEst || "").slice(0, 10),
      status: g.gameStatus, // 1 upcoming, 2 live, 3 final
      home: g.homeTeam.teamName, away: g.awayTeam.teamName,
      hScore: g.homeTeam.score, aScore: g.awayTeam.score,
      link: g.homeTeam.teamTricode && g.awayTeam.teamTricode ? "https://www.nba.com/game/" + String(g.awayTeam.teamTricode).toLowerCase() + "-vs-" + String(g.homeTeam.teamTricode).toLowerCase() + "-" + g.gameId : "",
    });
  }
  return save("sched", games);
}

async function scheduleNbaEspn(from, to) {
  const y = +to.slice(0, 4) - (+to.slice(5, 7) < 9 ? 1 : 0);
  const floor = y + "-10-01";
  const f = from < floor ? floor : from;
  const k = "espn|" + f + "|" + to;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  const games = (await espnEvents("basketball/nba", f, to)).map((e) => {
    const c = e.competitions[0].competitors;
    const h = c.find((x) => x.homeAway === "home"), a = c.find((x) => x.homeAway === "away");
    const st = e.status.type.state;
    return {
      id: e.id,
      date: new Date(e.date).toLocaleDateString("en-CA", { timeZone: "America/New_York" }),
      status: st === "post" ? 3 : st === "in" ? 2 : 1,
      home: h.team.name, away: a.team.name, hScore: h.score, aScore: a.score,
    };
  });
  return save(k, games);
}

async function scheduleNba(from, to) {
  if (!fresh("nbaDown", 1800e3)) {
    try { return { games: await scheduleNbaOfficial(), source: "nba.com" }; }
    catch (e) { save("nbaDown", String(e.message)); }
  }
  return { games: await scheduleNbaEspn(from, to), source: "ESPN (backup)" };
}

/* ---------- MLB schedule: MLB Stats API first, ESPN as backup ---------- */
async function scheduleMlbOfficial(from, to) {
  const r = await fetch("https://statsapi.mlb.com/api/v1/schedule?sportId=1&gameType=R,F,D,L,W&startDate=" + from + "&endDate=" + to);
  if (!r.ok) throw new Error("MLB schedule error " + r.status);
  const j = await r.json();
  const games = [];
  for (const d of j.dates || []) for (const g of d.games || []) {
    const det = (g.status && g.status.detailedState) || "";
    const abs = g.status && g.status.abstractGameState;
    games.push({
      id: String(g.gamePk),
      date: g.officialDate || d.date, // the local date the game was played
      status: /postponed|cancel/i.test(det) ? 4 : abs === "Final" ? 3 : abs === "Live" ? 2 : 1,
      home: g.teams.home.team.name, away: g.teams.away.team.name,
      hScore: g.teams.home.score, aScore: g.teams.away.score,
      num: g.gameNumber || 1, dh: !!g.doubleHeader && g.doubleHeader !== "N",
    });
  }
  return games;
}

async function scheduleMlbEspn(from, to) {
  return (await espnEvents("baseball/mlb", from, to)).map((e) => {
    const c = e.competitions[0].competitors;
    const h = c.find((x) => x.homeAway === "home"), a = c.find((x) => x.homeAway === "away");
    const st = e.status.type.state;
    return {
      id: e.id,
      date: new Date(e.date).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }),
      status: /postponed|cancel/i.test(e.status.type.name || "") ? 4 : st === "post" ? 3 : st === "in" ? 2 : 1,
      home: h.team.displayName, away: a.team.displayName, hScore: h.score, aScore: a.score,
      num: 1, dh: false,
    };
  });
}

async function scheduleMlb(from, to) {
  const k = "mlb|" + from + "|" + to;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  let out;
  try { out = { games: await scheduleMlbOfficial(from, to), source: "MLB Stats API" }; }
  catch (e) { out = { games: await scheduleMlbEspn(from, to), source: "ESPN (backup)" }; }
  return save(k, out);
}

/* ---------- NFL schedule: ESPN scoreboard ---------- */
async function scheduleNfl(from, to) {
  const k = "nfl|" + from + "|" + to;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  const games = (await espnEvents("football/nfl", from, to)).filter((e) => !(e.season && e.season.type === 1)).map((e) => {
    const c = e.competitions[0].competitors;
    const h = c.find((x) => x.homeAway === "home"), a = c.find((x) => x.homeAway === "away");
    const st = e.status.type.state;
    return {
      id: e.id,
      date: new Date(e.date).toLocaleDateString("en-CA", { timeZone: "America/New_York" }),
      status: /postponed|cancel/i.test(e.status.type.name || "") ? 4 : st === "post" ? 3 : st === "in" ? 2 : 1,
      home: h.team.displayName, away: a.team.displayName, hScore: h.score, aScore: a.score,
      week: e.season && e.season.type === 2 && e.week ? e.week.number : 0, // regular season only
      num: 1, dh: false,
    };
  });
  return save(k, { games, source: "ESPN" });
}

/* ---------- College football (Wisconsin): ESPN team schedule ---------- */
const WISC_ID = "275";
const locs = {};
const seasonOf = (d) => +d.slice(0, 4) - (+d.slice(5, 7) < 7 ? 1 : 0);
async function scheduleWisc(from, to) {
  const k = "wisc|" + from + "|" + to;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  const games = [], seen = new Set();
  const y0 = seasonOf(from), y1 = Math.min(seasonOf(to), y0 + 2);
  for (let y = y0; y <= y1; y++) for (const type of [2, 3]) {
    const r = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/college-football/teams/" + WISC_ID + "/schedule?season=" + y + "&seasontype=" + type, { headers: ESPN_HDRS });
    if (!r.ok) { if (type === 3) continue; throw new Error("Schedule source error " + r.status + " (Wisconsin " + y + ")"); }
    const j = await r.json();
    for (const e of j.events || []) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      const comp = (e.competitions || [])[0];
      if (!comp) continue;
      const h = comp.competitors.find((x) => x.homeAway === "home"), a = comp.competitors.find((x) => x.homeAway === "away");
      const sc = (x) => (x.score && typeof x.score === "object" ? x.score.displayValue : x.score);
      const stt = ((comp.status || e.status || {}).type) || {};
      for (const c of [h, a]) locs[c.team.displayName] = c.team.location || c.team.displayName;
      games.push({
        id: e.id,
        date: new Date(e.date).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }),
        status: /postponed|cancel/i.test(stt.name || "") ? 4 : stt.state === "post" ? 3 : stt.state === "in" ? 2 : 1,
        home: h.team.displayName, away: a.team.displayName, hScore: sc(h), aScore: sc(a), num: 1, dh: false,
      });
    }
  }
  return save(k, { games, source: "ESPN" });
}

/* ---------- Team names as they appear in video titles ---------- */
const nbaNames = (t) => [t.toLowerCase(), t.toLowerCase().split(" ").pop()];
const MLB_CITIES = ["Arizona","Atlanta","Baltimore","Boston","Chicago","Cincinnati","Cleveland","Colorado","Detroit","Houston","Kansas City","Los Angeles","Miami","Milwaukee","Minnesota","New York","Oakland","Philadelphia","Pittsburgh","San Diego","San Francisco","Seattle","St. Louis","Tampa Bay","Texas","Toronto","Washington"];
const MLB_ALIAS = { diamondbacks: ["d-backs", "dbacks"], athletics: ["a's"] };
function mlbNames(full) {
  let nick = full;
  for (const c of MLB_CITIES) if (full.startsWith(c + " ")) { nick = full.slice(c.length + 1); break; }
  const low = nick.toLowerCase();
  return [low, ...(MLB_ALIAS[low] || [])];
}

const NFL_CITIES = ["Arizona","Atlanta","Baltimore","Buffalo","Carolina","Chicago","Cincinnati","Cleveland","Dallas","Denver","Detroit","Green Bay","Houston","Indianapolis","Jacksonville","Kansas City","Las Vegas","Los Angeles","Miami","Minnesota","New England","New Orleans","New York","Philadelphia","Pittsburgh","San Francisco","Seattle","Tampa Bay","Tennessee","Washington"];
function nflNames(full) {
  let nick = full;
  for (const c of NFL_CITIES) if (full.startsWith(c + " ")) { nick = full.slice(c.length + 1); break; }
  return [nick.toLowerCase()];
}

// The channel is Wisconsin's own, so its titles may not say "Wisconsin": only the opponent is required.
function collegeNames(full) {
  if (full === "Wisconsin Badgers") return [];
  const loc = locs[full] || full.split(" ").slice(0, -1).join(" ") || full;
  return [loc.toLowerCase()];
}

const LEAGUES = {
  NBA: { extraHandles: ["motionstation4342"], handle: "NBA", pages: 10, schedule: scheduleNba, names: nbaNames },
  MLB: { handle: "MLB", extraPlaylists: ["PLL-lmlkrmJakIJrecH1tPCFgbLBGVpMrT"], pages: 20, clamp: 30, schedule: scheduleMlb, names: mlbNames },
  NFL: { handle: "NFL", pages: 20, clamp: 56, schedule: scheduleNfl, names: nflNames },
  College: { handle: "WisconsinBadgers", pages: 20, clamp: 120, schedule: scheduleWisc, names: collegeNames, exclude: /basketball|hockey|volleyball|soccer|softball|baseball|wrestling|swimming|track|golf|tennis|rowing|cross country|lacrosse|gymnastics|fencing/ },
};

/* ---------- Official channel uploads, newest first, reaching back to `from` ---------- */
async function uploads(handle, pages, from) {
  const key = "up|" + handle + "|" + from;
  const hit = fresh(key, 15 * 60e3);
  if (hit) return hit;
  const ch = await yt("channels", { part: "contentDetails", forHandle: handle });
  if (!ch.items || !ch.items[0]) throw new Error("Official channel not found");
  const pid = ch.items[0].contentDetails.relatedPlaylists.uploads;
  const items = [];
  let token;
  for (let n = 0; n < pages; n++) {
    const p = await yt("playlistItems", { part: "snippet", playlistId: pid, maxResults: "50", ...(token ? { pageToken: token } : {}) });
    for (const i of p.items) {
      const th = i.snippet.thumbnails || {};
      items.push({ id: i.snippet.resourceId.videoId, title: i.snippet.title, published: i.snippet.publishedAt, thumb: (th.medium || th.default || {}).url || "" });
    }
    token = p.nextPageToken;
    if (!token || items[items.length - 1].published.slice(0, 10) < from) break;
  }
  return save(key, items);
}

// Extra playlists named in LEAGUES (for example a recap playlist). Read in full, up to a few pages.
async function playlistVideos(pid, pages) {
  const key = "pl|" + pid;
  const hit = fresh(key, 15 * 60e3);
  if (hit) return hit;
  const items = [];
  let token;
  for (let n = 0; n < pages; n++) {
    const p = await yt("playlistItems", { part: "snippet", playlistId: pid, maxResults: "50", ...(token ? { pageToken: token } : {}) });
    for (const i of p.items || []) {
      const th = i.snippet.thumbnails || {};
      if (!i.snippet.resourceId) continue;
      items.push({ id: i.snippet.resourceId.videoId, title: i.snippet.title, published: i.snippet.publishedAt, thumb: (th.medium || th.default || {}).url || "" });
    }
    token = p.nextPageToken;
    if (!token) break;
  }
  return save(key, items);
}

/* ---------- Visitor country and per-video availability ---------- */
function country(req) {
  const q = String(req.query.country || "").toUpperCase();
  if (/^[A-Z]{2}$/.test(q)) return q;
  return String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
}
function isBlocked(rr, cc) {
  if (!rr || !cc) return false;
  if (rr.blocked && rr.blocked.includes(cc)) return true;
  if (rr.allowed && !rr.allowed.includes(cc)) return true;
  return false;
}
function dur(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || "");
  if (!m) return "";
  const h = +(m[1] || 0), mi = +(m[2] || 0), s = +(m[3] || 0);
  return h ? h + ":" + pad(mi) + ":" + pad(s) : mi + ":" + pad(s);
}
// Asks YouTube which videos are blocked somewhere, cannot be embedded, and how long they are.
async function videoInfo(ids) {
  const out = {}, need = [];
  for (const id of ids) { const h = fresh("v|" + id, 6 * 3600e3); if (h) out[id] = h; else need.push(id); }
  for (let i = 0; i < need.length; i += 50) {
    const p = await yt("videos", { part: "contentDetails,status", id: need.slice(i, i + 50).join(",") });
    for (const v of p.items || []) {
      out[v.id] = save("v|" + v.id, { rr: v.contentDetails && v.contentDetails.regionRestriction, embeddable: v.status ? v.status.embeddable : true, duration: dur(v.contentDetails && v.contentDetails.duration) });
    }
  }
  return out;
}

/* ---------- Matching videos to games ---------- */
function titleDate(title) {
  let m = title.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s*(\d{4})/i);
  if (m) return m[3] + "-" + pad(MONTHS.indexOf(m[1].toLowerCase()) + 1) + "-" + pad(m[2]);
  m = title.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) return (m[3].length === 2 ? 2000 + +m[3] : +m[3]) + "-" + pad(m[1]) + "-" + pad(m[2]);
  return null;
}

const wordRe = (a) => new RegExp("(^|[^a-z0-9])" + a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^a-z0-9]|$)");
const hasTeam = (names, t) => names.length === 0 || names.some((a) => wordRe(a).test(t));

// A video belongs to a game when it is a highlights video, names both teams,
// and its date (in the title, else the upload date) fits the game date.
function matches(v, g, names, exclude) {
  const t = v.title.toLowerCase().replace(/[‘’]/g, "'");
  if (!/highlights|recap/.test(t)) return false;
  if (exclude && exclude.test(t)) return false;
  if (!hasTeam(names(g.home), t) || !hasTeam(names(g.away), t)) return false;
  const td = titleDate(v.title);
  const up = v.published.slice(0, 10);
  const wk = g.week ? t.match(/week\s*(\d{1,2})\b/) : null;
  if (td) { if (td !== g.date) return false; }
  else if (wk) { if (+wk[1] !== g.week || up < g.date || up > addDays(g.date, 10)) return false; }
  else if (!(up >= g.date && up <= addDays(g.date, 3))) return false;
  if (g.dh) { const m = t.match(/game\s*([12])\b/); if (m && +m[1] !== g.num) return false; }
  return true;
}

module.exports = async (req, res) => {
  const { league, team = "" } = req.query;
  let { from, to } = req.query;
  const L = LEAGUES[league];
  if (!L) return res.status(400).json({ error: "Only NBA, MLB, NFL and College are connected so far" });
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  if (!ok(from) || !ok(to)) return res.status(400).json({ error: "Dates must look like 2026-11-17" });
  if (!process.env.YOUTUBE_API_KEY) return res.status(500).json({ error: "API key is not set" });
  if (league === "College" && team && team !== "Wisconsin Badgers") return res.status(400).json({ error: "Only Wisconsin Badgers is connected for College so far" });
  try {
    let note = "";
    if (L.clamp) {
      const floor = addDays(to, -L.clamp);
      if (from < floor) { from = floor; note = "Showing the most recent " + (L.clamp + 1) + " days only."; }
    }
    const [sch, base] = await Promise.all([L.schedule(from, to), uploads(L.handle, L.pages, from)]);
    const vids = base.slice();
    for (const h of L.extraHandles || []) {
      try { const more = await uploads(h, 10, from); const seen = new Set(vids.map((v) => v.id)); for (const v of more) if (!seen.has(v.id)) vids.push({ ...v, pref: true }); } catch (e) { /* optional source: ignore failures */ }
    }
    for (const pid of L.extraPlaylists || []) {
      try { const more = await playlistVideos(pid, 4); const seen = new Set(vids.map((v) => v.id)); for (const v of more) if (!seen.has(v.id)) vids.push(v); } catch (e) { /* optional source: ignore failures */ }
    }
    const oldest = base.length ? base[base.length - 1].published.slice(0, 10) : "9999-12-31";
    const out = sch.games
      .filter((g) => g.date >= from && g.date <= to && (!team || team.endsWith(g.home) || team.endsWith(g.away)))
      .sort((a, b) => b.date.localeCompare(a.date) || String(a.id).localeCompare(String(b.id)))
      .map((g) => {
        const videos = vids.filter((v) => matches(v, g, L.names, L.exclude))
          .sort((a, b) => (b.pref ? 1 : 0) - (a.pref ? 1 : 0) || (/full game|game highlights/i.test(b.title) ? 1 : 0) - (/full game|game highlights/i.test(a.title) ? 1 : 0));
        let state = "upcoming";
        if (g.status === 2) state = "live";
        if (g.status === 4) state = "postponed";
        if (g.status === 3) state = videos.length ? "ok" : g.date < oldest ? "unchecked" : "missing";
        return { ...g, videos, state };
      });
    const cc = country(req);
    try {
      const info = await videoInfo([...new Set(out.flatMap((g) => g.videos.map((v) => v.id)))]);
      for (const g of out) for (const v of g.videos) {
        const i = info[v.id];
        if (i) { v.blocked = isBlocked(i.rr, cc); v.embeddable = i.embeddable !== false; v.duration = i.duration; }
      }
      for (const g of out) g.videos.sort((a, b) => (a.blocked ? 1 : 0) - (b.blocked ? 1 : 0)); // playable ones first, order otherwise kept
    } catch (e) { /* availability unknown: show the videos without extra checks */ }
    // Private cache only: the answer depends on the visitor's country.
    res.setHeader("Cache-Control", "private, max-age=300");
    res.status(200).json({ games: out, source: sch.source, note, country: cc });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { matches, titleDate, mlbNames, nbaNames, nflNames, isBlocked, dur, country, espnEvents, scheduleWisc, collegeNames };
