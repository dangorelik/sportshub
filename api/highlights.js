// Runs on Vercel's server (NBA only for now). The key comes from the secret YOUTUBE_API_KEY.
const SCHEDULE_URL = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2_1.json";
const CHANNEL_HANDLE = "NBA";
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];

const mem = {};
const fresh = (k, ms) => (mem[k] && Date.now() - mem[k].t < ms ? mem[k].v : null);
const save = (k, v) => ((mem[k] = { t: Date.now(), v }), v);
const addDays = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function yt(path, params) {
  const url = new URL("https://www.googleapis.com/youtube/v3/" + path);
  url.search = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const r = await fetch(url);
  if (!r.ok) throw new Error("YouTube API error " + r.status);
  return r.json();
}

// The official NBA schedule is the reference: one entry per real game.
async function schedule() {
  const hit = fresh("sched", 6 * 3600e3);
  if (hit) return hit;
  const r = await fetch(SCHEDULE_URL);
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
    });
  }
  return save("sched", games);
}

// Recent uploads of the official channel, newest first, reaching back to `from`.
async function uploads(from) {
  const key = "up|" + from;
  const hit = fresh(key, 15 * 60e3);
  if (hit) return hit;
  const ch = await yt("channels", { part: "contentDetails", forHandle: CHANNEL_HANDLE });
  if (!ch.items || !ch.items[0]) throw new Error("Official channel not found");
  const pid = ch.items[0].contentDetails.relatedPlaylists.uploads;
  const items = [];
  let token;
  for (let n = 0; n < 10; n++) {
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

function titleDate(title) {
  const m = title.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s*(\d{4})/i);
  if (!m) return null;
  return m[3] + "-" + String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0") + "-" + m[2].padStart(2, "0");
}

// A video belongs to a game when it is a highlights video, names both teams,
// and its date (in the title, else the upload date) fits the game date.
function matches(v, g) {
  const t = v.title.toLowerCase();
  if (!/highlights|recap/.test(t)) return false;
  const has = (n) => t.includes(n.toLowerCase()) || t.includes(n.toLowerCase().split(" ").pop());
  if (!has(g.home) || !has(g.away)) return false;
  const td = titleDate(v.title);
  if (td) return td === g.date;
  const up = v.published.slice(0, 10);
  return up >= g.date && up <= addDays(g.date, 3);
}

module.exports = async (req, res) => {
  const { league, team = "", from, to } = req.query;
  if (league !== "NBA") return res.status(400).json({ error: "Only NBA is connected so far" });
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  if (!ok(from) || !ok(to)) return res.status(400).json({ error: "Dates must look like 2026-11-17" });
  if (!process.env.YOUTUBE_API_KEY) return res.status(500).json({ error: "API key is not set" });
  try {
    const [games, vids] = await Promise.all([schedule(), uploads(from)]);
    const oldest = vids.length ? vids[vids.length - 1].published.slice(0, 10) : "9999-12-31";
    const out = games
      .filter((g) => g.date >= from && g.date <= to && (!team || team.endsWith(g.home) || team.endsWith(g.away)))
      .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
      .map((g) => {
        const videos = vids.filter((v) => matches(v, g))
          .sort((a, b) => (/full game/i.test(b.title) ? 1 : 0) - (/full game/i.test(a.title) ? 1 : 0));
        let state = "upcoming";
        if (g.status === 2) state = "live";
        if (g.status === 3) state = videos.length ? "ok" : g.date < oldest ? "unchecked" : "missing";
        return { ...g, videos, state };
      });
    res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
    res.status(200).json({ games: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
module.exports.helpers = { matches, titleDate };
