// Package diagnostics owns Cage's local, bounded diagnostic record. Never pass
// terminal traffic, user files, request bodies or credential objects to it.
package diagnostics

import (
	"regexp"
	"strings"
)

const ipv4Address = `(?:[0-9]{1,3}\.){3}[0-9]{1,3}`

// Require either eight groups, an embedded IPv4 tail, or "::". Matching any
// colon-separated hex would also erase timestamps and their diagnostic value.
const ipv6Address = `(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){6}` + ipv4Address + `|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::[0-9a-f:.]*)`

var patterns = []struct {
	re          *regexp.Regexp
	replacement string
}{
	{regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`), ""},
	{regexp.MustCompile(`(?im)((?:^|[\s{,])["']?(?:cookie|set-cookie|authorization|proxy-authorization)["']?\s*[:=]\s*)(?:\[redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)`), "${1}[redacted]"},
	{regexp.MustCompile(`(?is)-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----.*?(?:-----END [^-]+-----|$)`), "[redacted key]"},
	{regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s<>"'` + "`" + `]+`), "[url]"},
	{regexp.MustCompile(`(?i)\b(?:Bearer|Basic)\s+[a-z0-9._~+/=-]+`), "[redacted authorization]"},
	{regexp.MustCompile(`(?i)(["']?(?:password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|secret|client[_-]?secret|authorization|proxy-authorization|cookie|set-cookie|auth|credential|subscription[_-]?url|private[_-]?key|preshared[_-]?key|psk|short[_-]?id|public[_-]?key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)`), "${1}[redacted]"},
	{regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b`), "[redacted token]"},
	// Imported proxy names are replaced with 24-character node IDs at runtime.
	{regexp.MustCompile(`\b(?:[a-fA-F0-9]{24,}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})\b`), "[redacted id]"},
	{regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`), "[email]"},
	// Quoted paths may contain arbitrary spaces.
	{regexp.MustCompile(`(?i)"[a-z]:[\\/][^"\r\n<>]+"`), `"[home path]"`},
	{regexp.MustCompile(`(?i)'[a-z]:[\\/][^'\r\n<>]+'`), `'[home path]'`},
	{regexp.MustCompile(`(?i)"/(?:Users|home|Volumes|mnt|media|private|tmp|var|opt|Applications|usr|etc|run)/[^"\r\n<>]+"`), `"[home path]"`},
	{regexp.MustCompile(`(?i)'/(?:Users|home|Volumes|mnt|media|private|tmp|var|opt|Applications|usr|etc|run)/[^'\r\n<>]+'`), `'[home path]'`},
	// Unquoted paths allow space-containing intermediate directories (anchored by a slash/backslash)
	// and a trailing space-containing filename with extension, without swallowing subsequent prose.
	{regexp.MustCompile(`(?i)[a-z]:[\\/][^\s"'<>:,;)\]]+(?:[ ]+[^\s"'<>:,;)\]/\\@\[\]]+[\\/][^\s"'<>:,;)\]]+)*(?:[ ]+[^\s"'<>:,;)\]/\\@\[\].]+\.[A-Za-z0-9]{1,8})?`), "[home path]"},
	{regexp.MustCompile(`(?i)/(?:Users|home|Volumes|mnt|media|private|tmp|var|opt|Applications|usr|etc|run)/[^\s"'<>:,;)\]]+(?:[ ]+[^\s"'<>:,;)\]/\\@\[\]]+/[^\s"'<>:,;)\]]+)*(?:[ ]+[^\s"'<>:,;)\]/\\@\[\].]+\.[A-Za-z0-9]{1,8})?`), "[home path]"},
	// IPv6 must precede IPv4 so mapped addresses are removed as a whole. These
	// expressions also run in GuestRunner's Python re engine.
	{regexp.MustCompile(`(?i)(^|[^a-z0-9_])(?:\[` + ipv6Address + `(?:%[a-z0-9_.-]+)?\](?::[0-9]+)?|` + ipv6Address + `(?:%[a-z0-9_.-]+)?)`), "${1}[ip]"},
	{regexp.MustCompile(`\b` + ipv4Address + `\b(?::[0-9]+)?`), "[ip]"},
	// Older logs already contain masked IPs with their original ports attached.
	{regexp.MustCompile(`\[ip\]:[0-9]+`), "[ip]"},
}

// Core errors contain bare endpoints as well as URLs. Remove hostnames and
// optional ports while preserving common filenames and Go/code symbols.
var bareHostPattern = regexp.MustCompile(`(?i)\b(?:[a-z0-9_][a-z0-9_-]*\.)+(?:xn--[a-z0-9-]+|[a-z]{2,})\b\.?(?::[0-9]+)?`)

// Safe filename extensions preserved ONLY for 2-segment tokens without ports.
// High-frequency real TLDs (.app, .sh, .rs, .so, .md, .py, .cs, .rb) are
// deliberately excluded so proxy/service domains are never leaked unredacted.
var safeDiagnosticExtensions = map[string]struct{}{
	"json": {}, "jsonl": {}, "yaml": {}, "yml": {}, "toml": {}, "ini": {}, "conf": {}, "cfg": {},
	"go": {}, "ts": {}, "tsx": {}, "js": {}, "mjs": {}, "cjs": {}, "swift": {},
	"txt": {}, "log": {}, "css": {}, "html": {}, "xml": {}, "svg": {}, "png": {}, "webp": {}, "ico": {}, "jpg": {}, "jpeg": {},
	"sock": {}, "pid": {}, "lock": {}, "db": {}, "sqlite": {}, "zip": {}, "tar": {}, "gz": {}, "dmg": {}, "deb": {}, "exe": {}, "msi": {}, "plist": {}, "dylib": {},
}

func isPreservedDiagnosticToken(token string) bool {
	if strings.Contains(token, ":") || strings.HasSuffix(token, ".") {
		return false
	}
	if strings.Count(token, ".") != 1 {
		return false
	}
	dot := strings.IndexByte(token, '.')
	if dot <= 0 || dot >= len(token)-1 {
		return false
	}
	prefix := token[:dot]
	suffix := token[dot+1:]
	if _, safeExt := safeDiagnosticExtensions[strings.ToLower(suffix)]; safeExt {
		return true
	}
	// Preserve 2-segment Go/code exported identifiers like os.ErrNotExist or
	// context.DeadlineExceeded: lowercase package prefix (no hyphens) and
	// PascalCase/CamelCase identifier with at least one internal uppercase letter.
	if len(suffix) >= 4 && suffix[0] >= 'A' && suffix[0] <= 'Z' {
		prefixValid := true
		for i := 0; i < len(prefix); i++ {
			c := prefix[i]
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
				prefixValid = false
				break
			}
		}
		if prefixValid {
			hasInnerUpper := false
			hasLower := false
			for i := 1; i < len(suffix); i++ {
				c := suffix[i]
				if c >= 'A' && c <= 'Z' {
					hasInnerUpper = true
				} else if c >= 'a' && c <= 'z' {
					hasLower = true
				}
			}
			if hasInnerUpper && hasLower {
				return true
			}
		}
	}
	return false
}

func Redact(s string) string {
	for _, p := range patterns {
		s = p.re.ReplaceAllString(s, p.replacement)
	}
	s = bareHostPattern.ReplaceAllStringFunc(s, func(match string) string {
		if isPreservedDiagnosticToken(match) {
			return match
		}
		return "[host]"
	})
	return strings.ToValidUTF8(s, "�")
}
