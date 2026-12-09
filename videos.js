// Runs on Vercel's server. The key is read from the secret YOUTUBE_API_KEY, never from the page.
const HANDLES = { MLB: "MLB", NFL: "NFL", NBA: "NBA" };

async function yt(path, params) {
  const url = new URL("https://www.googleapis.com/youtube/v3/" + path);
  url.search = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const r = await fetch(url);
  if (!r.ok) throw new Error("YouTube API error " + r.status);
  return r.json();
}

module.exports = async (req, res) => {
  const { league, team } = req.query;
  const handle = HANDLES[league];
  if (!handle) return res.status(400).json({ error: "This league is not connected yet" });
  if (!process.env.YOUTUBE_API_KEY) return res.status(500).json({ error: "API key is not set" });
  try {
    const ch = await yt("channels", { part: "contentDetails", forHandle: handle });
    const uploads = ch.items && ch.items[0] && ch.items[0].contentDetails.relatedPlaylists.uploads;
    if (!uploads) return res.status(404).json({ error: "Official channel not found" });
    const pl = await yt("playlistItems", { part: "snippet", playlistId: uploads, maxResults: "50" });
    let videos = pl.items.map((i) => ({
      id: i.snippet.resourceId.videoId,
      title: i.snippet.title,
      published: i.snippet.publishedAt,
      thumb: ((i.snippet.thumbnails || {}).medium || (i.snippet.thumbnails || {}).default || {}).url || "",
    }));
    if (team) {
      const key = team.split(" ").pop().toLowerCase();
      videos = videos.filter((v) => v.title.toLowerCase().includes(key));
    }
    res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
    res.status(200).json({ videos });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
