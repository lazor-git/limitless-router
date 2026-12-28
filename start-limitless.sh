#!/data/data/com.termux/files/usr/bin/sh
# Start LimitlessRouter (OpenCode anonymous free-tier proxy) if not running.
if curl -s -m 2 http://127.0.0.1:18080/health >/dev/null 2>&1; then
  echo "LimitlessRouter already running (http://127.0.0.1:18080)"
  exit 0
fi
nohup env BUN_BE_BUN=1 /root/.opencode/bin/opencode /root/.config/opencode/limitless-router.js >/tmp/opencode/limitless-router.out 2>&1 &
sleep 1
echo "LimitlessRouter started on http://127.0.0.1:18080"
