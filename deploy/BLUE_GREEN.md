# Production API blue-green deploys

This is the operator note for zero-downtime API deploys. The GitHub Actions workflow **Build and Deploy to VPS** still runs tests and builds images first. The VPS swap is done by `deploy/scripts/blue-green-deploy.sh`.

## What a deploy does

1. Validate and build still happen on GitHub-hosted runners. The VPS is not changed until those jobs succeed.
2. The workflow copies the `deploy/` directory to `/opt/actionauto/deploy`. Certbot files and `/opt/actionauto/.env` stay on the VPS.
3. The inactive color (`actionauto-api-blue` or `actionauto-api-green`) starts beside the live container, using the same `/opt/actionauto/.env`.
4. The candidate must pass a health gate:
   - `GET /healthz` returns HTTP 200 and `"status":"ok"`
   - each check finishes within 2 seconds (normal `/healthz` is about 180-300 ms)
   - checks continue through a 75 second soak so a background sweep that stalls the event loop is visible
   - five consecutive fast `/healthz` checks
   - two `GET /readyz` checks with MongoDB connected and Redis not failing
5. Only then does nginx switch `upstream suprah_api` and run `nginx -s reload`. Existing connections drain on the old workers. Socket.IO upgrade headers are unchanged.
6. After a 45 second drain, the previous API container is stopped.
7. Redis, FTP, nginx, certbot, and monitoring are updated without recreating the API. Tagged API images from the last five successful SHAs are kept for rollback.

If the health gate fails, the candidate is removed, nginx stays on the live container, and the workflow fails.

## One-time VPS setup

Do this once, with someone watching, before the first production cutover:

1. Confirm nginx is the Compose service that bind-mounts `/opt/actionauto/deploy/nginx/conf.d` to `/etc/nginx/conf.d`.
2. Confirm `/opt/actionauto/.env` exists and is the file Compose already uses. This deploy does not rewrite that file.
3. Confirm the API container can spare about 2 GB of RAM for a second API process during the overlap. The host already has swap from `setup-vps.sh`.
4. Compare the live nginx site file with `deploy/nginx/conf.d/default.conf`. The first deploy reloads nginx onto the repo config, which proxies `api.suprah-app.com` through `upstream suprah_api`.
5. After the scripts are on the VPS:

```bash
sudo chmod +x /opt/actionauto/deploy/scripts/*.sh
sudo docker exec actionauto-nginx nginx -t
```

The first deploy migrates traffic off the legacy `actionauto-api` container onto a color container. After that, leave `actionauto-api` stopped. `docker compose up -d` can start the legacy service again; if that happens, the next blue-green deploy stops it after a successful cutover.

## Rollback

From GitHub: run **Rollback production API**. Leave the SHA empty to restore the previous successful image, or paste a commit SHA that is still tagged on Docker Hub or the VPS.

From the VPS:

```bash
sudo bash /opt/actionauto/deploy/scripts/rollback-api.sh
sudo bash /opt/actionauto/deploy/scripts/rollback-api.sh <commit-sha>
```

Rollback uses the same health gate and nginx reload as a normal deploy. It does not rebuild the app.

## First rollout

Merge only when someone can watch. Prefer the 3 AM MT window. Watch:

- `https://api.suprah-app.com/healthz` stays fast
- Socket.IO clients reconnect if a websocket was still on the drained container
- `/opt/actionauto/deploy/state/` records `active_host`, `current_sha`, and `previous_sha`
- a failed candidate does not change the live container

Do not run `docker image prune -a` after this change. That would delete the SHA tags kept for rollback.
