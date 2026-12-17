// Runs on Vercel's server. Israeli Premier League games by round.
// Main source: TheSportsDB (it gives the real round number and club badges).
// Backup source: ESPN's scoreboard (rounds are then estimated from the schedule order).
const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const n = (d) => d.replace(/-/g, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HDRS = { "User-Agent": UA, "Accept": "application/json" };
const SPORT5 = "https://vod.sport5.co.il/?Vc=147&Vi=572268";
const country = (req) => {
  const q = String(req.query.country || "").toUpperCase();
  return /^[A-Z]{2}$/.test(q) ? q : String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
};
const canon = (s) => {
  const t = String(s).toLowerCase().replace(/[^a-z]/g, "");
  return t.includes("kiryatshmona") ? "kiryatshmona" : t;
};
const sameTeam = (a, b) => { const x = canon(a), y = canon(b); return x === y || x.includes(y) || y.includes(x); };

// Maariv (Sport1) team video pages, keyed by canon(team name). Add one line per club.
const MAARIV = {
  maccabihaifa: "https://sport1.maariv.co.il/soccer/teams/40674/video",
};
// Links shown on a finished game's card. Edit this function to change them per country.
function linksFor(g, cc) {
  const out = [{ label: cc === "IL" ? "Sport5" : "Sport5 (may only play in Israel)", url: SPORT5 }];
  const m = MAARIV[canon(g.home)] || MAARIV[canon(g.away)];
  if (m) out.push({ label: "Maariv", url: m });
  return out;
}

const addDays = (d, k) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
const currentSeason = () => { const d = new Date(); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };

/* ---------------- Main source: TheSportsDB ---------------- */
const TSDB = "https://www.thesportsdb.com/api/v1/json/" + (process.env.SPORTSDB_KEY || "3");
const LEAGUE_ID = "4644";
async function tsdb(path) {
  const r = await fetch(TSDB + "/" + path, { headers: HDRS });
  if (!r.ok) throw new Error("SportsDB error " + r.status + " (" + path.split("?")[0] + ")");
  return r.json();
}
function fromTsdb(e) {
  const status = e.strStatus || "";
  const fin = /finished|^ft$|aet|pen|full time/i.test(status);
  const has = e.intHomeScore !== null && e.intHomeScore !== undefined && e.intHomeScore !== "";
  let ts = e.strTimestamp || (e.dateEvent ? e.dateEvent + "T" + (e.strTime || "00:00:00") : "");
  if (ts && !/[zZ]|[+-]\d\d:?\d\d$/.test(ts)) ts += "Z";
  const notStarted = /not started|^ns$|postponed|scheduled|tbd|cancel/i.test(status);
  return {
    id: e.idEvent, date: ts, round: +e.intRound || 0,
    state: fin ? "post" : has && !notStarted ? "in" : "pre",
    home: e.strHomeTeam, away: e.strAwayTeam,
    hScore: has ? e.intHomeScore : "", aScore: has ? e.intAwayScore : "",
    hLogo: e.strHomeTeamBadge || "", aLogo: e.strAwayTeamBadge || "",
  };
}
async function tsdbRound(y, r) {
  const k = "t|" + y + "|" + r;
  const hit = fresh(k, (y === currentSeason() ? 15 : 24 * 60) * 60e3);
  if (hit) return hit;
  const j = await tsdb("eventsround.php?id=" + LEAGUE_ID + "&r=" + r + "&s=" + y + "-" + (y + 1));
  return save(k, (j.events || []).map(fromTsdb));
}
async function tsdbLatestRound(y) {
  if (y === currentSeason()) {
    const j = await tsdb("eventspastleague.php?id=" + LEAGUE_ID);
    const played = (j.events || []).map(fromTsdb).filter((g) => g.state === "post" && g.round);
    if (!played.length) throw new Error("No recent games found");
    played.sort((a, b) => b.date.localeCompare(a.date));
    return played[0].round;
  }
  for (let r = 36; r >= 1; r--) { if ((await tsdbRound(y, r)).length) return r; } // finished season: highest round that has games
  throw new Error("No games found for that season");
}
async function viaSportsDb(y, wantAll, roundNum) {
  if (!wantAll) {
    const round = roundNum || (await tsdbLatestRound(y));
    return { round, games: await tsdbRound(y, round), estimated: false };
  }
  const top = await tsdbLatestRound(y);
  const rounds = Array.from({ length: top }, (_, i) => i + 1), games = [];
  for (let i = 0; i < rounds.length; i += 8) games.push(...(await Promise.all(rounds.slice(i, i + 8).map((r) => tsdbRound(y, r)))).flat());
  return { round: "all", games, estimated: false };
}

/* ---------------- Backup source: ESPN ---------------- */
const BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/isr.1/scoreboard";
async function espnGet(dates, limit) {
  const r = await fetch(BASE + "?" + (limit ? "limit=" + limit + "&" : "") + "dates=" + dates, { headers: HDRS });
  if (!r.ok) {
    const body = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 100);
    throw new Error("ESPN error " + r.status + " (dates " + dates + ")" + (body ? ": " + body : ""));
  }
  return ((await r.json()).events) || [];
}
async function piece(from, to, budget) {
  let firstErr;
  for (const lim of [0, 500]) {
    try { return await espnGet(n(from) + "-" + n(to), lim); } catch (e) { firstErr = firstErr || e; }
  }
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  if (budget.left < days.length) throw firstErr;
  budget.left -= days.length;
  const parts = await Promise.allSettled(days.map((d) => espnGet(n(d))));
  if (parts.every((p) => p.status === "rejected")) throw firstErr;
  return parts.flatMap((p) => (p.status === "fulfilled" ? p.value : []));
}
function assignRounds(games) {
  const counts = {};
  for (const g of games) {
    const r = Math.max(counts[g.home] || 0, counts[g.away] || 0) + 1;
    g.round = r;
    counts[g.home] = counts[g.away] = r;
  }
  return games;
}
async function loadEspnSeason(y) {
  const k = "s" + y;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  const today = new Date().toISOString().slice(0, 10);
  const start = y + "-07-15";
  let end = y + 1 + "-06-30";
  if (addDays(today, 45) < end) end = addDays(today, 45);
  const budget = { left: 93 };
  const jobs = [];
  for (let f = start; f <= end; f = addDays(f, 31)) { const t = addDays(f, 30); jobs.push(piece(f, t > end ? end : t, budget)); }
  const events = (await Promise.all(jobs)).flat();
  const seen = new Set();
  const games = events.filter((e) => !seen.has(e.id) && seen.add(e.id)).map((e) => {
    const c = e.competitions[0].competitors;
    const h = c.find((x) => x.homeAway === "home"), a = c.find((x) => x.homeAway === "away");
    return { id: e.id, date: e.date, state: e.status.type.state, home: h.team.displayName, away: a.team.displayName, hScore: h.score, aScore: a.score, hLogo: h.team.logo || "", aLogo: a.team.logo || "" };
  }).sort((x, y2) => x.date.localeCompare(y2.date));
  return save(k, assignRounds(games));
}
function latestRound(all) {
  const done = {};
  for (const g of all) if (g.state === "post") done[g.round] = (done[g.round] || 0) + 1;
  const rounds = Object.keys(done).map(Number);
  const full = rounds.filter((r) => done[r] >= 4);
  return full.length ? Math.max(...full) : rounds.length ? Math.max(...rounds) : 1;
}
async function viaEspn(y, wantAll, roundNum) {
  const all = await loadEspnSeason(y);
  return { round: wantAll ? "all" : roundNum || latestRound(all), games: all, estimated: true, filterRound: !wantAll };
}

/* ---------------- Request handler ---------------- */
module.exports = async (req, res) => {
  const y = parseInt(req.query.season, 10);
  if (!(y >= 2020 && y <= 2035)) return res.status(400).json({ error: "Season must be a year such as 2026" });
  const wantAll = req.query.round === "all";
  const roundNum = wantAll ? 0 : parseInt(req.query.round, 10) || 0;
  try {
    let out, source = "TheSportsDB";
    try { out = await viaSportsDb(y, wantAll, roundNum); }
    catch (e1) {
      try { out = await viaEspn(y, wantAll, roundNum); source = "ESPN (backup)"; }
      catch (e2) { throw new Error(e1.message + " | " + e2.message); }
    }
    const team = req.query.team || "";
    const cc = country(req);
    const games = out.games
      .filter((g) => (!out.filterRound || g.round === out.round) && (!team || sameTeam(g.home, team) || sameTeam(g.away, team)))
      .sort((x, y2) => (wantAll ? y2.round - x.round : 0) || String(x.date).localeCompare(String(y2.date)))
      .map((g) => ({ ...g, links: g.state === "post" ? linksFor(g, cc) : [] }));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.status(200).json({ round: out.round, games, source, estimated: out.estimated, country: cc });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { canon, sameTeam, assignRounds, linksFor, fromTsdb };
