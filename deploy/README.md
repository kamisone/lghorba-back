# Production deployment (Docker Compose)

One server, two Compose projects, the host nginx in front:

```
internet ─> host nginx :80/:443 ─┬─ /api/*  -> 127.0.0.1:3000  vitecamion-back  (back + db + redis + db-backup)
                                 └─ /*      -> 127.0.0.1:3001  vitecamion-front (front)
```

| On the server | What |
|---|---|
| `/srv/vitecamion/back/` | `docker-compose.yml`, `.env` (600), `deploy.sh`, `backup.sh`, `restore-db.sh`, `restore-redis.sh`, `install-nginx.sh`, `nginx/`, `backups/`, `.deployed-tag` |
| `/srv/vitecamion/front/` | `docker-compose.yml`, `.env` (600), `deploy.sh`, `.deployed-tag` |
| Docker volumes | `vitecamion_db_data` (PostgreSQL), `vitecamion_redis_data` (Redis AOF): external, so `docker compose down -v` cannot delete them |
| `/etc/nginx/conf.d/vitecamion.conf`, `/etc/nginx/vitecamion-proxy.conf` | Installed by `install-nginx.sh` (run by CI after each deploy) from `deploy/nginx/` |

**What CI does** (`.github/workflows/deploy-preprod.yml`, on push to `dev`): builds the image, pushes
`mo29172/lghorba_back:v<run>`, writes `.env` from the GitHub secrets, copies the files above, runs
`./deploy.sh v<run>`. `deploy.sh` backs up the database, starts the new back, waits for `/health`
and rolls back to the previous tag if it is not healthy. The front repo does the same for the front.

**Safety nets**
- `deploy.sh` refuses to start the back on an **empty** database (its migrations would build a fresh schema).
- A backup is taken **before every deploy** (`backups/<db>-predeploy-<tag>-*.dump`) and **every night** at 02:00 UTC, kept 14 days.
- `restore-db.sh` / `restore-redis.sh` refuse to overwrite data without `--replace`, and back up first.
- Postgres and Redis publish no port; the back and front listen on 127.0.0.1 only.

---

## 1. One-time server setup (by hand, once)

Run as a user with sudo. `<deploy-user>` is the `SERVER_USER` of the GitHub secrets.

```bash
docker compose version          # needs v2.20 or newer. If missing: sudo apt-get install docker-compose-plugin
sudo usermod -aG docker <deploy-user>        # then log out and back in
sudo install -d -o <deploy-user> -g <deploy-user> -m 750 /srv/vitecamion /srv/vitecamion/back /srv/vitecamion/front
sudo ss -ltnp | grep -E ':(3000|3001)\b'     # must print nothing: both ports must be free
```

CI updates nginx after each back deploy with `sudo -n ./install-nginx.sh`, so the deploy user needs
passwordless sudo. Check it, as that user: `sudo -n true && echo OK`. On Ubuntu cloud servers the
`ubuntu` user has it by default. The script runs from `/srv/vitecamion/back`, which that user can
write, so this is only safe for a user that already has full sudo (as `ubuntu` does): never grant
passwordless sudo on this one script to a user without it.

CI uses the existing secrets only (`SERVER_HOST`, `SERVER_USER`, `SERVER_SSH_KEY` in the back,
`SERVER_SSH_PRIVATE_KEY` in the front). It reads the server's SSH host key with `ssh-keyscan` at each run,
without checking it, as the previous workflows did.

Optional, stronger: pin the host key so that CI refuses to talk to any other machine. On the server:

```bash
echo "<SERVER_HOST value> $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
```

and put that line in a secret named `SERVER_SSH_KNOWN_HOSTS` in both repos. CI then uses it instead of `ssh-keyscan`.

## 2. First CI runs

1. Push the **front** (or run its workflow by hand): the new front starts on 127.0.0.1:3001. Nothing public changes yet.
2. Push the **back**: CI copies the files, starts db + redis, then **stops on purpose** with
   `the database is empty. Restore the data first`. The back is not started. Note the tag in the log (`v<run>`).

Do not start the new back before step 3. It runs the scheduled jobs (reminders, e-mail ingestion,
booking expirations). Next to the old back, every job would run twice.

## 3. Switch-over from minikube (about 10 minutes of API downtime)

Pick a quiet hour. On the server:

```bash
# 3.1 Stop the old back: no more writes, no more jobs.
kubectl delete hpa back-hpa
kubectl scale deployment back-deployment --replicas=0
kubectl get pods            # back-deployment-... must be gone

# 3.2 Export the database and Redis from minikube.
cd /srv/vitecamion/back
DB=$(kubectl get pod -l component=back_db -o name)
kubectl exec $DB -- sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > backups/cutover.dump
R=$(kubectl get pod -l component=redis -o name)
kubectl exec $R -- sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning --rdb /tmp/cutover.rdb > /dev/null && cat /tmp/cutover.rdb' > backups/cutover.rdb
chmod 600 backups/cutover.*; ls -l backups/cutover.*

# 3.3 Load them into the new stack.
./restore-db.sh backups/cutover.dump
./restore-redis.sh backups/cutover.rdb

# 3.4 Start the new back (tag from step 2.2), check it.
./deploy.sh v<run>
curl -s 127.0.0.1:3000/health; echo
curl -sI 127.0.0.1:3001/fr | head -1

# 3.5 Point nginx at the new stack. Installs deploy/nginx/*, removes the old minikube
#     default.conf (saved in /var/backups/vitecamion-nginx/<time>/), checks with nginx -t,
#     reloads. On a failed check it puts the previous files back and does not reload.
sudo ./install-nginx.sh
```

**Check** from your computer: `https://vitecamion.com/api/health` shows `"status":"ok"`; the site, admin
login, a booking page, the support chat and a test checkout work.

**Rollback** (only during the switch-over; anything written to the new database since 3.4 is not carried back):

```bash
sudo rm /etc/nginx/conf.d/vitecamion.conf
sudo cp -p "$(ls -d /var/backups/vitecamion-nginx/*/ | head -1)default.conf" /etc/nginx/conf.d/default.conf
sudo nginx -t && sudo systemctl reload nginx
cd /srv/vitecamion/back && BACK_TAG=$(cat .deployed-tag) docker compose stop back
kubectl scale deployment back-deployment --replicas=1
```

## 4. After the switch-over

```bash
# Same day: stop the rest of minikube's apps (keeps its data for a few days, just in case).
kubectl delete hpa front-hpa
kubectl scale deployment front-deployment db-deployment redis-deployment --replicas=0
minikube stop

# After about a week without problems:
minikube delete            # deletes the old database for good: only once you are sure
sudo rm -rf /srv/k8s
```

Then in GitHub, delete the secrets nothing uses anymore: `SERVER_SECOND_USER`, `SERVER_SECOND_USER_PASSWORD`,
`TYPEORM_HOST`, `TYPEORM_PORT`, `REDIS_HOST`, `REDIS_PORT`, `BACK_PORT`.

---

## Everyday operations

All from `/srv/vitecamion/back` (or `/front`). Plain `docker compose` commands need the current tag and
your ids first: `export BACK_TAG=$(cat .deployed-tag) HOST_UID=$(id -u) HOST_GID=$(id -g)` (front: `export FRONT_TAG=$(cat .deployed-tag)`).

| Task | Command |
|---|---|
| Status | `docker compose ps` |
| Logs | `docker compose logs -f --tail 200 back` |
| Roll back to an earlier version | `./deploy.sh v<older-run>` (images of the last 7 days are kept) |
| Backup now | `docker compose run --rm --no-deps --entrypoint /bin/sh db-backup /scripts/backup.sh --once manual` |
| List backups | `ls -lh backups/` |
| Restore a backup | `./restore-db.sh backups/<file>.dump --replace`, then `./deploy.sh $(cat .deployed-tag)` |
| psql | `docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'` |
| Change a setting | Change the GitHub secret, then re-run the workflow (`.env` is rewritten on every deploy) |
| Change nginx | Edit `deploy/nginx/` and push: CI installs it after the deploy (`install-nginx.sh`: `nginx -t` first, previous files put back on failure) |

**Backups live on the server only.** Copy `backups/` somewhere else regularly (another machine or a
storage bucket): a backup on the same disk does not survive the loss of the server.
