## Summary

<!-- Describe what this PR changes and why. Link related issues with `Closes #123`. -->

- Closes #

## Change Type

- [ ] Bug fix (non-breaking change fixing an issue)
- [ ] New feature (non-breaking change adding functionality)
- [ ] Security / isolation hardening
- [ ] Performance / refactoring
- [ ] Documentation / website (`README*.md`, `docs/`, `www/`)
- [ ] CI / build / release tooling

## Verification

<!-- Note your Apple Silicon macOS version, chip, and the checks you ran locally. -->

- **Host environment**: macOS 14/15 · Apple M-series (`darwin/arm64`)
- [ ] `go test ./...` & `go vet ./...`
- [ ] `npm --prefix ui run lint && npm --prefix ui run typecheck && npm --prefix ui run test && npm --prefix ui run build`
- [ ] `npm --prefix desktop-electron test`
- [ ] `npm --prefix www run lint && npm --prefix www run typecheck && npm --prefix www run build && node www/scripts/check-site.mjs` (if docs/website changed)
- [ ] `node scripts/check-repository-files.mjs && node scripts/check-openapi.mjs`

## Security & Privacy Checklist

- [ ] No real proxy subscriptions, API keys, OAuth tokens, cookies, or personal local paths (`/Users/...`) included in code, tests, screenshots, or logs
- [ ] Any security-boundary change (proxy, `AF_VSOCK`, `virtiofs`, Electron IPC, CSP) has targeted unit tests covering failure / fail-closed paths
- [ ] User-facing docs (`README*.md`, `docs/`, `www/`) updated if behavior or defaults changed
