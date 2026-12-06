package repo

import (
	"context"
	"fmt"

	"github.com/our-chat/biz/internal/db"
)

// Exec 执行写语句(事务外)。
func Exec(ctx context.Context, sql string, args ...any) error {
	_, err := db.PG().Exec(ctx, sql, args...)
	return err
}

// Sprintf 仅用于 repo 内部拼接 SQL 片段(占位符序号),避免各文件重复 import fmt。
func Sprintf(format string, a ...any) string { return fmt.Sprintf(format, a...) }
