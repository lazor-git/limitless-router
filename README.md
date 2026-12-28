# LimitlessRouter

Anonymous OpenCode free-tier proxy that keeps working through per-IP
free-pool refusals (`FreeUsageLimitError`) by rotating egress identity.

It listens on `127.0.0.1:18080` as an OpenAI-compatible endpoint
(`/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/models`)
and forwards to `opencode.ai`'s anonymous free tier (`Bearer public`)
using the Bun runtime's TLS fingerprint — plain curl/OpenSSL and other
TLS stacks are fingerprint-gated with a synthetic 429.

## How it survives the limit

Per request (30-minute deadline by default):

1. Try direct egress. The home-IP free bucket is a refilling token
   bucket, so direct usually succeeds.
2. On a free-pool 429/403, burn the current exit and rotate to a fresh
   Cloudflare WARP identity: `usque register` (MASQUE), start its HTTP
   proxy, probe the exit IP, and skip IPs already burned or unchanged
   (the burned list persists in the WARP state dir). Each attempt also
   gets a fresh shape-valid `ses_` session id (the client's 12-hex time
   prefix is kept, the tail is re-randomized).
3. Every 4th attempt re-checks direct egress. If WARP registration is
   rate-limited, it falls back to waiting and retrying direct.

Tor is deliberately not used for chat: Cloudflare resets large
(~26 KB) request uploads from Tor exits. WARP WireGuard is also
avoided — its UDP handshake is unreachable on networks that block
outbound UDP; MASQUE over TCP/443 works.

`GET /debug/warp-rotate` forces one WARP rotation and reports the exit
IP without spending chat quota.

## Requirements

- The `opencode` binary (runs embedded Bun 1.4.4):
  `BUN_BE_BUN=1 /root/.opencode/bin/opencode limitless-router.js`
- [`usque`](https://github.com/Diniboy1123/usque) for WARP MASQUE
  (default path `/root/.local/bin/usque`)

## Run

```sh
bash start-limitless.sh   # health-checks :18080, starts the router if down
```

`start-limitless.sh` hardcodes this box's paths
(`/root/.config/opencode/limitless-router.js`); adjust to taste.
Restart after reboot by re-running it.

Then point an OpenAI-compatible provider at `http://127.0.0.1:18080/v1`.
The included `opencode.json` carries the matching `limitless` provider
entry (merge its `providers.limitless` into your own config).

## Models are auto-discovered, not hardcoded

The router fetches the live catalog from
`GET https://opencode.ai/inference/openai/v1/models` at startup and
every 15 minutes, filters to zero-cost models, and serves them at
`/v1/models`. Stable short aliases (`limitless-deepseek`,
`limitless-muse`, `limitless-big-pickle`, ...) always resolve to the
same upstream `*-free` models; any newly released free model appears
automatically as `limitless-<upstream id minus -free>` (e.g.
`limitless-jev-1.13`) and resolves by exact, `-free`-suffixed, or
unique-prefix matching — no router edit or restart needed. Add a
config entry (name + limits from the catalog) to make a new alias
selectable in the client.

Caveat: a catalog model bound to a non-chat protocol (currently
`jev-1.13-free`, systemone-only) resolves but the chat endpoint
rejects it with `ModelProtocolUnsupported`; it is left out of the
shipped `opencode.json`.

## Configuration (env)

| Var | Default | Meaning |
|---|---|---|
| `LIMITLESS_PORT` | `18080` | listen port |
| `LIMITLESS_MAX_WAIT_MS` | `1800000` | per-request deadline while rotating |
| `LIMITLESS_WARP_PORT` | `1090` | usque http-proxy port |
| `LIMITLESS_USQUE` | `/root/.local/bin/usque` | usque binary |
| `LIMITLESS_WARP_DIR` | `/tmp/opencode/limitless-warp` | registrations + `burned.json` |

Logs append to `/tmp/opencode/limitless-router.log`.
