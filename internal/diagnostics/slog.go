package diagnostics

import (
	"context"
	"fmt"
	"log/slog"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
)

// sensitiveAttrKeys lists normalized exact attribute keys whose values must
// always be replaced with "[redacted]".
var sensitiveAttrKeys = map[string]struct{}{
	"auth":                {},
	"auth_header":         {},
	"auth_token":          {},
	"authorization":       {},
	"apikey":              {},
	"api_key":             {},
	"access_key":          {},
	"access_token":        {},
	"bearer":              {},
	"cf_clearance":        {},
	"client_secret":       {},
	"cookie":              {},
	"cookies":             {},
	"credential":          {},
	"credentials":         {},
	"csrf_token":          {},
	"encryption_key":      {},
	"id_token":            {},
	"jwt":                 {},
	"passwd":              {},
	"password":            {},
	"private_key":         {},
	"proxy_authorization": {},
	"pwd":                 {},
	"refresh_token":       {},
	"secret":              {},
	"secret_key":          {},
	"session_id":          {},
	"session_key":         {},
	"sessionkey":          {},
	"session_token":       {},
	"set_cookie":          {},
	"signing_key":         {},
	"subscription_url":    {},
	"token":               {},
}

// sensitiveAttrSegments lists underscore-delimited key tokens that indicate
// a credential or secret attribute when combined with a prefix/suffix.
var sensitiveAttrSegments = map[string]struct{}{
	"apikey":        {},
	"authorization": {},
	"cookie":        {},
	"cookies":       {},
	"credential":    {},
	"credentials":   {},
	"passwd":        {},
	"password":      {},
	"pwd":           {},
	"secret":        {},
	"secrets":       {},
	"token":         {},
	"tokens":        {},
}

func normalizeAttrKey(key string) string {
	key = strings.ToLower(strings.TrimSpace(key))
	return strings.NewReplacer("-", "_", ".", "_", " ", "_").Replace(key)
}

func isSensitiveAttrKey(key string, kind slog.Kind) bool {
	norm := normalizeAttrKey(key)
	if norm == "" {
		return false
	}
	if _, ok := sensitiveAttrKeys[norm]; ok {
		return true
	}
	if strings.HasSuffix(norm, "_api_key") || strings.HasSuffix(norm, "_private_key") ||
		strings.HasSuffix(norm, "_secret_key") || strings.HasSuffix(norm, "_access_key") {
		return true
	}
	if kind == slog.KindBool {
		return false
	}
	for part := range strings.SplitSeq(norm, "_") {
		if _, ok := sensitiveAttrSegments[part]; ok {
			return true
		}
	}
	return false
}

// RedactAttr is a slog.HandlerOptions.ReplaceAttr function that redacts
// sensitive attribute keys (password, token, secret, cookie, authorization,
// etc.), string values, error values, and *slog.Source paths using Redact.
func RedactAttr(groups []string, a slog.Attr) slog.Attr {
	if a.Equal(slog.Attr{}) {
		return a
	}
	a.Value = a.Value.Resolve()
	if a.Value.Kind() == slog.KindGroup {
		items := a.Value.Group()
		nextGroups := groups
		if a.Key != "" {
			nextGroups = append(slices.Clone(groups), a.Key)
		}
		out := make([]slog.Attr, 0, len(items))
		for _, sub := range items {
			redacted := RedactAttr(nextGroups, sub)
			if !redacted.Equal(slog.Attr{}) {
				out = append(out, redacted)
			}
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(out...)}
	}
	if isSensitiveAttrKey(a.Key, a.Value.Kind()) {
		return slog.String(a.Key, "[redacted]")
	}
	switch a.Value.Kind() {
	case slog.KindString:
		return slog.String(a.Key, Redact(a.Value.String()))
	case slog.KindAny:
		v := a.Value.Any()
		if v == nil {
			return a
		}
		if src, ok := v.(*slog.Source); ok && src != nil {
			return slog.Any(a.Key, &slog.Source{
				Function: Redact(src.Function),
				File:     Redact(src.File),
				Line:     src.Line,
			})
		}
		if err, ok := v.(error); ok {
			return slog.String(a.Key, Redact(err.Error()))
		}
		if s, ok := v.(fmt.Stringer); ok {
			return slog.String(a.Key, Redact(s.String()))
		}
		return slog.String(a.Key, Redact(fmt.Sprintf("%v", v)))
	default:
		return a
	}
}

type slogChainEntry struct {
	group string
	attrs []slog.Attr
}

// SlogHandler is a log/slog.Handler that applies RedactAttr via
// HandlerOptions.ReplaceAttr and writes structured events into a Store.
type SlogHandler struct {
	store       *Store
	source      string
	level       slog.Leveler
	addSource   bool
	replaceAttr func(groups []string, a slog.Attr) slog.Attr
	chain       []slogChainEntry
}

// NewSlogHandler returns a slog.Handler that redacts records through
// diagnostics.Redact and stores them in store (or Default() if store is nil).
// Any custom opts.ReplaceAttr runs before RedactAttr so redaction cannot be bypassed.
func NewSlogHandler(store *Store, opts *slog.HandlerOptions) *SlogHandler {
	var level slog.Leveler = slog.LevelInfo
	var addSource bool
	var userReplace func(groups []string, a slog.Attr) slog.Attr
	if opts != nil {
		if opts.Level != nil {
			level = opts.Level
		}
		addSource = opts.AddSource
		userReplace = opts.ReplaceAttr
	}
	replaceAttr := func(groups []string, a slog.Attr) slog.Attr {
		if userReplace != nil {
			a = userReplace(groups, a)
		}
		return RedactAttr(groups, a)
	}
	return &SlogHandler{
		store:       store,
		source:      "app",
		level:       level,
		addSource:   addSource,
		replaceAttr: replaceAttr,
	}
}

// NewSlogLogger returns a *slog.Logger backed by NewSlogHandler.
func NewSlogLogger(store *Store, opts *slog.HandlerOptions) *slog.Logger {
	return slog.New(NewSlogHandler(store, opts))
}

// SlogHandler returns a slog.Handler writing structured redacted logs into s.
func (s *Store) SlogHandler(opts *slog.HandlerOptions) *SlogHandler {
	return NewSlogHandler(s, opts)
}

// SlogLogger returns a *slog.Logger writing structured redacted logs into s.
func (s *Store) SlogLogger(opts *slog.HandlerOptions) *slog.Logger {
	return NewSlogLogger(s, opts)
}

// WithSource returns a copy of h whose default Event.Source is source.
func (h *SlogHandler) WithSource(source string) *SlogHandler {
	copyH := *h
	copyH.source = source
	return &copyH
}

func (h *SlogHandler) Enabled(_ context.Context, level slog.Level) bool {
	minLevel := slog.LevelInfo
	if h.level != nil {
		minLevel = h.level.Level()
	}
	return level >= minLevel
}

func (h *SlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return h
	}
	copyH := *h
	copyH.chain = append(slices.Clone(h.chain), slogChainEntry{attrs: slices.Clone(attrs)})
	return &copyH
}

func (h *SlogHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	copyH := *h
	copyH.chain = append(slices.Clone(h.chain), slogChainEntry{group: name})
	return &copyH
}

func (h *SlogHandler) Handle(_ context.Context, r slog.Record) error {
	store := h.store
	if store == nil {
		store = Default()
	}
	if store == nil {
		return nil
	}

	source := h.source
	if source == "" {
		source = "app"
	}

	msgAttr := h.replaceAttr(nil, slog.String(slog.MessageKey, r.Message))
	var msg string
	if !msgAttr.Equal(slog.Attr{}) {
		msg = msgAttr.Value.String()
	}
	msg = Redact(msg)

	var parts []string
	if msg != "" {
		parts = append(parts, msg)
	}

	if h.addSource && r.PC != 0 {
		fs := runtime.CallersFrames([]uintptr{r.PC})
		frame, _ := fs.Next()
		if frame.File != "" || frame.Function != "" {
			srcAttr := h.replaceAttr(nil, slog.Any(slog.SourceKey, &slog.Source{
				Function: frame.Function,
				File:     frame.File,
				Line:     frame.Line,
			}))
			if !srcAttr.Equal(slog.Attr{}) {
				parts = append(parts, srcAttr.Key+"="+formatSlogValue(srcAttr.Value))
			}
		}
	}

	var collect func(groups []string, attrs []slog.Attr)
	collect = func(groups []string, attrs []slog.Attr) {
		for _, a := range attrs {
			if a.Equal(slog.Attr{}) {
				continue
			}
			a.Value = a.Value.Resolve()
			if a.Value.Kind() == slog.KindGroup {
				sub := a.Value.Group()
				if len(sub) == 0 {
					continue
				}
				next := groups
				if a.Key != "" {
					next = append(slices.Clone(groups), a.Key)
				}
				collect(next, sub)
				continue
			}
			a = h.replaceAttr(groups, a)
			if a.Equal(slog.Attr{}) {
				continue
			}
			if a.Value.Kind() == slog.KindGroup {
				sub := a.Value.Group()
				if len(sub) == 0 {
					continue
				}
				next := groups
				if a.Key != "" {
					next = append(slices.Clone(groups), a.Key)
				}
				collect(next, sub)
				continue
			}
			if len(groups) == 0 && a.Key == "source" && a.Value.Kind() == slog.KindString {
				if v := strings.TrimSpace(a.Value.String()); v != "" {
					source = v
					continue
				}
			}
			if a.Key == "" {
				continue
			}
			key := a.Key
			if len(groups) > 0 {
				// Use "/" rather than "." because Redact masks dot-separated tokens as [host].
				key = strings.Join(groups, "/") + "/" + a.Key
			}
			parts = append(parts, key+"="+formatSlogValue(a.Value))
		}
	}

	var groups []string
	for _, entry := range h.chain {
		if entry.group != "" {
			groups = append(groups, entry.group)
			continue
		}
		collect(groups, entry.attrs)
	}
	if r.NumAttrs() > 0 {
		recAttrs := make([]slog.Attr, 0, r.NumAttrs())
		r.Attrs(func(a slog.Attr) bool {
			recAttrs = append(recAttrs, a)
			return true
		})
		collect(groups, recAttrs)
	}

	return store.appendEvents([]Event{{
		Level:   slogLevelString(r.Level),
		Source:  source,
		Message: strings.Join(parts, " "),
	}})
}

func slogLevelString(level slog.Level) string {
	switch {
	case level < slog.LevelInfo:
		return "debug"
	case level < slog.LevelWarn:
		return "info"
	case level < slog.LevelError:
		return "warn"
	default:
		return "error"
	}
}

func formatSlogValue(v slog.Value) string {
	switch v.Kind() {
	case slog.KindString:
		return formatLogToken(v.String())
	case slog.KindInt64:
		return strconv.FormatInt(v.Int64(), 10)
	case slog.KindUint64:
		return strconv.FormatUint(v.Uint64(), 10)
	case slog.KindFloat64:
		return strconv.FormatFloat(v.Float64(), 'g', -1, 64)
	case slog.KindBool:
		return strconv.FormatBool(v.Bool())
	case slog.KindDuration:
		return v.Duration().String()
	case slog.KindTime:
		return v.Time().UTC().Format(time.RFC3339Nano)
	case slog.KindAny:
		raw := v.Any()
		if raw == nil {
			return "<nil>"
		}
		if src, ok := raw.(*slog.Source); ok && src != nil {
			return formatLogToken(fmt.Sprintf("%s:%d", src.File, src.Line))
		}
		return formatLogToken(Redact(fmt.Sprintf("%v", raw)))
	default:
		return formatLogToken(Redact(v.String()))
	}
}

func formatLogToken(s string) string {
	if s == "" {
		return `""`
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= ' ' || c == '"' || c == '=' || c == '\\' || c >= 0x7f {
			return strconv.Quote(s)
		}
	}
	return s
}
