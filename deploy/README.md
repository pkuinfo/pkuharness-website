# Deployment

Production runs at **https://pkuharness.com** on a small VPS (2 vCPU, 4 GB RAM, Hong Kong).

```
Cloudflare (proxy) ──► Caddy :443 (TLS, compression)
                         ├─ /updates/*  static OTA files (pkuinfo/pku-harness server/updates)
                         └─ everything else ─► 127.0.0.1:3100 ─► Docker: pkuharness-website (Next.js standalone)
```

Docs and pages are baked into the image, and marketplace and release data are fetched from GitHub
and cached in memory for about an hour. The one piece of state is **app feedback**:
`/opt/pkuharness-website/data/feedback` (mounted at `/data`), worth a backup.

## How a change reaches production

1. Push to `main`. **CI** runs `bun run check` and `bun run build`.
2. **Docker image** builds the `Dockerfile` and pushes `ghcr.io/pkuinfo/pkuharness-website` with the
   tags `latest` and `<commit sha>`. It then deletes older versions, so the registry keeps only the
   newest image. The package is public: no credentials, free storage and transfer.
3. Deploy: `deploy/deploy.sh` (needs SSH access as `rainyun`, or pass another host). It pulls `latest`,
   recreates the container and prunes the old image.

```bash
./deploy/deploy.sh            # host alias "rainyun"
./deploy/deploy.sh user@host
```

## Files

| File                  | Where it goes                            | What                                                                                                                                     |
| --------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yml`         | `/opt/pkuharness-website/compose.yml`    | The service: `127.0.0.1:3100`, `restart: unless-stopped`, 1 GB memory limit, rotated logs                                                |
| `.env` (not in git)   | `/opt/pkuharness-website/.env`, mode 600 | `NEXT_PUBLIC_SITE_URL=https://pkuharness.com`, `GITHUB_WEBHOOK_SECRET` (release webhook), optional `GITHUB_TOKEN` (read-only, no scopes) |
| `Caddyfile`           | site block in `/etc/caddy/Caddyfile`     | Reverse proxy. Production also imports the OTA snippet; see below                                                                        |
| `deploy.sh`           | run locally                              | Pull and restart over SSH                                                                                                                |
| `Dockerfile.prebuilt` |                                          | Fallback image from a local `bun run build` (see below)                                                                                  |

The production site block, with OTA updates served by Caddy itself:

```caddyfile
pkuharness.com {
	encode zstd gzip
	import /etc/caddy/pkuharness-updates.caddy
	handle {
		reverse_proxy 127.0.0.1:3100
	}
}
```

## App feedback

`POST /api/feedback/challenge`, `/api/feedback/register` and `/api/feedback` take feedback from the
app (protocol in `src/lib/feedback/service.ts`). Only a release-signed install on a real device can
send: it registers a keystore key with an Android key attestation chain that must reach Google's
root and name `org.pkuinfo.harness` with our release certificate, then signs each feedback with it.
Limits: 3 per device per 10 minutes and 10 a day, 30 a day per network, 2,000 a day in total,
5 device registrations a day per network.

Files in `data/feedback/` (owned by the container user, uid of `app` in the image):

| File             | What                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `feedback.jsonl` | One feedback per line: id, time, device id, salted network hash, security level, payload |
| `devices.jsonl`  | Registered device keys                                                                   |
| `banned.txt`     | Device ids (one per line) refused from now on; edit by hand, read on every request       |

`.env` needs `FEEDBACK_SECRET` (random, keeps challenges and network hashes stable) and
`FEEDBACK_ADMIN_TOKEN` (for reading). Read the latest feedback:

```bash
curl -s -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" https://pkuharness.com/api/feedback | jq
```

`FEEDBACK_ALLOW_SOFTWARE=1` (accept emulator keys) is for local testing only; never set it in production.

## First-time setup on a new server

```bash
# as root, with Docker, the compose plugin and Caddy installed
mkdir -p /opt/pkuharness-website && cd /opt/pkuharness-website
# copy deploy/compose.yml here and create .env (see above), then:
docker compose up -d
# add the site block to /etc/caddy/Caddyfile, then:
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

DNS: an `A` record for the domain pointing at the server. If you use Cloudflare's proxy, set SSL
mode to **Full** and don't add Transform rules for `/updates/*`: update files must reach phones
byte-for-byte.

The OTA part (`/srv/pkuharness-updates`, the upload account, the Caddy snippet) is set up from the
app repo: see [pku-harness `docs/OTA.md`](https://github.com/pkuinfo/pku-harness/blob/master/docs/OTA.md).

## Rollback

The registry keeps only the newest image. To go back, run **Actions → Docker image → Run workflow**
on the commit you want, then `./deploy/deploy.sh`.

## If GitHub's registry is unavailable

Build locally and stream the image over SSH:

```bash
NEXT_PUBLIC_SITE_URL=https://pkuharness.com bun run build
docker build -f deploy/Dockerfile.prebuilt -t ghcr.io/pkuinfo/pkuharness-website:latest .
docker save ghcr.io/pkuinfo/pkuharness-website:latest | gzip -1 | ssh rainyun 'gunzip | docker load'
ssh rainyun 'cd /opt/pkuharness-website && docker compose up -d --pull never'
```

A production build needs several GB of RAM, so don't build on the 4 GB server.
