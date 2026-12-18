#!/bin/bash
# PostgreSQL 官方镜像只在数据卷为空的首次启动时运行本脚本。
# 有 /restore/thingsboard.dump（pg_dump -Fc 格式，例如 backup.ps1 生成的）就恢复它；没有就跳过。
set -euo pipefail
dump=/restore/thingsboard.dump
if [ -f "$dump" ]; then
  echo "Restoring ThingsBoard database from $dump"
  pg_restore --no-owner --role="$POSTGRES_USER" --exit-on-error \
    -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$dump"
  echo "Restore finished"
else
  echo "No $dump, starting with an empty database"
fi
