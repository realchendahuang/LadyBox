package diagnostics

import (
	"encoding/json"
	"slices"
	"strings"
)

// GuestRunner uses the same redaction expressions as the host, before journald
// receives service output. stdin and systemd notify sockets remain inherited.
func GuestRunner() string {
	rules := make([][2]string, 0, len(patterns))
	for _, p := range patterns {
		rules = append(rules, [2]string{p.re.String(), strings.ReplaceAll(p.replacement, "${1}", `\g<1>`)})
	}
	safeExts := make([]string, 0, len(safeDiagnosticExtensions))
	for ext := range safeDiagnosticExtensions {
		safeExts = append(safeExts, ext)
	}
	slices.Sort(safeExts)
	b, _ := json.Marshal(rules)
	extJSON, _ := json.Marshal(safeExts)
	return "#!/usr/bin/python3\n" + `import json, os, re, signal, subprocess, sys
rules = [(re.compile(pattern), replacement) for pattern, replacement in json.loads(` + string(mustJSON(string(b))) + `)]
bare_host_re = re.compile(` + string(mustJSON(bareHostPattern.String())) + `)
safe_exts = set(json.loads(` + string(mustJSON(string(extJSON))) + `))
new_log_line_re = re.compile(` + string(mustJSON(newLogLinePattern.String())) + `)
MAX_PRIVATE_KEY_LINES = 64
def replace_bare_host(match):
    token = match.group(0)
    if ':' in token or token.endswith('.') or token.count('.') != 1:
        return '[host]'
    dot = token.find('.')
    if dot <= 0 or dot >= len(token) - 1:
        return '[host]'
    prefix = token[:dot]
    suffix = token[dot+1:]
    if suffix.lower() in safe_exts:
        return token
    if suffix.lower() == 'utf':
        if prefix in ('C', 'POSIX') or re.fullmatch(r'[a-z]{2,3}(?:_[A-Z]{2})?', prefix):
            return token
    if len(suffix) >= 4 and 'A' <= suffix[0] <= 'Z':
        if all(('a' <= c <= 'z' or '0' <= c <= '9' or c == '_') for c in prefix):
            tail = suffix[1:]
            if any('A' <= c <= 'Z' for c in tail) and any('a' <= c <= 'z' for c in tail):
                return token
    return '[host]'
child = subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
stopped_signal = 0
def stop(sig, _frame):
    global stopped_signal
    stopped_signal = sig
    try:
        child.send_signal(sig)
    except ProcessLookupError:
        pass
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, stop)
private_key = False
private_key_lines = 0
while True:
    data = child.stdout.readline(24577)
    if not data:
        break
    if len(data) > 24576:
        while data and not data.endswith(b'\n'):
            data = child.stdout.readline(24577)
        print('[oversized output line omitted]', flush=True)
        continue
    line = data.decode('utf-8', 'replace')
    if private_key:
        if '-----END ' in line:
            private_key = False
            private_key_lines = 0
            continue
        if private_key_lines >= MAX_PRIVATE_KEY_LINES or (new_log_line_re.match(line) and '-----BEGIN ' not in line):
            private_key = False
            private_key_lines = 0
        else:
            private_key_lines += 1
            continue
    if '-----BEGIN ' in line:
        if '-----END ' not in line:
            private_key = True
            private_key_lines = 1
            continue
    for pattern, replacement in rules:
        line = pattern.sub(lambda match: match.expand(replacement), line)
    line = bare_host_re.sub(replace_bare_host, line)
    print(line.rstrip(), flush=True)
code = child.wait()
if stopped_signal and code in (-stopped_signal, 128 + stopped_signal):
    code = 0
sys.exit(code if code >= 0 else 128-code)
`
}
func mustJSON(v string) []byte { b, _ := json.Marshal(v); return b }
