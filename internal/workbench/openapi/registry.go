package openapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Spec is the top-level OpenAPI 3.1.0 specification document.
type Spec struct {
	OpenAPI    string                `json:"openapi"`
	Info       Info                  `json:"info"`
	Paths      map[string]*PathItem  `json:"paths"`
	Components Components            `json:"components"`
}

// Info holds API metadata for the OpenAPI specification.
type Info struct {
	Title   string `json:"title"`
	Version string `json:"version"`
}

// Components stores reusable schemas referenced via $ref.
type Components struct {
	Schemas map[string]*Schema `json:"schemas"`
}

// PathItem defines operations available on a single OpenAPI path.
type PathItem struct {
	Get    *OperationSpec `json:"get,omitempty"`
	Post   *OperationSpec `json:"post,omitempty"`
	Put    *OperationSpec `json:"put,omitempty"`
	Patch  *OperationSpec `json:"patch,omitempty"`
	Delete *OperationSpec `json:"delete,omitempty"`
	Head   *OperationSpec `json:"head,omitempty"`
}

// OperationSpec describes an individual HTTP/WebSocket operation in OpenAPI 3.1.
type OperationSpec struct {
	OperationID string                `json:"operationId,omitempty"`
	Summary     string                `json:"summary,omitempty"`
	Description string                `json:"description,omitempty"`
	Tags        []string              `json:"tags,omitempty"`
	Parameters  []Parameter           `json:"parameters,omitempty"`
	RequestBody *RequestBody          `json:"requestBody,omitempty"`
	Responses   map[string]*Response  `json:"responses"`
	WebSocket   bool                  `json:"x-websocket,omitempty"`
}

// Parameter describes an OpenAPI path or query parameter.
type Parameter struct {
	Name        string  `json:"name"`
	In          string  `json:"in"`
	Description string  `json:"description,omitempty"`
	Required    bool    `json:"required"`
	Schema      *Schema `json:"schema"`
}

// RequestBody describes the typed request payload of an operation.
type RequestBody struct {
	Required bool                  `json:"required,omitempty"`
	Content  map[string]*MediaType `json:"content"`
}

// Response describes a single HTTP status response.
type Response struct {
	Description string                `json:"description"`
	Content     map[string]*MediaType `json:"content,omitempty"`
}

// MediaType pairs a MIME type with a JSON Schema.
type MediaType struct {
	Schema *Schema `json:"schema"`
}

// Operation describes a route being registered onto Gin and into OpenAPI 3.1.
type Operation struct {
	Method             string
	Path               string
	OperationID        string
	Summary            string
	Description        string
	Tags               []string
	Request            any
	RequestContentType string
	Query              any
	Response           any
	StatusCode         int
	ContentType        string
	Errors             []int
	WebSocket          bool
	Hidden             bool
}

type routeEntry struct {
	method      string
	ginPath     string
	openAPIPath string
	paramNames  []string
	op          Operation
	handlers    gin.HandlersChain
	groupMW     gin.HandlersChain
}

// Registry wraps Gin route registration so every endpoint is simultaneously
// registered onto Gin, exposed via /api/agent/routes, and documented in OpenAPI 3.1.
type Registry struct {
	mu           sync.RWMutex
	title        string
	version      string
	routes       []*routeEntry
	extraSchemas map[string]reflect.Type
	specCache    *Spec
}

// NewRegistry creates a new OpenAPI 3.1 + Gin route registry.
func NewRegistry(title, version string) *Registry {
	return &Registry{
		title:        title,
		version:      version,
		extraSchemas: make(map[string]reflect.Type),
	}
}

// Group represents a path-prefixed sub-registrar bound to a Registry.
type Group struct {
	registry    *Registry
	prefix      string
	middlewares gin.HandlersChain
}

// Group creates a child route group sharing middlewares and path prefix.
func (r *Registry) Group(prefix string, middlewares ...gin.HandlerFunc) *Group {
	return &Group{
		registry:    r,
		prefix:      normalizePrefix(prefix),
		middlewares: append(gin.HandlersChain(nil), middlewares...),
	}
}

// Group creates a nested sub-group inheriting parent prefix and middlewares.
func (g *Group) Group(prefix string, middlewares ...gin.HandlerFunc) *Group {
	combined := make(gin.HandlersChain, 0, len(g.middlewares)+len(middlewares))
	combined = append(combined, g.middlewares...)
	combined = append(combined, middlewares...)
	return &Group{
		registry:    g.registry,
		prefix:      joinPaths(g.prefix, prefix),
		middlewares: combined,
	}
}

// Register registers a typed operation onto the registry.
func (r *Registry) Register(op Operation, handlers ...gin.HandlerFunc) {
	r.addRoute("", nil, op, handlers)
}

// GET registers a typed GET endpoint.
func (r *Registry) GET(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodGet, path
	r.Register(op, handlers...)
}

// POST registers a typed POST endpoint.
func (r *Registry) POST(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPost, path
	r.Register(op, handlers...)
}

// PUT registers a typed PUT endpoint.
func (r *Registry) PUT(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPut, path
	r.Register(op, handlers...)
}

// PATCH registers a typed PATCH endpoint.
func (r *Registry) PATCH(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPatch, path
	r.Register(op, handlers...)
}

// DELETE registers a typed DELETE endpoint.
func (r *Registry) DELETE(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodDelete, path
	r.Register(op, handlers...)
}

// HandleRaw registers an untyped or binary route while tracking it for discovery.
func (r *Registry) HandleRaw(method, path string, handlers ...gin.HandlerFunc) {
	r.Register(Operation{Method: method, Path: path}, handlers...)
}

// Register registers a typed operation under the group's prefix and middlewares.
func (g *Group) Register(op Operation, handlers ...gin.HandlerFunc) {
	g.registry.addRoute(g.prefix, g.middlewares, op, handlers)
}

// GET registers a typed GET endpoint under the group.
func (g *Group) GET(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodGet, path
	g.Register(op, handlers...)
}

// POST registers a typed POST endpoint under the group.
func (g *Group) POST(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPost, path
	g.Register(op, handlers...)
}

// PUT registers a typed PUT endpoint under the group.
func (g *Group) PUT(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPut, path
	g.Register(op, handlers...)
}

// PATCH registers a typed PATCH endpoint under the group.
func (g *Group) PATCH(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodPatch, path
	g.Register(op, handlers...)
}

// DELETE registers a typed DELETE endpoint under the group.
func (g *Group) DELETE(path string, op Operation, handlers ...gin.HandlerFunc) {
	op.Method, op.Path = http.MethodDelete, path
	g.Register(op, handlers...)
}

// HandleRaw registers an untyped or binary route under the group.
func (g *Group) HandleRaw(method, path string, handlers ...gin.HandlerFunc) {
	g.Register(Operation{Method: method, Path: path}, handlers...)
}

// RegisterSchema forces an additional Go struct type into components.schemas
// (for example, Control WebSocket envelope and event payloads).
func (r *Registry) RegisterSchema(name string, sample any) {
	if sample == nil {
		return
	}
	t := reflect.TypeOf(sample)
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.extraSchemas[name] = t
	r.specCache = nil
}

func (r *Registry) addRoute(prefix string, groupMW gin.HandlersChain, op Operation, handlers gin.HandlersChain) {
	method := strings.ToUpper(strings.TrimSpace(op.Method))
	fullPath := joinPaths(prefix, op.Path)
	ginPath, openAPIPath := normalizeRoutePaths(fullPath)
	op.Method = method
	op.Path = openAPIPath

	r.mu.Lock()
	defer r.mu.Unlock()
	r.routes = append(r.routes, &routeEntry{
		method:      method,
		ginPath:     ginPath,
		openAPIPath: openAPIPath,
		op:          op,
		handlers:    append(gin.HandlersChain(nil), handlers...),
		groupMW:     append(gin.HandlersChain(nil), groupMW...),
	})
	r.specCache = nil
}

// AgentRoutes returns the sorted list of `"METHOD /api/path"` route strings
// consumed by `/api/agent/routes` and `cage agent routes`.
func (r *Registry) AgentRoutes() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	seen := make(map[string]bool, len(r.routes))
	out := make([]string, 0, len(r.routes))
	for _, rt := range r.routes {
		if rt.op.Hidden {
			continue
		}
		key := rt.method + " " + rt.openAPIPath
		if !seen[key] {
			seen[key] = true
			out = append(out, key)
		}
	}
	sort.Strings(out)
	return out
}

// RegisterBuiltinEndpoints registers `GET /api/openapi.json` and `GET /api/agent/routes`
// onto the registry itself. Call before Mount.
func (r *Registry) RegisterBuiltinEndpoints() {
	r.GET("/api/agent/routes", Operation{
		OperationID: "listAgentRoutes",
		Summary:     "List registered API route patterns",
		Tags:        []string{"agent"},
		Response:    []string{},
	}, func(c *gin.Context) {
		c.JSON(http.StatusOK, r.AgentRoutes())
	})
	r.GET("/api/openapi.json", Operation{
		OperationID: "getOpenAPISpec",
		Summary:     "Serve OpenAPI 3.1.0 specification",
		Tags:        []string{"openapi"},
		Response:    Spec{},
	}, func(c *gin.Context) {
		c.JSON(http.StatusOK, r.Spec())
	})
}

// Mount attaches all registered routes onto engine, automatically resolving any
// static-vs-param sibling path conflicts that Gin's radix tree forbids directly.
func (r *Registry) Mount(engine *gin.Engine) {
	r.mu.RLock()
	routes := append([]*routeEntry(nil), r.routes...)
	r.mu.RUnlock()

	root := buildRouteTree(routes)
	mountNode(engine, root, "")
}

type routeNode struct {
	segment    string
	param      string
	isParam    bool
	aliasNames map[string]bool
	routes     []*routeEntry
	statics    map[string]*routeNode
	paramSub   *routeNode
}

func newRouteNode(segment string) *routeNode {
	isParam := strings.HasPrefix(segment, ":")
	param := ""
	var aliases map[string]bool
	if isParam {
		param = strings.TrimPrefix(segment, ":")
		aliases = map[string]bool{param: true}
	}
	return &routeNode{
		segment:    segment,
		param:      param,
		isParam:    isParam,
		aliasNames: aliases,
		statics:    make(map[string]*routeNode),
	}
}

func buildRouteTree(routes []*routeEntry) *routeNode {
	root := newRouteNode("")
	for _, rt := range routes {
		segs := splitPathSegments(rt.ginPath)
		var paramNames []string
		cur := root
		for _, seg := range segs {
			if strings.HasPrefix(seg, ":") {
				name := strings.TrimPrefix(seg, ":")
				paramNames = append(paramNames, name)
				if cur.paramSub == nil {
					cur.paramSub = newRouteNode(seg)
				} else {
					cur.paramSub.aliasNames[name] = true
				}
				cur = cur.paramSub
			} else {
				next, ok := cur.statics[seg]
				if !ok {
					next = newRouteNode(seg)
					cur.statics[seg] = next
				}
				cur = next
			}
		}
		rt.paramNames = paramNames
		cur.routes = append(cur.routes, rt)
	}
	return root
}

func subtreeHasMultipleParamNames(node *routeNode) bool {
	if node.paramSub != nil && len(node.paramSub.aliasNames) > 1 {
		return true
	}
	return false
}

func mountNode(engine *gin.Engine, node *routeNode, currentPath string) {
	// Register routes terminating at this exact node first.
	for _, rt := range node.routes {
		entry := rt
		chain := make(gin.HandlersChain, 0, len(entry.groupMW)+len(entry.handlers)+1)
		chain = append(chain, entry.groupMW...)
		chain = append(chain, func(c *gin.Context) {
			core.SetRoutePattern(c, entry.openAPIPath)
			c.Next()
		})
		chain = append(chain, entry.handlers...)
		engine.Handle(entry.method, entry.ginPath, chain...)
	}

	// If this node has both static children and a :param child, or multiple distinct
	// :param names at the same depth, Gin's httprouter radix tree forbids registering
	// them directly. Mount a subtree dispatcher on `currentPath/*_sub` that resolves
	// static segments before :param and binds each route's own parameter names.
	if (len(node.statics) > 0 && node.paramSub != nil) || subtreeHasMultipleParamNames(node) {
		wildcardPath := currentPath + "/*_sub"
		if currentPath == "" {
			wildcardPath = "/*_sub"
		}
		sharedMW := commonGroupMiddleware(node)
		handler := makeSubtreeDispatcher(node)
		chain := make(gin.HandlersChain, 0, len(sharedMW)+1)
		chain = append(chain, sharedMW...)
		chain = append(chain, handler)
		engine.Any(wildcardPath, chain...)
		return
	}

	keys := make([]string, 0, len(node.statics))
	for k := range node.statics {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		child := node.statics[k]
		mountNode(engine, child, currentPath+"/"+k)
	}
	if node.paramSub != nil {
		mountNode(engine, node.paramSub, currentPath+"/"+node.paramSub.segment)
	}
}

func commonGroupMiddleware(node *routeNode) gin.HandlersChain {
	// Collect routes under this node; if all routes share a single group middleware
	// slice (same length), mount it natively so c.Next() + defer work identically.
	var first gin.HandlersChain
	var set bool
	consistent := true
	var walk func(*routeNode)
	walk = func(n *routeNode) {
		for _, rt := range n.routes {
			if !set {
				first = rt.groupMW
				set = true
			} else if len(rt.groupMW) != len(first) {
				consistent = false
			}
		}
		for _, ch := range n.statics {
			walk(ch)
		}
		if n.paramSub != nil {
			walk(n.paramSub)
		}
	}
	walk(node)
	if consistent {
		return first
	}
	return nil
}

func makeSubtreeDispatcher(root *routeNode) gin.HandlerFunc {
	return func(c *gin.Context) {
		sub := strings.TrimPrefix(c.Param("_sub"), "/")
		segs := splitPathSegments(sub)
		matchedNode, params := matchSubtree(root, segs, nil)
		if matchedNode == nil || len(matchedNode.routes) == 0 {
			core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
			return
		}
		var target *routeEntry
		allowed := make([]string, 0, len(matchedNode.routes))
		for _, rt := range matchedNode.routes {
			allowed = append(allowed, rt.method)
			if rt.method == c.Request.Method {
				target = rt
			}
		}
		if target == nil {
			c.Header("Allow", strings.Join(allowed, ", "))
			core.AbortErrorCode(c, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		// Replace _sub wildcard param with concrete named path params bound to target's declared names.
		outerParams := len(target.paramNames) - len(params)
		for i := range params {
			if idx := outerParams + i; idx >= 0 && idx < len(target.paramNames) {
				params[i].Key = target.paramNames[idx]
			}
		}
		filtered := make(gin.Params, 0, len(c.Params)+len(params))
		for _, p := range c.Params {
			if p.Key != "_sub" {
				filtered = append(filtered, p)
			}
		}
		c.Params = append(filtered, params...)
		core.SetRoutePattern(c, target.openAPIPath)
		for _, h := range target.handlers {
			if c.IsAborted() {
				return
			}
			h(c)
		}
	}
}

func matchSubtree(node *routeNode, segs []string, params gin.Params) (*routeNode, gin.Params) {
	if len(segs) == 0 {
		if len(node.routes) > 0 {
			return node, params
		}
		return nil, nil
	}
	seg := segs[0]
	rest := segs[1:]
	if child, ok := node.statics[seg]; ok {
		if found, p := matchSubtree(child, rest, params); found != nil {
			return found, p
		}
	}
	if node.paramSub != nil {
		nextParams := append(append(gin.Params(nil), params...), gin.Param{
			Key:   node.paramSub.param,
			Value: seg,
		})
		if found, p := matchSubtree(node.paramSub, rest, nextParams); found != nil {
			return found, p
		}
	}
	return nil, nil
}

// Spec builds and returns the OpenAPI 3.1.0 specification from all registered routes.
func (r *Registry) Spec() *Spec {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.specCache != nil {
		return r.specCache
	}

	builder := newSchemaBuilder()
	// Always register canonical APIError schema for uniform error typing.
	builder.build(reflect.TypeOf(core.APIError{}), modeResponse)

	// Register extra schemas (e.g. ControlWS envelopes).
	extraNames := make([]string, 0, len(r.extraSchemas))
	for name := range r.extraSchemas {
		extraNames = append(extraNames, name)
	}
	sort.Strings(extraNames)
	for _, name := range extraNames {
		t := r.extraSchemas[name]
		obj := builder.buildStructObject(t, modeResponse)
		builder.schemas[name] = obj
		builder.byType[typeKey{t: t, mode: modeResponse}] = name
	}

	paths := make(map[string]*PathItem)
	usedOpIDs := make(map[string]int)

	for _, rt := range r.routes {
		if rt.op.Hidden {
			continue
		}
		item, ok := paths[rt.openAPIPath]
		if !ok {
			item = &PathItem{}
			paths[rt.openAPIPath] = item
		}
		opSpec := buildOperationSpec(rt, builder, usedOpIDs)
		assignPathMethod(item, rt.method, opSpec)
	}

	spec := &Spec{
		OpenAPI: "3.1.0",
		Info: Info{
			Title:   r.title,
			Version: r.version,
		},
		Paths: paths,
		Components: Components{
			Schemas: builder.schemas,
		},
	}
	r.specCache = spec
	return spec
}

// SpecJSON marshals the OpenAPI 3.1.0 specification as deterministic indented JSON.
func (r *Registry) SpecJSON() ([]byte, error) {
	data, err := json.MarshalIndent(r.Spec(), "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

// WriteSpec writes the OpenAPI 3.1.0 JSON specification atomically to outputPath.
func (r *Registry) WriteSpec(outputPath string) error {
	data, err := r.SpecJSON()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outputPath), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(outputPath), ".openapi-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), outputPath)
}

func buildOperationSpec(rt *routeEntry, builder *schemaBuilder, usedOpIDs map[string]int) *OperationSpec {
	opID := rt.op.OperationID
	if opID == "" {
		opID = defaultOperationID(rt.method, rt.openAPIPath)
	}
	usedOpIDs[opID]++
	if usedOpIDs[opID] > 1 {
		opID = fmt.Sprintf("%s_%d", opID, usedOpIDs[opID])
	}

	var params []Parameter
	for _, seg := range splitPathSegments(rt.openAPIPath) {
		if strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}") {
			name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
			params = append(params, Parameter{
				Name:     name,
				In:       "path",
				Required: true,
				Schema:   &Schema{Type: "string"},
			})
		}
	}
	if rt.op.Query != nil {
		params = append(params, buildQueryParameters(reflect.TypeOf(rt.op.Query), builder)...)
	}

	var reqBody *RequestBody
	if rt.op.Request != nil || rt.op.RequestContentType != "" {
		ct := rt.op.RequestContentType
		if ct == "" {
			ct = "application/json"
		}
		var reqSchema *Schema
		if ct != "application/json" && rt.op.Request == nil {
			reqSchema = &Schema{Type: "string", Format: "binary"}
		} else {
			reqSchema = builder.build(reflect.TypeOf(rt.op.Request), modeRequest)
		}
		reqBody = &RequestBody{
			Required: true,
			Content: map[string]*MediaType{
				ct: {Schema: reqSchema},
			},
		}
	}

	statusCode := rt.op.StatusCode
	if statusCode == 0 {
		statusCode = http.StatusOK
	}
	responses := make(map[string]*Response)
	statusKey := strconv.Itoa(statusCode)
	if statusCode == http.StatusNoContent || rt.op.WebSocket {
		desc := "Success"
		if rt.op.WebSocket {
			desc = "WebSocket upgrade"
		}
		responses[statusKey] = &Response{Description: desc}
	} else {
		ct := rt.op.ContentType
		if ct == "" {
			ct = "application/json"
		}
		var respSchema *Schema
		if ct != "application/json" && rt.op.Response == nil {
			respSchema = &Schema{Type: "string", Format: "binary"}
		} else if rt.op.Response != nil {
			respSchema = builder.build(reflect.TypeOf(rt.op.Response), modeResponse)
		} else {
			respSchema = &Schema{}
		}
		responses[statusKey] = &Response{
			Description: "Success",
			Content: map[string]*MediaType{
				ct: {Schema: respSchema},
			},
		}
	}

	errRef := &MediaType{Schema: &Schema{Ref: "#/components/schemas/APIError"}}
	for _, code := range rt.op.Errors {
		responses[strconv.Itoa(code)] = &Response{
			Description: http.StatusText(code),
			Content:     map[string]*MediaType{"application/json": errRef},
		}
	}
	responses["default"] = &Response{
		Description: "Error response",
		Content:     map[string]*MediaType{"application/json": errRef},
	}

	return &OperationSpec{
		OperationID: opID,
		Summary:     rt.op.Summary,
		Description: rt.op.Description,
		Tags:        rt.op.Tags,
		Parameters:  params,
		RequestBody: reqBody,
		Responses:   responses,
		WebSocket:   rt.op.WebSocket,
	}
}

func buildQueryParameters(t reflect.Type, builder *schemaBuilder) []Parameter {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct {
		return nil
	}
	var out []Parameter
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if f.PkgPath != "" {
			continue
		}
		name := f.Tag.Get("query")
		if name == "" {
			name, _ = parseTagName(f.Tag.Get("form"))
		}
		if name == "" {
			name, _ = parseTagName(f.Tag.Get("json"))
		}
		if name == "" || name == "-" {
			continue
		}
		required := strings.Contains(f.Tag.Get("binding"), "required") || strings.Contains(f.Tag.Get("openapi"), "required")
		out = append(out, Parameter{
			Name:        name,
			In:          "query",
			Description: f.Tag.Get("description"),
			Required:    required,
			Schema:      builder.build(f.Type, modeRequest),
		})
	}
	return out
}

func assignPathMethod(item *PathItem, method string, op *OperationSpec) {
	switch method {
	case http.MethodGet:
		item.Get = op
	case http.MethodPost:
		item.Post = op
	case http.MethodPut:
		item.Put = op
	case http.MethodPatch:
		item.Patch = op
	case http.MethodDelete:
		item.Delete = op
	case http.MethodHead:
		item.Head = op
	}
}

func normalizePrefix(p string) string {
	p = strings.TrimSpace(p)
	if p == "" || p == "/" {
		return ""
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return strings.TrimRight(p, "/")
}

func joinPaths(prefix, rel string) string {
	p := normalizePrefix(prefix)
	r := strings.TrimSpace(rel)
	if r == "" || r == "/" {
		if p == "" {
			return "/"
		}
		return p
	}
	if !strings.HasPrefix(r, "/") {
		r = "/" + r
	}
	return p + r
}

// normalizeRoutePaths accepts either Gin `:param` or OpenAPI `{param}` path syntax
// and returns (ginPath, openAPIPath).
func normalizeRoutePaths(path string) (string, string) {
	segs := splitPathSegments(path)
	if len(segs) == 0 {
		return "/", "/"
	}
	ginSegs := make([]string, len(segs))
	oaSegs := make([]string, len(segs))
	for i, seg := range segs {
		switch {
		case strings.HasPrefix(seg, "{") && strings.HasSuffix(seg, "}"):
			name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
			ginSegs[i] = ":" + name
			oaSegs[i] = "{" + name + "}"
		case strings.HasPrefix(seg, ":"):
			name := strings.TrimPrefix(seg, ":")
			ginSegs[i] = ":" + name
			oaSegs[i] = "{" + name + "}"
		default:
			ginSegs[i] = seg
			oaSegs[i] = seg
		}
	}
	return "/" + strings.Join(ginSegs, "/"), "/" + strings.Join(oaSegs, "/")
}

func splitPathSegments(path string) []string {
	trimmed := strings.Trim(path, "/")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

func defaultOperationID(method, openAPIPath string) string {
	var b strings.Builder
	b.WriteString(strings.ToLower(method))
	for _, seg := range splitPathSegments(openAPIPath) {
		seg = strings.TrimPrefix(seg, "{")
		seg = strings.TrimSuffix(seg, "}")
		for _, part := range strings.FieldsFunc(seg, func(r rune) bool {
			return r == '-' || r == '_' || r == '.'
		}) {
			b.WriteString(titleFirst(cleanTypeName(part)))
		}
	}
	return b.String()
}
