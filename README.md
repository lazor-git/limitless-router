# LimitlessRouter

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/lazor-git/limitless-router)](https://github.com/lazor-git/limitless-router/commits)
![Runtime](https://img.shields.io/badge/runtime-Bun%20via%20opencode-black)
![Egress](https://img.shields.io/badge/egress-Cloudflare%20WARP%20MASQUE-blue)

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

## Tutorial: wire it into OpenCode

### 1. Start the router

```sh
bash start-limitless.sh   # health-checks :18080, starts the router if down
curl -s http://127.0.0.1:18080/health          # expect: ok
curl -s http://127.0.0.1:18080/v1/models | head -c 300
```

`start-limitless.sh` hardcodes this box's paths
(`/root/.config/opencode/limitless-router.js`,
`/root/.opencode/bin/opencode`); adjust them to where you installed
things, or run the router directly:

```sh
BUN_BE_BUN=1 /root/.opencode/bin/opencode limitless-router.js
```

Restart the router after every reboot by re-running the start script.

### 2. Merge the provider config

The shipped `opencode.json` contains only the `limitless` provider
entry. Merge `providers.limitless` into your own
`~/.config/opencode/opencode.json` without clobbering your other
settings:

```sh
python3 - <<'EOF'
import json, pathlib
mine = pathlib.Path.home() / ".config/opencode/opencode.json"
cfg = json.loads(mine.read_text()) if mine.exists() else {}
ship = json.load(open("opencode.json"))  # this repo's shipped config
cfg.setdefault("providers", {})["limitless"] = ship["providers"]["limitless"]
mine.parent.mkdir(parents=True, exist_ok=True)
mine.write_text(json.dumps(cfg, indent=2) + "\n")
print("merged limitless provider into", mine)
EOF
python3 -m json.tool ~/.config/opencode/opencode.json > /dev/null && echo "config valid"
```

### 3. Restart OpenCode and pick a model

Start a fresh OpenCode session (config is loaded at startup), then
either use the model picker and choose a `Limitless: ...` entry, or
from the CLI:

```sh
opencode run -m limitless/limitless-deepseek "Reply with the single word: pong"
# variants work too, e.g.:
opencode run -m limitless/limitless-deepseek#high "hello"
```

### 4. When it refuses anyway

The router retries and rotates exits in the background (see log:
`tail -f /tmp/opencode/limitless-router.log`). If a request still
fails after the 30-minute deadline, the free pool was exhausted
across every exit tried; wait a few minutes and retry. `GET
/debug/warp-rotate` forces a fresh WARP exit without spending chat
quota (`curl http://127.0.0.1:18080/debug/warp-rotate`).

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

## Disclaimer

LimitlessRouter is an independent personal/research project. It is not
affiliated with, endorsed by, or sponsored by OpenCode, SST, Cloudflare,
or any upstream model provider. It interacts with a public anonymous API
through that API's public-facing interface and standard client behavior.

Provided strictly "as is", without warranty of any kind. The maintainers
assume no liability for any consequences of its use. You are solely
responsible for ensuring your use complies with the upstream services'
applicable terms of service and with all laws and regulations that apply
to you. Resale, redistribution of upstream access, or use at a scale that
degrades the service for other users is neither intended nor authorized.
Upstream endpoints, limits, and policies may change or be revoked at any
time, and this software may stop working without notice.
