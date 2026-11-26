#!/usr/bin/env bash
# 零阻塞建唯一索引 uq_messages_conv_seq(问题 01 的运维脚本)。
#
# 背景:messages 是 64 分区(messages_p00..p63)的原生分区表。在父表上直接
#   CREATE UNIQUE INDEX 会逐分区加 SHARE 锁(与 INSERT 冲突),阻塞式建索引。
#   本脚本改为:逐分区 CREATE UNIQUE INDEX CONCURRENTLY(不阻塞读写)→ 在父表
#   ON ONLY 建空壳索引 → 逐分区 ATTACH PARTITION → 校验 65 行全部 indisvalid。
#
# 前置条件(不满足就别跑,见 10-剩余工作清单.md §2.1):
#   1. 已发布"撞 23505 换号重试 + RecoverSeqKey"的代码(问题 02,message.go);
#   2. 存量重复已清洗(0009 迁移里的 UPDATE,或已确认无重复);
#   3. 建完后清 Redis conv:seq:* 键,避免首条消息多撞一次 23505(可自愈)。
#
# 硬约束:CONCURRENTLY 不能在事务块里跑。本脚本每条 SQL 用 psql -c 单发(自动
#   提交),绝不包 BEGIN/COMMIT;若执行到一半失败,已建好的分区索引仍在(且 valid),
#   重跑前先检查/清理残留,避免重复建。
#
# 用法:
#   bash add_uq_messages_conv_seq.sh            # 真实执行
#   bash add_uq_messages_conv_seq.sh --dry-run  # 只打印将执行的 SQL,不连库
#   环境变量:PGDATABASE(默认 our_chat)、PGUSER(默认 postgres)、PGHOST/PGPORT/PGPASSWORD
set -euo pipefail

PGDATABASE="${PGDATABASE:-our_chat}"
PGUSER="${PGUSER:-postgres}"
PARENT="${PARENT:-messages}"
IDX="${IDX:-uq_messages_conv_seq}"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

PSQL_ARGS=(-v ON_ERROR_STOP=1 -X -q -d "$PGDATABASE" -U "$PGUSER")

run() {
  # run <sql>:dry-run 打印;否则单条执行(autocommit,CONCURRENTLY 要求)
  if [[ $DRY_RUN -eq 1 ]]; then
    echo "$1"
    return 0
  fi
  psql "${PSQL_ARGS[@]}" -c "$1" >/dev/null
}

die() { echo "✗ $*" >&2; exit 1; }

# 0) 前置检查:父索引已存在且 valid 时,除非 --force,否则退出
if [[ $DRY_RUN -eq 0 ]]; then
  existing=$(psql "${PSQL_ARGS[@]}" -tAc \
    "SELECT indisvalid FROM pg_index WHERE indexrelid::regclass::text = '$IDX'" 2>/dev/null || true)
  if [[ "$existing" == "t" && "${FORCE:-0}" != "1" ]]; then
    die "父索引 $IDX 已存在且 valid。若确认要重跑,设 FORCE=1(会先 DROP,危险)。"
  fi
  if [[ "$existing" == "t" && "${FORCE:-1}" == "1" ]]; then
    run "DROP INDEX CONCURRENTLY IF EXISTS $IDX;"
  fi
fi

# 1) 取分区清单(按名排序,确保 00..63)
echo "▶ 发现分区(父表 $PARENT):"
if [[ $DRY_RUN -eq 0 ]]; then
  mapfile -t PARTS < <(psql "${PSQL_ARGS[@]}" -tAc \
    "SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid JOIN pg_class p ON p.oid=i.inhparent WHERE p.relname='$PARENT' ORDER BY c.relname")
else
  # dry-run 不连库:按迁移文件 0007 的命名枚举 64 个分区
  PARTS=()
  for i in $(seq -w 0 63); do PARTS+=("messages_p$i"); done
fi
printf '  %s\n' "${PARTS[@]}"
[[ ${#PARTS[@]} -gt 0 ]] || die "未发现分区,确认父表名 $PARENT 与库 $PGDATABASE"

# 2) 逐分区 CONCURRENTLY 建唯一索引(每段一条,不包事务)
echo "▶ 步骤 1/3:逐分区 CREATE UNIQUE INDEX CONCURRENTLY"
for p in "${PARTS[@]}"; do
  suffix="${p#"$PARENT"_}"
  run "CREATE UNIQUE INDEX CONCURRENTLY ${IDX}_${suffix} ON ${p} (conversation_id, seq);"
done

# 3) 父表 ON ONLY 建空壳索引
echo "▶ 步骤 2/3:父表空壳索引 ON ONLY"
run "CREATE UNIQUE INDEX ${IDX} ON ONLY ${PARENT} (conversation_id, seq);"

# 4) 逐分区 ATTACH
echo "▶ 步骤 3/3:ATTACH PARTITION"
for p in "${PARTS[@]}"; do
  suffix="${p#"$PARENT"_}"
  run "ALTER INDEX ${IDX} ATTACH PARTITION ${IDX}_${suffix};"
done

# 5) 校验:父 + 64 分区 = 65 行,全部 indisvalid
if [[ $DRY_RUN -eq 0 ]]; then
  echo "▶ 校验 65 行 indisvalid..."
  invalid=$(psql "${PSQL_ARGS[@]}" -tAc \
    "SELECT count(*) FROM pg_index WHERE indexrelid::regclass::text LIKE '$IDX%' AND NOT indisvalid")
  total=$(psql "${PSQL_ARGS[@]}" -tAc \
    "SELECT count(*) FROM pg_index WHERE indexrelid::regclass::text LIKE '$IDX%'")
  echo "  索引行数=$total(期望 65)  无效=$invalid(期望 0)"
  [[ "$invalid" == "0" ]] || die "存在 INVALID 索引,见上;排查分区残留后重跑。"
  [[ "$total" == "65" ]] || echo "⚠ 索引行数 != 65,请确认分区数是否仍为 64(分区数变了要改脚本枚举)。"
else
  echo "  (dry-run:跳过校验)"
fi

echo "✓ 完成。记得清 Redis conv:seq:* 键,并公告客户端全量同步一次(seq 可能被重排过)。"
