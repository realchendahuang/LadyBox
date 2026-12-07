// Package diagnostics owns Cage's local, bounded diagnostic record. Never pass
// terminal traffic, user files, request bodies or credential objects to it.
package diagnostics

import (
	"encoding/json"
	"log/slog"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
)

var (
	secretSourcesMu sync.RWMutex
	secretSources   = map[string][]string{}
	flatSecrets     []string
)

func rebuildFlatSecretsLocked() {
	seen := make(map[string]struct{})
	out := make([]string, 0)
	for _, list := range secretSources {
		for _, raw := range list {
			s := strings.TrimSpace(raw)
			if len(s) < 8 {
				continue
			}
			if _, ok := seen[s]; ok {
				continue
			}
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	// Scrub longest secrets first so prefix substrings cannot leave suffixes behind.
	sort.Slice(out, func(i, j int) bool {
		if len(out[i]) != len(out[j]) {
			return len(out[i]) > len(out[j])
		}
		return out[i] < out[j]
	})
	flatSecrets = out
}

// RegisterSecretSource registers active runtime secrets (e.g. saved custom provider API keys)
// under ownerID so Redact scrubs exact occurrences even when keys do not match standard prefixes.
func RegisterSecretSource(ownerID string, secrets []string) {
	if strings.TrimSpace(ownerID) == "" {
		return
	}
	secretSourcesMu.Lock()
	defer secretSourcesMu.Unlock()
	if len(secrets) == 0 {
		delete(secretSources, ownerID)
	} else {
		cp := make([]string, len(secrets))
		copy(cp, secrets)
		secretSources[ownerID] = cp
	}
	rebuildFlatSecretsLocked()
}

// UnregisterSecretSource removes previously registered secrets for ownerID.
func UnregisterSecretSource(ownerID string) {
	if strings.TrimSpace(ownerID) == "" {
		return
	}
	secretSourcesMu.Lock()
	defer secretSourcesMu.Unlock()
	if _, ok := secretSources[ownerID]; !ok {
		return
	}
	delete(secretSources, ownerID)
	rebuildFlatSecretsLocked()
}

func scrubRegisteredSecrets(s string) string {
	secretSourcesMu.RLock()
	list := flatSecrets
	secretSourcesMu.RUnlock()
	for _, sec := range list {
		if strings.Contains(s, sec) {
			s = strings.ReplaceAll(s, sec, "[redacted token]")
		}
	}
	return s
}

const ipv4Address = `(?:[0-9]{1,3}\.){3}[0-9]{1,3}`

// Require either eight groups, an embedded IPv4 tail, or "::". Matching any
// colon-separated hex would also erase timestamps and their diagnostic value.
const ipv6Address = `(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){6}` + ipv4Address + `|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::[0-9a-f:.]*)`

const (
	// Common sensitive field/header names aligned with slog.go sensitiveAttrKeys.
	// Kept compatible with both Go RE2 and Python re (GuestRunner).
	sensitiveKVFields = `password|passwd|pwd|passphrase|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|session[_-]?id|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|api[_-]?key|apikey|x[_-]api[_-]key|x[_-]goog[_-]api[_-]key|anthropic[_-]api[_-]key|access[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|secret|client[_-]?secret|auth[_-]?header|auth|credential|credentials|subscription[_-]?url|private[_-]?key|preshared[_-]?key|psk|short[_-]?id|public[_-]?key`
)

var patterns = []struct {
	re          *regexp.Regexp
	replacement string
}{
	{regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`), ""},
	{regexp.MustCompile(`(?im)((?:^|[\s{,])["']?(?:cookie|set-cookie|authorization|proxy-authorization)["']?\s*[:=]\s*)(?:\[redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)`), "${1}[redacted]"},
	{regexp.MustCompile(`(?is)-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----.*?(?:-----END [^-]+-----|$)`), "[redacted key]"},
	{regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s<>"'` + "`" + `]+`), "[url]"},
	// Scrub sensitive query parameters even in relative request paths without scheme://.
	{regexp.MustCompile(`(?i)([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|secret|code|state)=)[^&\s"'<>]+`), "${1}[redacted]"},
	{regexp.MustCompile(`(?i)\b(?:Bearer|Basic)\s+[a-z0-9._~+/=-]+`), "[redacted authorization]"},
	{regexp.MustCompile(`(?im)^([ \t]*(?:-\s*)?["']?(?:` + sensitiveKVFields + `)["']?[ \t]*:[ \t]*)[^=:,\r\n{}\[\]"']+$`), "${1}[redacted]"},
	{regexp.MustCompile(`(?i)((?:^|[^A-Za-z0-9_-])["']?(?:` + sensitiveKVFields + `|authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:\[redacted\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)`), "${1}[redacted]"},
	{regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[a-fA-F0-9]{24,}\.[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{35,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b`), "[redacted token]"},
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
	// Autonomous System Numbers reveal carrier/datacenter identity in exported safety reports.
	{regexp.MustCompile(`\bAS[1-9][0-9]{0,9}\b`), "[asn]"},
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

func isLocalePrefix(prefix string) bool {
	if prefix == "C" || prefix == "POSIX" {
		return true
	}
	lang, region, hasRegion := strings.Cut(prefix, "_")
	if len(lang) < 2 || len(lang) > 3 {
		return false
	}
	for i := 0; i < len(lang); i++ {
		if lang[i] < 'a' || lang[i] > 'z' {
			return false
		}
	}
	if !hasRegion {
		return true
	}
	if len(region) != 2 {
		return false
	}
	return region[0] >= 'A' && region[0] <= 'Z' && region[1] >= 'A' && region[1] <= 'Z'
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
	// Preserve POSIX locale tokens such as en_US.UTF-8 / zh_CN.UTF-8 / C.UTF-8
	// whose ".UTF" prefix otherwise matches bareHostPattern before "-8".
	if strings.EqualFold(suffix, "utf") && isLocalePrefix(prefix) {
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
	s = scrubRegisteredSecrets(s)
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

func jsonValueSlogKind(v any) slog.Kind {
	switch x := v.(type) {
	case bool:
		return slog.KindBool
	case float64:
		if !math.IsNaN(x) && !math.IsInf(x, 0) && math.Trunc(x) == x {
			return slog.KindInt64
		}
		return slog.KindFloat64
	case int, int8, int16, int32, int64:
		return slog.KindInt64
	case uint, uint8, uint16, uint32, uint64:
		return slog.KindUint64
	case float32:
		return slog.KindFloat64
	case string:
		return slog.KindString
	default:
		return slog.KindAny
	}
}

func isSafeNumericMetricKey(norm string) bool {
	return strings.HasSuffix(norm, "_count") ||
		strings.HasSuffix(norm, "_total") ||
		strings.HasSuffix(norm, "_limit") ||
		strings.HasSuffix(norm, "_size") ||
		strings.HasSuffix(norm, "_bytes") ||
		strings.HasSuffix(norm, "_ms") ||
		strings.HasPrefix(norm, "max_") ||
		strings.HasPrefix(norm, "total_")
}

func redactJSONValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			kind := jsonValueSlogKind(val)
			sensitive := isSensitiveAttrKey(k, kind)
			if sensitive && (kind == slog.KindInt64 || kind == slog.KindUint64 || kind == slog.KindFloat64) {
				norm := normalizeAttrKey(k)
				_, exact := sensitiveAttrKeys[norm]
				keySuffix := strings.HasSuffix(norm, "_api_key") || strings.HasSuffix(norm, "_private_key") ||
					strings.HasSuffix(norm, "_secret_key") || strings.HasSuffix(norm, "_access_key")
				if !exact && !keySuffix && isSafeNumericMetricKey(norm) {
					sensitive = false
				}
			}
			if sensitive {
				out[k] = "[redacted]"
				continue
			}
			out[k] = redactJSONValue(val)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = redactJSONValue(item)
		}
		return out
	case string:
		return Redact(x)
	default:
		return v
	}
}

// RedactJSON parses raw JSON, redacts sensitive keys and all string values via
// Redact, and returns indented JSON. Non-JSON inputs fall back to plain Redact.
func RedactJSON(raw []byte) []byte {
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return []byte(Redact(string(raw)))
	}
	redacted := redactJSONValue(decoded)
	out, err := json.MarshalIndent(redacted, "", "  ")
	if err != nil {
		return []byte(Redact(string(raw)))
	}
	return append(out, '\n')
}
