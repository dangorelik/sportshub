// Runs on Vercel's server. The next few games for one team (ESPN team schedule, or the MLB Stats API).
// Israel is handled by api/israel.js. Cached for 30 minutes.
const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HDRS = { "User-Agent": UA, "Accept": "application/json" };
const ESPN = { NBA: "basketball/nba", NFL: "football/nfl", College: "football/college-football" };

async function getJson(url, label) {
  const r = await fetch(url, { headers: HDRS, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(label + " error " + r.status);
  return r.json();
}
const iso = (d) => d.toISOString().slice(0, 10);

async function mlb(id, count) {
  const from = new Date(), to = new Date(Date.now() + 45 * 864e5);
  const j = await getJson("https://statsapi.mlb.com/api/v1/schedule?sportId=1&teamId=" + id + "&startDate=" + iso(from) + "&endDate=" + iso(to), "MLB schedule");
  const out = [];
  for (const d of j.dates || []) for (const g of d.games || []) {
    const st = g.status && g.status.abstractGameState;
    if (st === "Final" || /postponed|cancel/i.test((g.status && g.status.detailedState) || "")) continue;
    out.push({ date: g.gameDate, home: g.teams.home.team.name, away: g.teams.away.team.name, live: st === "Live" });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, count);
}
async function espn(path, id, count) {
  const ks = path.startsWith("football/nfl") ? "?seasontype=2" : "";
  const j = await getJson("https://site.api.espn.com/apis/site/v2/sports/" + path + "/teams/" + id + "/schedule" + ks, "ESPN schedule");
  const out = [];
  for (const e of j.events || []) {
    const c = e.competitions && e.competitions[0];
    if (!c) continue;
    const state = c.status && c.status.type && c.status.type.state;
    if (state === "post") continue;
    const h = (c.competitors || []).find((x) => x.homeAway === "home"), a = (c.competitors || []).find((x) => x.homeAway === "away");
    if (!h || !a) continue;
    out.push({ date: e.date, home: h.team.displayName || h.team.name, away: a.team.displayName || a.team.name, live: state === "in" });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, count);
}

module.exports = async (req, res) => {
  const league = String(req.query.league || ""), id = String(req.query.id || "");
  const count = Math.min(5, Math.max(1, +req.query.count || 3));
  if (!/^\d{1,6}$/.test(id) || !(league === "MLB" || ESPN[league])) return res.status(400).json({ error: "Unknown league or team" });
  try {
    const k = league + "|" + id + "|" + count;
    let games = fresh(k, 30 * 60e3);
    if (!games) games = save(k, league === "MLB" ? await mlb(id, count) : await espn(ESPN[league], id, count));
    res.setHeader("Cache-Control", "public, s-maxage=900");
    res.status(200).json({ games });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
