// Runs on Vercel's server. Israeli Premier League games by round.
// Source: TheSportsDB (it gives the real round number and club badges).
// ESPN does not carry this league, so there is no backup source.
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

// Maariv (Sport1) pages. A recap found on the VOD list gets its own button; otherwise the team page (if known) or the VOD list.
const VOD_URL = "https://sport1.maariv.co.il/vod/ligat-haal/";
const MAARIV = {
  maccabihaifa: "https://sport1.maariv.co.il/soccer/teams/40674/video",
};
// Club names as Maariv writes them (Hebrew, with common short forms). Quotes and hyphens are ignored when matching.
const HEB = {
  maccabihaifa: ["מכבי חיפה"], hapoelhaifa: ["הפועל חיפה"],
  maccabitelaviv: ["מכבי תל אביב", "מכבי תא"], hapoeltelaviv: ["הפועל תל אביב", "הפועל תא"],
  beitarjerusalem: ["ביתר ירושלים", "ביתר ים", "ביתר"], hapoeljerusalem: ["הפועל ירושלים", "הפועל ים"],
  hapoelbeersheva: ["הפועל באר שבע", "הפועל בש"], maccabinetanya: ["מכבי נתניה"],
  bneisakhnin: ["בני סכנין"], kiryatshmona: ["קריית שמונה", "קרית שמונה"],
  ironitiberias: ["עירוני טבריה", "טבריה"], hapoelpetahtikva: ["הפועל פתח תקווה", "הפועל פת"],
  maccabipetahtikva: ["מכבי פתח תקווה", "מכבי פת"], hapoelramatgan: ["הפועל רמת גן", "הפועל רג"],
};
const heb = (t) => String(t).replace(/[\u0591-\u05C7]/g, "").replace(/["'״׳”“’‘`]/g, "").replace(/[-־–]/g, "").replace(/\s+/g, " ").trim();
const hebVariants = (name) => { const c = canon(name); const k = HEB[c] ? c : Object.keys(HEB).find((x) => c.includes(x) || x.includes(c)); return k ? HEB[k].map(heb) : null; };

function parseVod(html) {
  const byUrl = new Map();
  const re = /<a\b[^>]*href=["']([^"']*\/video\/\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    let url;
    try { url = new URL(m[1].replace(/&amp;/g, "&"), VOD_URL).href; } catch (e) { continue; }
    const text = m[2].replace(/<[^>]+>/g, " ").replace(/&quot;|&#8221;|&#8220;/g, '"').replace(/&#8217;|&#039;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/&#\d+;|&\w+;/g, " ").replace(/\s+/g, " ").trim();
    if (text) byUrl.set(url, ((byUrl.get(url) || "") + " " + text).trim());
  }
  return [...byUrl].map(([url, text]) => {
    const clean = text.replace(/\b\d{1,2}:\d{2}(:\d{2})?\b(?!\s*[:\-–]\s*\d)/g, (t) => (/^\d{2}:\d{2}/.test(t) ? " " : t)); // drop running times like 02:18
    const sc = /(\d{1,2})\s*[:\-–]\s*(\d{1,2})/.exec(clean);
    return { url, title: text, norm: heb(clean), score: sc ? [sc[1], sc[2]] : null };
  });
}
async function maarivRecaps() {
  const hit = fresh("vod", 15 * 60e3);
  if (hit) return hit;
  const down = fresh("vodFail", 5 * 60e3);
  if (down) return { ok: false, items: [], why: down };
  try {
    const r = await fetch(VOD_URL, { headers: { ...HDRS, "Accept": "text/html", "Accept-Language": "he,en;q=0.8" }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const items = parseVod(await r.text());
    if (!items.length) throw new Error("no recaps found on the page");
    return save("vod", { ok: true, items });
  } catch (e) { const why = String(e.message); save("vodFail", why); return { ok: false, items: [], why }; }
}
function recapFor(g, items) {
  const A = hebVariants(g.home), B = hebVariants(g.away);
  if (!A || !B) return null;
  const recent = Date.now() - Date.parse(g.date) < 10 * 864e5;
  // Ranking: result in the title AND "צפו בתקציר" > result in the title > "צפו בתקציר" > any other recent video
  let best = null, bestRank = 0;
  for (const r of items) {
    if (!A.some((v) => r.norm.includes(v)) || !B.some((v) => r.norm.includes(v))) continue;
    const recap = /צפו\s+בתקציר/.test(r.title || "");
    let rank;
    if (r.score) {
      const [x, y] = r.score;
      if (!((x == g.hScore && y == g.aScore) || (x == g.aScore && y == g.hScore))) continue;
      rank = recap ? 4 : 3;
    } else if (recent) rank = recap ? 2 : 1;
    else continue;
    if (rank > bestRank) { best = r; bestRank = rank; }
  }
  return best;
}

// Exact Sport5 pages, kept in data/sport5-links.json (one line per game: both clubs, the score, the link).
// Sport5 blocks automatic reading, so this list is filled in by hand.
let SPORT5_LINKS = [], MAARIV_LINKS = [];
try { SPORT5_LINKS = require("../data/sport5-links.json"); } catch (e) { /* optional file */ }
try { MAARIV_LINKS = require("../data/maariv-links.json"); } catch (e) { /* optional file */ }
function listedLink(list, g) {
  for (const e of list) {
    if (!e || !e.url || !Array.isArray(e.teams) || e.teams.length !== 2) continue;
    const fwd = sameTeam(g.home, e.teams[0]) && sameTeam(g.away, e.teams[1]);
    const rev = sameTeam(g.home, e.teams[1]) && sameTeam(g.away, e.teams[0]);
    if (!fwd && !rev) continue;
    if (e.score) {
      const [x, y] = String(e.score).split(/[-–:]/).map((t) => t.trim());
      if (!((x == g.hScore && y == g.aScore) || (x == g.aScore && y == g.hScore))) continue;
    }
    if (e.date && Math.abs(Date.parse(e.date + "T12:00:00Z") - Date.parse(g.date)) > 60 * 3600e3) continue;
    return e.url;
  }
  return null;
}
const sport5For = (g) => listedLink(SPORT5_LINKS, g);

// Links shown on a finished game's card. Edit this function to change them per country.
function linksFor(g, cc, items) {
  // Only links that go to this exact game; no generic league pages.
  const out = [];
  const s5 = sport5For(g);
  if (s5) out.push({ label: cc === "IL" ? "Sport5 recap" : "Sport5 recap (may only play in Israel)", url: s5, direct: true });
  const mv = listedLink(MAARIV_LINKS, g);
  const hit = mv ? { url: mv } : recapFor(g, items || []);
  if (hit) out.push({ label: "Maariv recap", url: hit.url, direct: true });
  if (!out.length) { // default: a Google search for this game's recap
    const nm = (t) => { const k = Object.keys(HEB).find((x) => sameTeam(t, x)); return k ? HEB[k][0] : t; };
    const q = nm(g.home) + " " + nm(g.away) + " תקציר";
    out.push({ label: "Search on Google", url: "https://www.google.com/search?q=" + encodeURIComponent(q), google: true });
  }
  return out;
}

const addDays = (d, k) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
const currentSeason = () => { const d = new Date(); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };

/* ---------------- Main source: TheSportsDB ---------------- */
const TSDB = "https://www.thesportsdb.com/api/v1/json/" + (process.env.SPORTSDB_KEY || "123");
const LEAGUE_ID = "4644";
async function tsdb(path) {
  const r = await fetch(TSDB + "/" + path, { headers: HDRS });
  if (!r.ok) {
    const body = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 100);
    throw new Error("SportsDB error " + r.status + " (" + path.split("?")[0] + ")" + (body ? ": " + body : ""));
  }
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

/* ---------------- Request handler ---------------- */
module.exports = async (req, res) => {
  const y = parseInt(req.query.season, 10);
  if (!(y >= 2020 && y <= 2035)) return res.status(400).json({ error: "Season must be a year such as 2026" });
  const wantAll = req.query.round === "all";
  const roundNum = wantAll ? 0 : parseInt(req.query.round, 10) || 0;
  try {
    const out = await viaSportsDb(y, wantAll, roundNum), source = "TheSportsDB";
    const team = req.query.team || "";
    const cc = country(req);
    const vod = await maarivRecaps();
    const games = out.games
      .filter((g) => !team || sameTeam(g.home, team) || sameTeam(g.away, team))
      .sort((x, y2) => (wantAll ? y2.round - x.round : 0) || String(x.date).localeCompare(String(y2.date)))
      .map((g) => ({ ...g, links: g.state === "post" ? linksFor(g, cc, vod.items) : [] }));
    const matched = games.filter((g) => g.links.some((l) => l.direct && /maariv/.test(l.url))).length;
    res.setHeader("Cache-Control", "private, max-age=300");
    res.status(200).json({ round: out.round, games, source, estimated: out.estimated, country: cc, maariv: { ok: vod.ok, listed: vod.items.length, matched, why: vod.why || "" } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { canon, sameTeam, linksFor, fromTsdb, parseVod, recapFor, heb, sport5For };
