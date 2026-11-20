package openapi

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"time"
)

// Schema models a JSON Schema Draft 2020-12 / OpenAPI 3.1.0 schema node.
type Schema struct {
	Ref                  string             `json:"$ref,omitempty"`
	Type                 any                `json:"type,omitempty"`
	Format               string             `json:"format,omitempty"`
	Description          string             `json:"description,omitempty"`
	Enum                 []any              `json:"enum,omitempty"`
	Properties           map[string]*Schema `json:"properties,omitempty"`
	Required             []string           `json:"required,omitempty"`
	Items                *Schema            `json:"items,omitempty"`
	AdditionalProperties any                `json:"additionalProperties,omitempty"`
	OneOf                []*Schema          `json:"oneOf,omitempty"`
}

type schemaMode int

const (
	modeResponse schemaMode = iota
	modeRequest
)

type schemaBuilder struct {
	schemas map[string]*Schema
	byType  map[typeKey]string
	active  map[typeKey]bool
}

type typeKey struct {
	t    reflect.Type
	mode schemaMode
}

func newSchemaBuilder() *schemaBuilder {
	return &schemaBuilder{
		schemas: make(map[string]*Schema),
		byType:  make(map[typeKey]string),
		active:  make(map[typeKey]bool),
	}
}

var (
	timeType       = reflect.TypeOf(time.Time{})
	rawMessageType = reflect.TypeOf(json.RawMessage{})
)

func (b *schemaBuilder) build(t reflect.Type, mode schemaMode) *Schema {
	if t == nil {
		return &Schema{}
	}
	if t.Kind() == reflect.Pointer {
		inner := b.build(t.Elem(), mode)
		return makeNullable(inner)
	}
	if t == rawMessageType {
		return &Schema{}
	}
	if t == timeType {
		return &Schema{Type: "string", Format: "date-time"}
	}
	if t.Kind() == reflect.Slice && t.Elem().Kind() == reflect.Uint8 {
		return &Schema{Type: "string", Format: "byte"}
	}

	switch t.Kind() {
	case reflect.Bool:
		return &Schema{Type: "boolean"}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return &Schema{Type: "integer"}
	case reflect.Float32, reflect.Float64:
		return &Schema{Type: "number"}
	case reflect.String:
		return &Schema{Type: "string"}
	case reflect.Interface:
		return &Schema{}
	case reflect.Slice, reflect.Array:
		return &Schema{Type: "array", Items: b.build(t.Elem(), mode)}
	case reflect.Map:
		return &Schema{Type: "object", AdditionalProperties: b.build(t.Elem(), mode)}
	case reflect.Struct:
		return b.buildStruct(t, mode)
	default:
		return &Schema{Type: "string"}
	}
}

func (b *schemaBuilder) buildStruct(t reflect.Type, mode schemaMode) *Schema {
	if t.Name() == "" {
		return b.buildStructObject(t, mode)
	}
	key := typeKey{t: t, mode: mode}
	if name, ok := b.byType[key]; ok {
		return &Schema{Ref: "#/components/schemas/" + name}
	}
	if b.active[key] {
		// Recursive struct reference before completion: reserve canonical name.
		name := b.reserveName(t, mode)
		b.byType[key] = name
		return &Schema{Ref: "#/components/schemas/" + name}
	}
	b.active[key] = true
	defer delete(b.active, key)

	obj := b.buildStructObject(t, mode)

	// If response and request produce identical schemas for the same Go type,
	// share the clean canonical component name (e.g. "Settings" rather than duplicating).
	if mode == modeRequest {
		respKey := typeKey{t: t, mode: modeResponse}
		if respName, ok := b.byType[respKey]; ok && schemasEqual(b.schemas[respName], obj) {
			b.byType[key] = respName
			return &Schema{Ref: "#/components/schemas/" + respName}
		}
	} else {
		reqKey := typeKey{t: t, mode: modeRequest}
		if reqName, ok := b.byType[reqKey]; ok && schemasEqual(b.schemas[reqName], obj) {
			b.byType[key] = reqName
			return &Schema{Ref: "#/components/schemas/" + reqName}
		}
	}

	name := b.reserveName(t, mode)
	b.byType[key] = name
	b.schemas[name] = obj
	return &Schema{Ref: "#/components/schemas/" + name}
}

func (b *schemaBuilder) reserveName(t reflect.Type, mode schemaMode) string {
	base := cleanTypeName(t.Name())
	if base == "" {
		base = "Object"
	}
	candidate := base
	if mode == modeRequest {
		if existing, exists := b.schemas[candidate]; exists {
			_ = existing
			candidate = base + "Request"
		}
	}
	if _, exists := b.schemas[candidate]; !exists {
		return candidate
	}
	// Disambiguate using last package segment if two packages define the same struct name.
	if pkg := t.PkgPath(); pkg != "" {
		parts := strings.Split(pkg, "/")
		prefix := titleFirst(cleanTypeName(parts[len(parts)-1]))
		if prefix != "" {
			alt := prefix + candidate
			if _, exists := b.schemas[alt]; !exists {
				return alt
			}
		}
	}
	for i := 2; ; i++ {
		alt := fmt.Sprintf("%s%d", candidate, i)
		if _, exists := b.schemas[alt]; !exists {
			return alt
		}
	}
}

func (b *schemaBuilder) buildStructObject(t reflect.Type, mode schemaMode) *Schema {
	props := make(map[string]*Schema)
	var required []string
	seenReq := make(map[string]bool)

	var collect func(rt reflect.Type)
	collect = func(rt reflect.Type) {
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			if f.PkgPath != "" {
				continue
			}
			jsonTag := f.Tag.Get("json")
			if jsonTag == "-" {
				continue
			}
			if f.Anonymous && (jsonTag == "" || strings.HasPrefix(jsonTag, ",")) {
				ft := f.Type
				for ft.Kind() == reflect.Pointer {
					ft = ft.Elem()
				}
				if ft.Kind() == reflect.Struct {
					collect(ft)
					continue
				}
			}
			name, opts := parseTagName(jsonTag)
			if name == "" {
				name = f.Name
			}
			propSchema := b.build(f.Type, mode)
			applyFieldMetadata(propSchema, f)
			props[name] = propSchema

			req := fieldRequired(f, opts, mode)
			if req && !seenReq[name] {
				seenReq[name] = true
				required = append(required, name)
			}
		}
	}
	collect(t)

	return &Schema{
		Type:                 "object",
		Properties:           props,
		Required:             required,
		AdditionalProperties: false,
	}
}

func fieldRequired(f reflect.StructField, jsonOpts []string, mode schemaMode) bool {
	openapiTag := f.Tag.Get("openapi")
	for _, opt := range strings.Split(openapiTag, ",") {
		switch strings.TrimSpace(opt) {
		case "required":
			return true
		case "optional":
			return false
		}
	}
	bindingTag := f.Tag.Get("binding")
	for _, opt := range strings.Split(bindingTag, ",") {
		if strings.TrimSpace(opt) == "required" {
			return true
		}
	}
	if mode == modeRequest {
		return false
	}
	if f.Type.Kind() == reflect.Pointer {
		return false
	}
	for _, opt := range jsonOpts {
		if opt == "omitempty" || opt == "omitzero" {
			return false
		}
	}
	return true
}

func applyFieldMetadata(s *Schema, f reflect.StructField) {
	if desc := f.Tag.Get("description"); desc != "" {
		s.Description = desc
	}
	if format := f.Tag.Get("format"); format != "" && s.Ref == "" {
		s.Format = format
	}
	if enumTag := f.Tag.Get("enum"); enumTag != "" && s.Ref == "" {
		parts := strings.Split(enumTag, ",")
		vals := make([]any, 0, len(parts))
		for _, p := range parts {
			vals = append(vals, strings.TrimSpace(p))
		}
		s.Enum = vals
	}
}

func makeNullable(inner *Schema) *Schema {
	if inner == nil {
		return &Schema{Type: "null"}
	}
	if inner.Ref != "" || len(inner.OneOf) > 0 {
		return &Schema{OneOf: []*Schema{inner, {Type: "null"}}}
	}
	if str, ok := inner.Type.(string); ok && str != "" {
		cp := *inner
		cp.Type = []string{str, "null"}
		return &cp
	}
	return &Schema{OneOf: []*Schema{inner, {Type: "null"}}}
}

func parseTagName(tag string) (string, []string) {
	if tag == "" {
		return "", nil
	}
	parts := strings.Split(tag, ",")
	return parts[0], parts[1:]
}

func cleanTypeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func titleFirst(s string) string {
	if s == "" {
		return ""
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

func schemasEqual(a, b *Schema) bool {
	if a == nil || b == nil {
		return a == b
	}
	ba, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	return errA == nil && errB == nil && string(ba) == string(bb)
}
