// Runs on Vercel's server. Israeli Premier League games by round.
// Rounds are estimated from the schedule order: a game's round is one more than the
// highest round either club has already played.
const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const n = (d) => d.replace(/-/g, "");
const ESPN_HDRS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", "Accept": "application/json" };
const SPORT5 = "https://vod.sport5.co.il/?Vc=147&Vi=572268";
const country = (req) => {
  const q = String(req.query.country || "").toUpperCase();
  return /^[A-Z]{2}$/.test(q) ? q : String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
};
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
const canon = (s) => {
  const t = String(s).toLowerCase().replace(/[^a-z]/g, "");
  return t.includes("kiryatshmona") ? "kiryatshmona" : t;
};

function assignRounds(games) {
  const counts = {};
  for (const g of games) {
    const r = Math.max(counts[g.home] || 0, counts[g.away] || 0) + 1;
    g.round = r;
    counts[g.home] = counts[g.away] = r;
  }
  return games;
}

const addDays = (d, k) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
const BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/isr.1/scoreboard";

async function espnGet(dates, limit) {
  const r = await fetch(BASE + "?" + (limit ? "limit=" + limit + "&" : "") + "dates=" + dates, { headers: ESPN_HDRS });
  if (!r.ok) throw new Error("Schedule source error " + r.status + " (dates " + dates + ")");
  return ((await r.json()).events) || [];
}

// One piece of the season: try a date range, then day by day (limited, so we never flood the source).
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

async function loadSeason(y) {
  const k = "s" + y;
  const hit = fresh(k, 15 * 60e3);
  if (hit) return hit;
  const today = new Date().toISOString().slice(0, 10);
  const start = y + "-07-15";
  let end = y + 1 + "-06-30";
  if (addDays(today, 45) < end) end = addDays(today, 45); // no need to look far into the future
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

module.exports = async (req, res) => {
  const y = parseInt(req.query.season, 10);
  if (!(y >= 2020 && y <= 2035)) return res.status(400).json({ error: "Season must be a year such as 2026" });
  try {
    const all = await loadSeason(y);
    const wantAll = req.query.round === "all";
    const round = wantAll ? 0 : parseInt(req.query.round, 10) || latestRound(all);
    const team = req.query.team ? canon(req.query.team) : "";
    const cc = country(req);
    const games = all.filter((g) => (wantAll || g.round === round) && (!team || canon(g.home) === team || canon(g.away) === team))
      .sort((x, y) => (wantAll ? y.round - x.round : 0) || x.date.localeCompare(y.date))
      .map((g) => ({ ...g, links: g.state === "post" ? linksFor(g, cc) : [] }));
    res.setHeader("Cache-Control", "private, max-age=300");
    res.status(200).json({ round: wantAll ? "all" : round, games, source: "ESPN", country: cc });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { canon, assignRounds, linksFor };
