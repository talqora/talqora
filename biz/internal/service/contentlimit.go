package service

import "sync/atomic"

// contentlimit.go:正文业务上限(问题 03)。
// 帧级物理上限只有 1 MB(gateway SetReadLimit / biz MaxRecvMsgSize),业务再收紧,
// 否则组提交(方向 E)的 64 条批会凑成 64 MB 毒丸批,整批失败引发全客户端重发。

// msgContentMaxBytes 正文业务上限(字节,0=未启用);由 main 装配。
var msgContentMaxBytes atomic.Int64

// SetMsgContentMaxBytes 装配正文长度上限(max<=0 表示禁用)。
func SetMsgContentMaxBytes(max int) {
	msgContentMaxBytes.Store(int64(max))
}

// ContentTooLarge 正文是否超过业务上限。禁用(<=0)时恒 false(fail-open)。
func ContentTooLarge(content string) bool {
	max := msgContentMaxBytes.Load()
	return max > 0 && int64(len(content)) > max
}
