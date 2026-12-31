# Running a league

One deployment holds one league. There are two ways to run it, and both serve the same
code:

- **Cloudflare**, on the free Workers plan: the Deploy button in the README, and HTTPS comes
  with it.
- **Docker**, on a machine you run: the published image, with HTTPS from a proxy you put in
  front of it ([HTTPS](#https)).

Either way, you need a **setup token**. It opens `/setup` once, so the first admin can
register, and it's how you recover admin access later. It must be at least 32 characters,
with at least 8 different ones. Make one with:

```sh
openssl rand -base64 32
```

Keep it somewhere safe, such as a password manager. The app never shows it or logs it.

## Cloudflare

1. Click **Deploy to Cloudflare** in the [README](../README.md). Cloudflare copies this
   repository into a new repository in your GitHub or GitLab account. It creates the Worker
   and its Durable Object, which holds the league's data, and asks for `SETUP_TOKEN`. Paste
   your setup token there.
2. When the deploy finishes, before anything else:
   - In the Worker's **Settings → Build → Branch control**, clear
     **Enable Preview Builds**. The Deploy flow turns it on, but a league needs no
     previews. A preview build runs the code on a branch of your copy, such as a
     Dependabot pull request's. It runs in a build whose token can change
     every Worker, KV namespace and R2 bucket in your Cloudflare account, not only the
     league.
   - If your copy is on GitHub, turn off its Actions: in the copy's **Settings → Actions →
     General**, choose **Disable actions**. The league needs none.
   - Close any pull requests Dependabot has already opened in your copy, without merging
     them.
3. Then open `/setup` on the address the league will use, such as
   `https://<worker>.<your-subdomain>.workers.dev/setup`. Enter the token, choose your
   display name, and create a passkey. You are now the league's admin.

The build log shows an `EBADENGINE` warning, because this repository asks for Node 26 and
Workers Builds runs Node 24. That's expected: the build works on 24.

Dependabot comes with the copy and keeps opening pull requests in it. Close them without
merging. Updates come from releases (below), and a merged pull request stops the next one.

The first setup fixes the league's address: passkeys belong to it, and every other address
redirects there. If you want a custom domain, add it first (the Worker's **Settings →
Domains & Routes**), then run setup from it. The workers.dev address stays on, and
redirects to it. Moving a league to a new domain later means
exporting it and importing it into a new deployment, and every player enrolls again.

### Updating

Updates come as releases: tags such as `v0.2.0` on this repository, the same versions as
the Docker images. The [tags page](https://github.com/beerdie-app/beerdie-app/tags) lists
them. Your copy is a repository of its own, so clone it and add this repository as a
remote, once:

```sh
git clone <your copy's URL>
cd <your copy>
git remote add upstream https://github.com/beerdie-app/beerdie-app.git
```

For each update, fetch the releases and see which is the newest:

```sh
git fetch upstream --tags
git tag --list 'v*' --sort=-v:refname | head -n 1
```

Take an export from the admin page. Then move your copy to that release (`v0.2.0` here) and
push it:

```sh
git merge --ff-only v0.2.0
git push
```

Workers Builds sees the push and deploys it. The league's data stays: it lives in the
Durable Object, not in the repository. Database changes apply on the first request after the
deploy, and there is no going back to an older version afterwards. That's why the export
comes first. `--ff-only` only moves forward, so naming an older release changes nothing.

**The first time**, `git merge` refuses with "refusing to merge unrelated histories". That
happens because the Deploy button copies the files into a new repository, without this
one's history. It copies `main` as it was that day, not a release.

So the first time, pick a release published *after* the day you clicked Deploy. An older one
could find the database newer than itself, and refuse to serve until you update again. If no
release is newer yet, wait for the next one. Then, if you haven't changed anything in your
copy, take an export and give your copy that release's history, once:

```sh
git reset --hard v0.2.0
git push --force-with-lease origin main
```

The reset adds `.github/workflows/release.yml`, which the Deploy button leaves out of your
copy. It's this repository's release workflow, and from v0.1.1 on it runs only here, so your
copy's Actions can stay off. GitHub refuses a push that adds a workflow file unless your
token has the `workflow` scope. If yours is refused for that, and `gh` is git's credential
helper, add the scope and push again:

```sh
gh auth refresh -s workflow
```

The scope lets the token change workflows in every repository you can push to, so once the
push is done, drop it again with `gh auth refresh -r workflow`.

From then on, the update steps above work. The reset discards any changes of your own, so if
you made some, keep a copy of them first. The force push also closes any pull requests
Dependabot opened in your copy.

The reset brings back this repository's Worker name in `wrangler.jsonc`. Workers Builds
deploys to the Worker it's connected to whatever that name is, so every build's log warns
"Failed to match Worker name… Overriding using the CI provided Worker name". That's
expected. The log also says Cloudflare "will attempt to open a pull request" to rename the
Worker in your copy. If one opens, close it without merging.

If `git merge --ff-only` refuses on a later update, your copy has a commit of its own, such
as a merged pull request. Take an export, then reset to the release as the first time.

If your league has a custom domain, check after each update that it still answers there.
Cloudflare doesn't document whether a deploy keeps a domain added in the dashboard. If it
doesn't answer, add the domain again in the Worker's **Settings → Domains & Routes**.
Nothing is lost: the data lives in the Durable Object, and passkeys belong to the domain,
so adding the same one back brings the league back as it was.

### Recovering admin access

If every admin has lost their passkeys, change the `SETUP_TOKEN` secret to a new token. You
can do it in the Worker's **Settings → Variables and Secrets**, or with
`npx wrangler secret put SETUP_TOKEN`. Then `/setup` opens once more. Enter the new token,
pick a player, and create a passkey. That player becomes an admin. Their old passkeys and
sessions stop working, and the audit log records the recovery.

## Docker

You need Docker with Compose, and a way to give the league HTTPS ([HTTPS](#https)).
Passkeys don't work without it.

1. Put [`docker-compose.yml`](../docker-compose.yml) in a new directory. Next to it, create
   a `.env` file that only you can read. The token goes straight into the file, not into
   your shell history:

   ```sh
   (umask 077 && printf 'SETUP_TOKEN=%s\nPUBLIC_ORIGIN=https://league.example.com\n' "$(openssl rand -base64 32)" > .env)
   ```

   `PUBLIC_ORIGIN` is the `https://` address players will open. It is required: without it
   the app only shows a configuration error. Any request for another host redirects there.

2. Start it:

   ```sh
   docker compose up -d
   ```

   The container listens on `127.0.0.1:8080` only, for the HTTPS proxy on the same machine.
   It runs workerd as a non-root user (uid 65532) on a read-only filesystem, with no Linux
   capabilities. The league's database is in the `data` volume.

3. Set up HTTPS ([HTTPS](#https)). Then open `/setup` on `PUBLIC_ORIGIN`, enter the token
   from `.env`, choose your display name, and create a passkey.

### Updating

Set the image tag in `docker-compose.yml` to the new release, such as
`ghcr.io/beerdie-app/beerdie-app:0.2.0`, then run:

```sh
docker compose up -d
```

Compose pulls the image and recreates the container on the same volume. Database changes
apply on start, and an older image refuses to serve a newer database. So take a backup
before you update.

A tag names an image, but the registry could serve a different image under it later. To run
exactly the image a release built, check it and pin its digest:

1. Read the digest the tag points at now:

   ```sh
   docker buildx imagetools inspect ghcr.io/beerdie-app/beerdie-app:0.2.0 --format '{{.Manifest.Digest}}'
   ```

2. Check that this repository's release workflow built that image from the `v0.2.0` tag, on
   GitHub's own runners. Each release signs its image's build provenance, and the
   [GitHub CLI](https://cli.github.com/), signed in, checks the signature:

   ```sh
   gh attestation verify oci://ghcr.io/beerdie-app/beerdie-app@sha256:<digest> \
     --repo beerdie-app/beerdie-app \
     --signer-workflow beerdie-app/beerdie-app/.github/workflows/release.yml \
     --source-ref refs/tags/v0.2.0 \
     --deny-self-hosted-runners
   ```

3. If it passes, put the digest after the tag in `docker-compose.yml`, as
   `ghcr.io/beerdie-app/beerdie-app:0.2.0@sha256:<digest>`, and run `docker compose up -d`.

The release run's summary on GitHub shows the same digest.

### Backups

Both kinds of backup hold the players' names, so keep them where only you can read them.

- **Export:** an admin's **Export** on the admin page downloads the league as a JSON file. A
  fresh instance can import it during setup.
- **The volume:** stop the container, and copy the database into a directory only you can
  read. The copy keeps the files' own modes, which let anyone read them:

  ```sh
  docker compose stop
  mkdir -m 700 "beerdie-backup-$(date +%F)"
  docker compose cp beerdie:/data/. "beerdie-backup-$(date +%F)/"
  docker compose start
  ```

### Recovering admin access

Put a new token in `.env` (`SETUP_TOKEN=…`), then run `docker compose up -d`, which
recreates the container with it. `/setup` opens once more, as on Cloudflare.

## HTTPS

Passkeys only work on a secure page: HTTPS, or `localhost` on the same machine. Players'
phones therefore need the league over HTTPS. On Cloudflare it's automatic. In Docker, TLS
ends at a reverse proxy in front of the container. The three recipes below each run that
proxy on the same machine as the container, outside Docker, where it can reach
`127.0.0.1:8080`.

**The proxy must forward the original `Host` header.** The app compares each request's host
with `PUBLIC_ORIGIN` and redirects any other host there with a 308. A proxy that sends
`Host: 127.0.0.1:8080` instead turns every request into that redirect, so the league never
loads. nginx's `proxy_pass` does this unless told otherwise.

Set `PUBLIC_ORIGIN` to the address the proxy serves. Then, from a checkout of this
repository with Node 26, check the whole path:

```sh
node scripts/e2e.mjs --base https://league.example.com --phase health
```

It passes when the proxy is right. `/health: status 308, expected 200` means the proxy
rewrote `Host`.

### Cloudflare Tunnel

Use this to reach the league from anywhere, without opening ports. You need a Cloudflare
account with your domain on it. Install `cloudflared` on the Docker host, then:

```sh
cloudflared tunnel login
cloudflared tunnel create beerdie
cloudflared tunnel route dns beerdie league.example.com
```

`tunnel create` prints the tunnel's ID. Put it in `~/.cloudflared/config.yml`:

```yaml
tunnel: <tunnel ID>
credentials-file: /home/<you>/.cloudflared/<tunnel ID>.json
ingress:
  - hostname: league.example.com
    service: http://127.0.0.1:8080
  - service: http_status:404
```

Run it with `cloudflared tunnel run beerdie`, or install it as a service. In `.env`:

```sh
PUBLIC_ORIGIN=https://league.example.com
```

**Host:** cloudflared forwards the original `Host` (`league.example.com`) unless the ingress
rule sets `originRequest.httpHostHeader`. Leave that unset. In the dashboard it is **HTTP
Host Header**, under the hostname's additional application settings, and it should stay
empty.

### Caddy

Use this if the machine has a domain name pointing at it, with ports 80 and 443 open to the
internet. Caddy gets the certificate itself. In the Caddyfile (`/etc/caddy/Caddyfile` for
the packaged service):

```caddyfile
league.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

Reload Caddy (`sudo systemctl reload caddy`). In `.env`:

```sh
PUBLIC_ORIGIN=https://league.example.com
```

**Host:** Caddy's `reverse_proxy` forwards the original `Host` unchanged by default, adding
only the `X-Forwarded-*` headers. Don't add `header_up Host {upstream_hostport}`: that
rewrites it.

### Tailscale Serve

Use this for a league whose players are all on your tailnet. You need no domain and no open
ports, but each phone needs the Tailscale app, signed in to the tailnet. In the admin
console's **DNS** page, turn on MagicDNS and HTTPS certificates. Then, on the Docker host:

```sh
tailscale serve --bg --https=443 127.0.0.1:8080
tailscale serve status
```

`status` shows the address, `https://<machine>.<tailnet>.ts.net`. The certificate makes that
name public: every certificate is listed in public Certificate Transparency logs. In `.env`:

```sh
PUBLIC_ORIGIN=https://<machine>.<tailnet>.ts.net
```

Serve keeps the setting across restarts. Turn it off with
`tailscale serve --bg --https=443 127.0.0.1:8080 off`.

**Host:** Serve forwards the original `Host` (`<machine>.<tailnet>.ts.net`) when it proxies
to an address and port, as here. Don't point it at a Unix socket: for a socket it rewrites
`Host` to `localhost`.

### Other proxies

Any proxy works if it forwards the original `Host`. In nginx, put
`proxy_set_header Host $host;` next to `proxy_pass http://127.0.0.1:8080;`. Check the
result with the `--phase health` command above.

## PWA checklist

The automated tests use a software passkey and desktop Chromium. A person walks through
these on real devices before a release, and records what happened:

- [ ] **Passkeys:** set up and sign in with a real platform passkey: iCloud Keychain on iOS,
  and Google Password Manager on Android.
- [ ] **Install:** add the app to the home screen, with **Install app** in Chrome on Android
  and **Add to Home Screen** in iOS Safari. It opens without the browser's toolbar.
- [ ] **Offline, in iOS Safari:** open the standings while online, then turn on airplane mode
  and open them again. The page shows with its "as of" banner, and the write forms are
  disabled.
- [ ] **Over plain HTTP:** on a LAN address, the setup, sign-in and invite pages show
  "Passkeys need HTTPS" in place of their form. Use a throwaway instance for this, never a
  real league: copy `docker-compose.yml` into a new, empty directory, which gets its own
  Compose project and `data` volume. There, set `PUBLIC_ORIGIN` to the LAN address, such as
  `http://192.168.1.20:8080`, because every other host redirects there. Publish the port on
  that address too, by adding `- "192.168.1.20:8080:8080"` under `ports:`, since the
  compose file only listens on `127.0.0.1`. Run `docker compose down -v` in that directory
  afterwards.
- [ ] **Badge:** the app icon shows the number of games waiting for you, where the browser
  supports it. Sources checked on 2026-12-23 say:
  - an app installed from desktop Chrome or Edge on Windows or macOS shows it, and Linux
    doesn't;
  - iOS 16.4+ supports badges on installed apps, but only with notification permission,
    which this app never asks for (it has no push), so expect none;
  - for Chrome on Android, sources disagree (Chrome's docs and MDN say no, caniuse says from
    version 157). Try it, and record what happens.
