#!/bin/bash
# 本地开发服务一键管理：加载 .dev.vars + 启动 Astro dev
# 用法: bash scripts/dev.sh [port]（默认 8788）
PORT="${1:-8788}"
cd "$(dirname "$0")/.." || exit 1
echo "[dev] 清理残留服务..."
pkill -9 -f "astro dev" 2>/dev/null
sleep 1
if [ -f .dev.vars ]; then
  set -a
  . ./.dev.vars
  set +a
fi
echo "[dev] 启动 http://localhost:$PORT"
exec npx astro dev --port "$PORT"
