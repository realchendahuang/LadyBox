## 变更说明

<!-- 请简述本次 PR 的改动内容与背景；关联 Issue 请填写 `Closes #123`。 -->

- Closes #

## 变更类型

- [ ] 问题修复（不引入破坏性变更）
- [ ] 新功能（不引入破坏性变更）
- [ ] 安全与隔离边界加固
- [ ] 性能优化或代码重构
- [ ] 文档与官网更新（`README.md`、`docs/`、`www/`）
- [ ] CI、构建或发布工具链

## 本地验证

<!-- 请注明本机 Apple Silicon macOS 版本、芯片型号以及在本地运行通过的检查项。 -->

- **宿主机环境**：macOS 14/15 · Apple Silicon（`darwin/arm64`）
- [ ] `go test ./...` 与 `go vet ./...`
- [ ] `npm --prefix ui run lint && npm --prefix ui run typecheck && npm --prefix ui run test && npm --prefix ui run build`
- [ ] `npm --prefix desktop-electron test`
- [ ] `npm --prefix www run fmt:check && npm --prefix www run lint && npm --prefix www run check && npm --prefix www run build && node www/scripts/check-site.mjs`（涉及文档或官网改动时）
- [ ] `node scripts/check-repository-files.mjs && node scripts/check-openapi.mjs`

## 安全与隐私自检

- [ ] 代码、测试、截图与日志中不含真实代理订阅、API Key、OAuth Token、Cookie 或本机个人路径（`/Users/...`）
- [ ] 涉及安全边界的改动（代理、`AF_VSOCK`、`virtiofs`、Electron IPC、CSP 等）已补充覆盖失败阻断（Fail-Closed）路径的单元测试
- [ ] 如用户可见行为或默认配置发生变化，已同步更新相关文档（`README.md`、`docs/`、`www/`）
