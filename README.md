<p align="center">
	<img src=".github/banner.png" alt="UsageFleet" width="100%">
</p>

One Claude subscription, many machines. UsageFleet shows Anthropic's own 5-hour
and weekly usage percentages and splits them across groups of devices you
define, so you see which machine used the window.

A small collector on each machine reads local agent logs and Anthropic's usage
endpoint, and sends token counts and percentages to your server. Prompts,
responses, file contents and Claude credentials never leave the machine.

## Run the server

You need a Linux host with Docker Compose and a domain pointing at it.

**1. Get the two files**

```bash
mkdir usagefleet && cd usagefleet
curl -fsSLO https://raw.githubusercontent.com/rokartur/usagefleet/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/rokartur/usagefleet/main/.env.example -o .env
```

**2. Fill in `.env`**

| Variable | Value |
|----------|-------|
| `POSTGRES_PASSWORD` | a long random string: `openssl rand -hex 24` |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32`; keep it, it also encrypts stored tokens |
| `BETTER_AUTH_URL` | your public origin, e.g. `https://usage.example.com` |
| `ADMIN_EMAILS` | your email; this account gets `/admin` |
| `ADMIN_PASSWORD` | first password for that account, 8+ characters |
| `TRUST_PROXY` | `1` with one reverse proxy in front (step 4) |

The rest is optional and explained in [`.env.example`](.env.example).

**3. Start it**

```bash
docker compose up -d
docker compose logs -f web   # migrations run at boot
```

The app listens on `127.0.0.1:3000` only.

**4. Put HTTPS in front**

Any reverse proxy works. With [Caddy](https://caddyserver.com) on the same host
this `Caddyfile` is the whole config, certificate included:

```
usage.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

`BETTER_AUTH_URL` must be the `https://` address users open, or sign-in fails.

**5. Sign in**

Sign in with the `ADMIN_EMAILS` address and `ADMIN_PASSWORD`, change the password
on `/account`, then clear `ADMIN_PASSWORD` in `.env`.

## Add a machine

On the Fleet page add a device, pick a group and copy the command it shows
(the token is shown once). Run it on that machine:

```bash
npm i -g @usagefleet/cli
usagefleet login <token> --endpoint https://usage.example.com
```

Keep `--endpoint`: without it the collector reports to the hosted service, not
yours. The collector then runs in the background at login and updates itself,
on macOS, Linux and Windows. Manual: [apps/cli/README.md](apps/cli/README.md).

## Maintain

- **Users.** The server sends no mail. An admin creates accounts and resets
  passwords on `/admin`. `ALLOW_SIGNUP=true` lets anyone with the URL register.
- **Update.** For PostgreSQL 17, follow the major upgrade below first. For routine updates run `docker compose pull && docker compose up -d`
- **Back up.** All history lives in the `pgdata` volume; `docker compose down -v`
  deletes it.

```bash
docker compose exec -T db pg_dump -U app app > usagefleet.sql   # back up
docker compose exec -T db psql -U app app < usagefleet.sql      # restore into an empty db
```

### Upgrade PostgreSQL 17 to 19

Schedule downtime for the dump and restore. With the **old Compose file** and
the database running, stop the app and back up the UsageFleet database. Use a
fresh backup filename and continue only after the dump succeeds.

```bash
umask 077
cp docker-compose.yml compose.pg17.yml
docker compose stop web
docker compose exec -T db sh -ec 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > usagefleet-pg17.dump
docker compose stop db
```

Replace `docker-compose.yml` with the new file and keep the existing `.env`,
including its database credentials and app secret. Set `POSTGRES_VOLUME` in
that file to a new, unused volume name unique to this installation. Keep
that setting for future restarts. The original volume remains available for
rollback. Start only the database and restore the dump before starting the app.

```bash
docker compose up -d --wait db
docker compose exec -T db sh -ec 'pg_restore --single-transaction --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < usagefleet-pg17.dump
docker compose up -d web
```

Check the dashboard against your previous usage history. To roll back before
resuming writes, stop the new stack with `docker compose down`, restore the
saved Compose file and previous `.env` settings, then run `docker compose up -d`.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) and [`docs/`](docs/).

## License

[GPL-3.0-or-later](LICENSE).
