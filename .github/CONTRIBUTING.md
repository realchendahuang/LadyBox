# 贡献指南 / Contributing to LadyBox

感谢你关注并参与 LadyBox！我们欢迎所有修复缺陷、安全加固、功能改进、性能优化以及文档与官网完善的贡献。参与社区讨论与提交代码前，请先阅读[行为准则](../CODE_OF_CONDUCT.md)。

> **安全漏洞请勿公开提交 Issue 或 PR**：如发现可绕过隔离、泄露凭据或越权访问宿主机的问题，请按 [SECURITY.md](../SECURITY.md) 私下报告。

---

## 环境范围

LadyBox 专精支持 **Apple Silicon macOS（`darwin/arm64`，macOS 14+）** 宿主机，通过 Apple `Virtualization.framework` 运行内置 **Debian 13 ARM64** 隔离环境，并以 **Electron 45** 承载工作台界面与宿主机原生内嵌隔离 Chromium。提交 Issue 或 PR 时，请注明本机 macOS 版本与 Apple Silicon 芯片型号。

---

## 标准贡献流程（Fork & Pull Request）

1. **先确认议题**：提交重大功能或架构变更前，建议先在 [Issues](https://github.com/realchendahuang/LadyBox/issues) 发起讨论，避免重复劳动；小修补（文档错字、明确 Bug、补充单测）可直接提交 PR。
2. **Fork 并拉取最新 `main`**：
   ```bash
   git clone https://github.com/<your-username>/LadyBox.git
   cd LadyBox
   git remote add upstream https://github.com/realchendahuang/LadyBox.git
   git checkout -b feat/your-topic
   ```
3. **保持变更聚焦**：一个 PR 尽量聚焦一件明确的事，遵循既有代码风格与安全边界，不要在提交中混入无关改动、个人配置或未脱敏的诊断日志。
4. **本地运行对应验证**（见下方验证命令）。
5. **推送分支并创建指向 `main` 的 PR**：按 PR 模板填写改动背景、关联 Issue（如 `Closes #123`）、测试环境与验证结果；通过 CI 与维护者审核后合入。

---

## 本地开发环境与构建

源码构建需要：
- **Apple Silicon Mac**（macOS 14+）与 Xcode Command Line Tools（`swiftc`、`codesign`）
- **Go** `1.27+`（与根目录 [go.mod](../go.mod) 一致；默认 `GOTOOLCHAIN=auto` 会按需拉取工具链）
- **Node.js** `24+`（工作台前端 `ui/`、桌面壳 `desktop-electron/`、官网 `www/`）
- **uv**（运行部分前端准备与 Python 契约脚本，见 [uv 安装说明](https://docs.astral.sh/uv/getting-started/installation/)）

### 构建 macOS 桌面应用

```bash
go version
bash scripts/build-app.sh           # 构建 _output/LadyBox.app
bash scripts/build-app.sh --install # 构建、验签并原子安装至 ~/Applications/LadyBox.app
```

---

## 本地验收命令清单

提交 PR 前，请根据你修改的模块运行相应检查：

```bash
# 1. Go 后端与并发竞态
make test-go
go test -race ./internal/cage ./internal/exitpolicy ./internal/guestd ./internal/managedproxy ./internal/vzengine ./internal/workbench/...
go vet ./...

# 2. 工作台前端（ui/）
npm --prefix ui run format
npm --prefix ui run lint
npm --prefix ui run typecheck
npm --prefix ui run test
npm --prefix ui run test:scripts
npm --prefix ui run build

# 3. Electron 桌面壳与宿主隔离浏览器（desktop-electron/）
npm --prefix desktop-electron test

# 4. 官网与文档校验（www/、docs/、README*.md）
npm --prefix www run lint
npm --prefix www run typecheck
npm --prefix www run check
npm --prefix www run build
node www/scripts/check-site.mjs
node --test www/scripts/sync-release.test.mjs www/scripts/ci-scope.test.mjs

# 5. 仓库边界、OpenAPI 与许可证合规
node scripts/check-repository-files.mjs
node scripts/check-version.mjs
node scripts/check-openapi.mjs
bash scripts/licenses --check
```

---

## 隐私与合规提醒

- 源代码、测试用例、日志、截图与附件中**严禁**包含真实代理订阅链接、节点密码、API Key、OAuth Token、Cookie 或宿主机个人路径（`/Users/<name>`）。
- 引入第三方依赖或代码片段时，请注明来源、保留原始许可头，并确保 `bash scripts/licenses --check` 绿灯。
