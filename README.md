# beerdie-app

Tracks a 2v2 beer die league: results that all four players confirm, standings, and player
stats. Players sign in with passkeys, so there are no passwords or emails. One deployment
holds one league.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/beerdie-app/beerdie-app)

The button runs it on Cloudflare's free plan. To run it on your own machine with Docker
instead, and for HTTPS, updates and recovery, see
[docs/self-hosting.md](docs/self-hosting.md).

Admins can download the league as a JSON export from the admin page, to keep a copy or move
it to a new deployment. It holds every player's name and every result, the reasons given
for disputes and voids, and the audit log, but no passkeys or links. That's personal data:
keep the file private.
