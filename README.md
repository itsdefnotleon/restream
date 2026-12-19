# Restream

Web UI to schedule restreams of live streams (YouTube, Twitch, M3U/M3U8/HLS, or any direct URL) to an Icecast or AzuraCast server.

![screenshot](screenshot.png)

## Features
- One admin account, created on first visit (bcrypt-hashed, session login).
- Schedule a stream with a start time and an optional end time, or start immediately.
- YouTube/Twitch: title and channel fetched with yt-dlp and used as the Icecast now-playing title; the title is re-checked every 2 minutes and pushed to Icecast if it changes (can be turned off or overridden).
- Server type per stream: Icecast (host, port, mount, user, password, format, bitrate, TLS, station name, genre, description, public listing) or AzuraCast (only the settings AzuraCast uses; now-playing sent as Artist - Title).
- "Test connection" button: connects to the server with a few seconds of silence and explains failures (wrong password, mount in use, wrong port...).
- Dashboard: countdown to start, uptime, progress toward end time, bitrate, speed, data sent, per-stream log.
- "Test yt-dlp" button: shows the installed yt-dlp and ffmpeg versions and tries a YouTube/Twitch URL from the server, to check it is not blocked (useful on Railway and other cloud hosts).
- Optional "end when the source stream ends" for YouTube/Twitch: when the broadcast is over, the job finishes instead of retrying.
- Auto-retry every 10 s if the source or server drops; running streams resume after a restart.

## Run
With Docker:
```sh
docker compose up -d --build
```
Without Docker (needs `ffmpeg` and `yt-dlp` on PATH, Node 18+):
```sh
npm install
npm start
```
Open http://localhost:3000 and create the admin account.

Data (admin, schedules, logs) is kept in `data/db.json` (`DATA_DIR` to change). **On Railway, attach a Volume** (mount path `/data`): without one everything is wiped on each deploy, and the app shows a warning banner. If a volume is attached, the app uses its mount path automatically.

## AzuraCast
Create a Streamer/DJ account for the station, then use:
- Host: your AzuraCast domain
- Port: the station's DJ port (e.g. `8005`; see *Streamers/DJs → Connection Information*)
- Mount: the DJ mount point (usually `/`)
- Username / password: the streamer's credentials

## Notes
- Keep yt-dlp up to date (`pip install -U yt-dlp`, or rebuild the image): YouTube and Twitch change often.
- Only audio is sent (Icecast is audio-only).
- Put it behind HTTPS (reverse proxy) if exposed to the internet.
