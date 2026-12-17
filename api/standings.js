// Runs on Vercel's server. League tables for the Standings tab.
// MLB: MLB Stats API. NBA / NFL / College: ESPN. Israel: TheSportsDB. Cached for 30 minutes.
const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const HDRS = { "User-Agent": UA, "Accept": "application/json" };

async function getJson(url, label) {
  const r = await fetch(url, { headers: HDRS, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(label + " error " + r.status);
  return r.json();
}
const num = (v, d) => (v === undefined || v === null || v === "" || Number.isNaN(+v) ? "—" : d === undefined ? String(+v) : (+v).toFixed(d));
const pct = (v) => (v === undefined || v === null || v === "" || Number.isNaN(+v) ? "—" : (+v).toFixed(3).replace(/^0/, ""));
const sortRows = (rows) => rows; // sources already return their own order

/* ---- MLB ---- */
const seasonYear = (d, startMonth) => (d.getUTCMonth() >= startMonth ? d.getUTCFullYear() : d.getUTCFullYear() - 1);
async function mlb(prev) {
  const season = seasonYear(new Date(), 2) - (prev ? 1 : 0);
  const j = await getJson("https://statsapi.mlb.com/api/v1/standings?leagueId=103,104&season=" + season + "&standingsTypes=regularSeason&hydrate=division,league", "MLB standings");
  const groups = (j.records || []).map((r) => ({
    name: (r.division && r.division.name) || (r.league && r.league.name) || "MLB",
    rows: (r.teamRecords || []).map((t) => ({ team: t.team.name, id: String(t.team.id || ""), vals: [num(t.wins), num(t.losses), pct(t.winningPercentage), t.gamesBack === "-" ? "—" : String(t.gamesBack)] })),
  }));
  return { cols: ["W", "L", "PCT", "GB"], groups, season: String(season) };
}

/* ---- ESPN (NBA, NFL, College football) ---- */
function espnStat(entry, ...names) {
  for (const n of names) {
    const s = (entry.stats || []).find((x) => x.name === n || x.type === n || x.abbreviation === n);
    if (s && s.value !== undefined) return s.value;
    if (s && s.displayValue !== undefined) return s.displayValue;
  }
  return undefined;
}
function espnGroups(node, out, parent) {
  const name = node.name || node.abbreviation || parent || "";
  if (node.standings && node.standings.entries) out.push({ name, entries: node.standings.entries });
  for (const c of node.children || []) espnGroups(c, out, name);
  return out;
}
async function espn(path, cols, pick, label, query) {
  const j = await getJson("https://site.api.espn.com/apis/v2/sports/" + path + "/standings" + (query || ""), label + " standings");
  const raw = espnGroups(j, [], "");
  const groups = raw.map((g) => ({
    name: g.name,
    rows: g.entries.map((e) => ({ team: (e.team && (e.team.displayName || e.team.name)) || "?", id: String((e.team && e.team.id) || ""), vals: pick(e) })),
  })).filter((g) => g.rows.length);
  if (!groups.length) throw new Error(label + " standings: unexpected format");
  return { cols, groups };
}
const nba = (prev) => espn("basketball/nba", ["W", "L", "PCT", "GB"], (e) => [num(espnStat(e, "wins")), num(espnStat(e, "losses")), pct(espnStat(e, "winPercent")), (() => { const g = espnStat(e, "gamesBehind"); return g === undefined || +g === 0 ? "—" : String(g); })()], "NBA", "?season=" + (seasonYear(new Date(), 9) + 1 - (prev ? 1 : 0)));
const nfl = (prev) => espn("football/nfl", ["W", "L", "T", "PCT"], (e) => [num(espnStat(e, "wins")), num(espnStat(e, "losses")), num(espnStat(e, "ties")), pct(espnStat(e, "winPercent"))], "NFL", "?level=3&season=" + (seasonYear(new Date(), 2) - (prev ? 1 : 0)));
const college = (prev) => espn("football/college-football", ["W", "L", "PCT"], (e) => [num(espnStat(e, "wins")), num(espnStat(e, "losses")), pct(espnStat(e, "winPercent"))], "College football", "?group=5&season=" + (seasonYear(new Date(), 2) - (prev ? 1 : 0)));

/* ---- Israeli Premier League (TheSportsDB) ---- */
async function israel(prev) {
  const y = seasonYear(new Date(), 6) - (prev ? 1 : 0);
  const key = process.env.SPORTSDB_KEY || "123";
  const j = await getJson("https://www.thesportsdb.com/api/v1/json/" + key + "/lookuptable.php?l=4644&s=" + y + "-" + (y + 1), "Israel standings");
  const t = (j.table || []).slice().sort((a, b) => (+a.intRank || 99) - (+b.intRank || 99));
  if (!t.length) throw new Error("Israel standings: no table returned for " + y + "-" + (y + 1));
  return {
    cols: ["P", "W", "D", "L", "GD", "PTS"],
    groups: [{ name: "Ligat Ha'al", rows: t.map((r) => ({ team: r.strTeam, logo: r.strBadge || r.strTeamBadge || "", vals: [num(r.intPlayed), num(r.intWin), num(r.intDraw), num(r.intLoss), num(r.intGoalDifference), num(r.intPoints)] })) }],
    season: y + "-" + (y + 1),
  };
}

const SOURCES = { MLB: [mlb, "MLB Stats API"], NBA: [nba, "ESPN"], NFL: [nfl, "ESPN"], College: [college, "ESPN (Big Ten)"], Israel: [israel, "TheSportsDB"] };

module.exports = async (req, res) => {
  const league = String(req.query.league || "");
  const S = SOURCES[league];
  if (!S) return res.status(400).json({ error: "Unknown league" });
  try {
    const prev = String(req.query.prev || "") === "1";
    const ck = "st|" + league + (prev ? "|prev" : "");
    let out = fresh(ck, 30 * 60e3);
    if (!out) out = save(ck, { ...(await S[0](prev)), source: S[1] });
    res.setHeader("Cache-Control", "public, s-maxage=900");
    res.status(200).json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { espnStat, espnGroups, pct, num };
