#!/usr/bin/env bash
# 插件连接看门狗：插件停在 error 时自动触发一次 /connect。
# 为什么需要：插件里的无限重连要重启 DSH 才生效，而设备可能几小时后才回来。
# 这个看门狗不依赖 DSH 代码版本，立即生效。
set -uo pipefail

BASE="${MI_DSH_URL:-http://127.0.0.1:3080}"
EP="$BASE/dsh-bt-remote-voice"
STATE=$(curl -s --max-time 5 "$EP/state" 2>/dev/null)

if [ -z "$STATE" ]; then
  echo "$(date '+%F %T') DSH 不可达，跳过"
  exit 0
fi

CUR=$(printf '%s' "$STATE" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    print(d.get('state','?'), (d.get('device') or {}).get('profile') or '-')
except Exception:
    print('parse-fail -')
")
STATE_NAME=${CUR%% *}
PROFILE=${CUR##* }

# 只要不在正常工作态（ready / listening / transcribing）就拉起来。
# 注意不能只看 error：手动 disconnect 之后是 idle，设备字段还留着旧值。
case "$STATE_NAME" in
  ready|listening|transcribing) NEED=0 ;;
  *) NEED=1 ;;
esac
if [ "$PROFILE" = "-" ]; then NEED=1; fi

if [ "$NEED" = "1" ]; then
  echo "$(date '+%F %T') state=$CUR -> 触发重连"
  curl -s --max-time 40 -X POST "$EP/connect" -H 'content-type: application/json' -d '{}' >/dev/null 2>&1
  sleep 2
  AFTER=$(curl -s --max-time 5 "$EP/state" 2>/dev/null | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin); print(d.get('state'), (d.get('device') or {}).get('profile') or '-')
except Exception: print('?')
")
  echo "$(date '+%F %T') 重连后 state=$AFTER"
else
  echo "$(date '+%F %T') state=$CUR 正常"
fi
