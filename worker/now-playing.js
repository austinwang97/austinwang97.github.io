// Cloudflare Worker: tells austinwang.net what Austin is playing on Spotify.
//   GET /          -> {"playing":true|false,"track","artist","url","image","played_at"} (or {} if nothing)
//   GET /login     -> one-time Spotify sign-in
//   GET /callback  -> shows the refresh token to save as the SPOTIFY_REFRESH_TOKEN secret
// Secrets (Worker > Settings > Variables and Secrets):
//   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN

const SITE = 'https://austinwang.net';
const SCOPES = 'user-read-currently-playing user-read-recently-played';
let token = null, tokenExp = 0;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json',
    'access-control-allow-origin': SITE,
    'cache-control': 'public, max-age=15',
  },
});

async function spotifyToken(env, params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams(params),
  });
  if (!r.ok) throw new Error(`token ${r.status}`);
  return r.json();
}

async function accessToken(env) {
  if (token && Date.now() < tokenExp) return token;
  const t = await spotifyToken(env, { grant_type: 'refresh_token', refresh_token: env.SPOTIFY_REFRESH_TOKEN });
  token = t.access_token;
  tokenExp = Date.now() + (t.expires_in - 60) * 1000;
  return token;
}

const api = async (env, path) => {
  const r = await fetch('https://api.spotify.com/v1' + path, { headers: { authorization: 'Bearer ' + (await accessToken(env)) } });
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`spotify ${r.status}`);
  return r.json();
};

const shape = (item, playing, played_at) => item && {
  playing,
  track: item.name,
  artist: (item.artists || []).map(a => a.name).join(', ') || item.show?.name || '',
  url: item.external_urls?.spotify || '',
  image: (item.album?.images || item.images || []).slice(-2)[0]?.url || '',
  played_at,
};

async function nowPlaying(env) {
  const cur = await api(env, '/me/player/currently-playing?additional_types=episode');
  if (cur?.is_playing && cur.item) return shape(cur.item, true, null);
  const recent = await api(env, '/me/player/recently-played?limit=1');
  const last = recent?.items?.[0];
  return last ? shape(last.track, false, last.played_at) : {};
}

export default {
  async fetch(req, rawEnv, ctx) {
    // Secrets pasted from a dashboard often carry a trailing newline.
    const env = Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
    const url = new URL(req.url);
    const redirect_uri = url.origin + '/callback';

    if (url.pathname === '/login') {
      const q = new URLSearchParams({ client_id: env.SPOTIFY_CLIENT_ID, response_type: 'code', redirect_uri, scope: SCOPES });
      return Response.redirect('https://accounts.spotify.com/authorize?' + q, 302);
    }

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      if (!code) return new Response('No code. Start at /login.', { status: 400 });
      try {
        const t = await spotifyToken(env, { grant_type: 'authorization_code', code, redirect_uri });
        return new Response(`Connected. Save this as the secret SPOTIFY_REFRESH_TOKEN, then close this page:\n\n${t.refresh_token}\n`,
          { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
      } catch (e) {
        return new Response('Sign-in failed: ' + e.message, { status: 500 });
      }
    }

    if (url.pathname !== '/') return new Response('Not found', { status: 404 });
    if (!env.SPOTIFY_REFRESH_TOKEN) return json({ error: 'not connected' }, 503);

    // Serve from a 15-second edge cache so visitors never hammer Spotify.
    const cache = caches.default, key = new Request(url.origin + '/', req);
    const hit = await cache.match(key);
    if (hit) return hit;
    try {
      const res = json(await nowPlaying(env));
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  },
};
