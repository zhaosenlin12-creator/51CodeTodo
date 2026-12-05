#!/bin/sh
# FreeportHub 团队数据备份：打包 data/board.json（和 audit.log）并清理过期备份
# 用法：./backup-board.sh [源目录] [备份目录] [保留天数]
set -e

SRC_DIR=${1:-/www/wwwroot/freeport.codebn.cn}
DST_DIR=${2:-/www/backup/freeporthub}
KEEP_DAYS=${3:-14}

mkdir -p "$DST_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)

if [ -f "$SRC_DIR/data/board.json" ]; then
  if [ -f "$SRC_DIR/data/audit.log" ]; then
    tar czf "$DST_DIR/board-$STAMP.tar.gz" -C "$SRC_DIR" data/board.json data/audit.log
  else
    tar czf "$DST_DIR/board-$STAMP.tar.gz" -C "$SRC_DIR" data/board.json
  fi
  echo "backup ok: $DST_DIR/board-$STAMP.tar.gz"
else
  echo "skip: $SRC_DIR/data/board.json not found"
fi

find "$DST_DIR" -name 'board-*.tar.gz' -mtime +"$KEEP_DAYS" -delete
echo "kept (last 5):"
ls -1t "$DST_DIR"/board-*.tar.gz 2>/dev/null | head -5 || true
