package main

import "fmt"

func runIsolateProfile(_ string, _ []string) int {
	return fail(fmt.Errorf("isolate-profile 多 VM 独立隔离舱当前已停用（避免与单主代理核心冲突）。请直接使用工作台内的「单 VM 多账号隔离」（每账号独立 Chromium Profile、独立命名空间与可选专属出口节点绑定）。"))
}
