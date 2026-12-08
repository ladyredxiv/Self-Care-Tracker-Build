# Household sync worker

The only part of Spoons that doesn't run on the phone. It stores one opaque JSON
snapshot per household member and hands them back — it knows nothing about
tasks, spoons or merging, all of which stays on the device in
`src/utils/householdFormat.ts`.

You deploy this once and then forget about it. Nothing here needs Play Services,
FCM, push tokens or an account in the app.

## Deploying it

You need a Cloudflare account (free tier is enough) and `npx wrangler`. From
this directory:

```sh
# 1. Log in (opens a browser once).
npx wrangler login

# 2. Create the database. This prints a database_id — paste it into
#    wrangler.toml, replacing REPLACE_WITH_D1_DATABASE_ID.
npx wrangler d1 create spoons-sync

# 3. Create the table.
npx wrangler d1 execute spoons-sync --remote --file=./schema.sql

# 4. Deploy. This prints the URL you need in the app, e.g.
#    https://spoons-sync.<your-subdomain>.workers.dev
npx wrangler deploy
```

Then in the app: **Settings → Household → Set up sync**, paste that URL, and it
generates a sync key. On the other phone, open the household file sent from the
first one — the URL and key travel inside it, so the second device is set up by
joining and never has to type either.

To check it's alive:

```sh
curl -i https://spoons-sync.<your-subdomain>.workers.dev/sync \
  -H "Authorization: Bearer not-a-real-key-but-long-enough-to-pass"
# -> 200 {"members":[]}
```

Watch live logs while the app syncs with `npx wrangler tail`.

## Why D1 and not KV

KV is eventually consistent — a write can take up to about a minute to be
visible everywhere. For two people in the same house who tick a chore and then
check the other phone, that lag is exactly the failure this was built to avoid.
D1 reads are strongly consistent, costs nothing extra on the free tier, and the
schema is one table.

## The API

Three routes. Every request carries `Authorization: Bearer <syncKey>`; the
worker hashes that key with SHA-256 and uses the digest as the household's
storage namespace, so the key itself is never stored and never appears in a URL
or a request log.

| Method   | Path                | Does                                           |
| -------- | ------------------- | ---------------------------------------------- |
| `GET`    | `/sync`             | Every member's snapshot, **oldest write first** |
| `PUT`    | `/sync/<memberId>`  | Replaces that member's snapshot                 |
| `DELETE` | `/sync/<memberId>`  | Removes it, used when leaving a household       |

Keys shorter than 20 characters are refused: the namespace is the only
credential, so a guessable key is a readable household and there's no rate limit
here to make guessing expensive. The app generates exactly 20 characters from a
31-character alphabet — about 99 bits, which is the real protection. The floor
exists to reject a hand-typed key like `dishes`, not to add entropy.

**`MIN_KEY_LENGTH` in `worker.js` must stay at or below `SYNC_KEY_LENGTH` in
`src/utils/householdFormat.ts`.** Nothing enforces this across the two deploy
units. When it was violated — floor 24, app generating 20 — the worker rejected
every key the app could generate, and sync failed with a 401 reading "That sync
key is too short to be safe", which sounds like the user picked a bad key rather
than like a server bug.

`GET` ordering is the server's one opinion about merging. The client applies
snapshots in the order returned, and task definitions are last-write-wins, so
the freshest snapshot has to land last.

## What it can and can't do

It can keep two phones current whenever either of them opens the app.

It cannot push. Nothing arrives while the app is closed, because that would need
FCM and Play Services, which `AGENTS.md` rules out. "I tick it, she sees it in
two seconds with the app shut" is out of scope by design.

## Costs and limits

Free tier, and this workload is nowhere near any of its limits: two devices
syncing on app open is a handful of requests a day against allowances measured
in the millions. Snapshots are capped at 1 MB each, and each member has exactly
one row, so storage is bounded by household size rather than by history —
completions are windowed to 120 days by the client before they're ever sent.

## Security, honestly

- The sync key is the only credential. Anyone holding it can read and write the
  household list. It lives in the share file, so treat that file like a
  password.
- Task names and completion times are stored in plaintext. Someone with access
  to the Cloudflare account can read them. Encrypting the payload end-to-end
  would fix that and was not done: it needs a crypto dependency, which would
  break the dependency-free constraint that lets this ship as an OTA update.
- No health data reaches here. Spoons never stores sleep data at all, so there
  is none to send.
- Rotating the key: generate a new one on the Household screen and re-share the
  file. The old namespace is orphaned rather than deleted — clear it with
  `npx wrangler d1 execute spoons-sync --remote --command "DELETE FROM snapshots"`
  if you want it gone.
