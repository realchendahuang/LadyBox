package terminal

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/sync/errgroup"
)

const (
	claudeLoginConfirmTimeout = 25 * time.Second

	// Full allowlist of provider-managed env vars + CLAUDE_CONFIG_DIR that must be
	// cleared before reloading /etc/workbench/ide-account.env in surviving terminals.
	providerUnsetVars = "CLAUDE_CONFIG_DIR " +
		"ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY " +
		"ANTHROPIC_MODEL ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL " +
		"ANTHROPIC_DEFAULT_HAIKU_MODEL ANTHROPIC_SMALL_FAST_MODEL " +
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC " +
		"API_TIMEOUT_MS CLAUDE_CODE_MAX_OUTPUT_TOKENS MAX_THINKING_TOKENS " +
		"CLAUDE_CODE_EFFORT_LEVEL CLAUDE_CODE_SUBAGENT_MODEL " +
		"CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS CLAUDE_CODE_DISABLE_BACKGROUND_TASKS " +
		"CLAUDE_CODE_DISABLE_COST_WARNINGS CLAUDE_CODE_ATTRIBUTION_HEADER " +
		"DISABLE_TELEMETRY DISABLE_ERROR_REPORTING DISABLE_AUTOUPDATER DISABLE_BUG_COMMAND"

	providerClaudeShimScript = "#!/bin/sh\n" +
		"if [ \"${_WS_CLAUDE_SHIM_ACTIVE:-0}\" = \"1\" ]; then\n" +
		"  printf '%s\\n' \"ladybox: claude wrapper recursion detected\" >&2\n" +
		"  exit 127\n" +
		"fi\n" +
		"export _WS_CLAUDE_SHIM_ACTIVE=1\n" +
		"unset " + providerUnsetVars + "\n" +
		"_ws_dyn_vars=\"$(env | sed -n 's/^\\(ANTHROPIC_[A-Za-z0-9_]*\\)=.*/\\1/p; s/^\\(CLAUDE_CODE_[A-Za-z0-9_]*\\)=.*/\\1/p')\"\n" +
		"for _k in $_ws_dyn_vars; do\n" +
		"  case \"$_k\" in\n" +
		"    ''|*[!A-Za-z0-9_]*) ;;\n" +
		"    *) unset \"$_k\" ;;\n" +
		"  esac\n" +
		"done\n" +
		"unset _ws_dyn_vars _k\n" +
		"_f=/etc/workbench/ide-account.env\n" +
		"_ws_seen_prov=\"\"\n" +
		"_ws_seen_acct=\"\"\n" +
		"if [ -r \"$_f\" ] && [ ! -L \"$_f\" ]; then\n" +
		"  _cr=\"$(printf '\\r')\"\n" +
		"  while IFS= read -r _line || [ -n \"$_line\" ]; do\n" +
		"    _line=\"${_line%\"$_cr\"}\"\n" +
		"    case \"$_line\" in ''|\\#*) continue ;; *=*) ;; *) continue ;; esac\n" +
		"    _k=\"${_line%%=*}\"\n" +
		"    _v=\"${_line#*=}\"\n" +
		"    case \"$_k\" in ''|*[!A-Za-z0-9_]*) continue ;; esac\n" +
		"    case \"$_v\" in \\'*\\') _v=\"${_v#\\'}\"; _v=\"${_v%\\'}\" ;; \\\"*\\\") _v=\"${_v#\\\"}\"; _v=\"${_v%\\\"}\" ;; esac\n" +
		"    if [ \"$_k\" = \"IDE_PROVIDER_ID\" ]; then _ws_seen_prov=\"$_v\"; continue; fi\n" +
		"    if [ \"$_k\" = \"IDE_ACCOUNT_ID\" ]; then _ws_seen_acct=\"$_v\"; continue; fi\n" +
		"    case \"$_k\" in CLAUDE_CONFIG_DIR|ANTHROPIC_*|CLAUDE_CODE_*|API_TIMEOUT_MS|MAX_THINKING_TOKENS|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING|DISABLE_AUTOUPDATER|DISABLE_BUG_COMMAND) ;; *) continue ;; esac\n" +
		"    export \"$_k=$_v\"\n" +
		"  done < \"$_f\"\n" +
		"  if [ -z \"${_ws_seen_prov:-}\" ] && [ -n \"${_ws_seen_acct:-}\" ] && [ \"$_ws_seen_acct\" != \"default\" ]; then\n" +
		"    unset CLAUDE_CONFIG_DIR\n" +
		"    printf '%s\\n' \"ladybox: 已切回官方订阅账号，当前供应商终端缺少账号独立隔离环境；为防封号风险已阻止直接启动 claude，请重新打开终端。\" >&2\n" +
		"    exit 1\n" +
		"  fi\n" +
		"  if [ -z \"${CLAUDE_CONFIG_DIR:-}\" ] && [ -n \"${WS_PROVIDER_CONFIG_DIR:-}\" ]; then\n" +
		"    export CLAUDE_CONFIG_DIR=\"$WS_PROVIDER_CONFIG_DIR\"\n" +
		"  fi\n" +
		"fi\n" +
		"unset _ws_seen_prov _ws_seen_acct\n" +
		"_self_dir=\"$(dirname \"$0\")\"\n" +
		"while [ \"$_self_dir\" != \"/\" ] && [ \"${_self_dir%/}\" != \"$_self_dir\" ]; do\n" +
		"  _self_dir=\"${_self_dir%/}\"\n" +
		"done\n" +
		"_new_path=\"\"\n" +
		"_rest=\"$PATH:\"\n" +
		"while [ -n \"$_rest\" ]; do\n" +
		"  _seg=\"${_rest%%:*}\"\n" +
		"  _rest=\"${_rest#*:}\"\n" +
		"  _dir=\"${_seg:-.}\"\n" +
		"  while [ \"$_dir\" != \"/\" ] && [ \"${_dir%/}\" != \"$_dir\" ]; do\n" +
		"    _dir=\"${_dir%/}\"\n" +
		"  done\n" +
		"  if [ \"$_dir\" = \"/\" ]; then\n" +
		"    _cand=\"/claude\"\n" +
		"  else\n" +
		"    _cand=\"$_dir/claude\"\n" +
		"  fi\n" +
		"  if [ \"$_dir\" = \"$_self_dir\" ] || [ \"$_cand\" -ef \"$0\" ]; then\n" +
		"    continue\n" +
		"  fi\n" +
		"  if [ -z \"$_new_path\" ]; then\n" +
		"    _new_path=\"$_seg\"\n" +
		"  else\n" +
		"    _new_path=\"$_new_path:$_seg\"\n" +
		"  fi\n" +
		"done\n" +
		"if [ -z \"$_new_path\" ]; then\n" +
		"  printf '%s\\n' \"claude: command not found\" >&2\n" +
		"  exit 127\n" +
		"fi\n" +
		"PATH=\"$_new_path\"\n" +
		"export PATH\n" +
		"exec claude \"$@\"\n"

	providerBashRCScript = "# LadyBox interactive bash rc: load user ~/.bashrc then pin provider-bin first in PATH.\n" +
		"[ -r /etc/bash.bashrc ] && . /etc/bash.bashrc\n" +
		"[ -r \"$HOME/.bashrc\" ] && . \"$HOME/.bashrc\"\n" +
		"_ws_zdot=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [ -d \"$_ws_zdot\" ] && [ ! -L \"$_ws_zdot\" ]; then\n" +
		"  if [ -n \"${ZDOTDIR:-}\" ] && [ \"$ZDOTDIR\" != \"$_ws_zdot\" ]; then\n" +
		"    export _WS_ORIG_ZDOTDIR=\"$ZDOTDIR\"\n" +
		"  fi\n" +
		"  export ZDOTDIR=\"$_ws_zdot\"\n" +
		"fi\n" +
		"unset _ws_zdot\n" +
		"_ws_pin_provider_bin() {\n" +
		"  local _ec=$?\n" +
		"  if [ \"${_WS_CLAUDE_SHIM_ACTIVE:-0}\" = \"1\" ]; then\n" +
		"    return $_ec\n" +
		"  fi\n" +
		"  local _pbin=\"$HOME/.local/share/workbench/provider-bin\"\n" +
		"  if [ -d \"$_pbin\" ] && [ ! -L \"$_pbin\" ]; then\n" +
		"    case \"${PATH:-}:\" in\n" +
		"      \"$_pbin:\"*) ;;\n" +
		"      *)\n" +
		"        local _clean=\"\" _rest=\"${PATH:-}:\" _seg _dir\n" +
		"        while [ -n \"$_rest\" ]; do\n" +
		"          _seg=\"${_rest%%:*}\"\n" +
		"          _rest=\"${_rest#*:}\"\n" +
		"          _dir=\"$_seg\"\n" +
		"          while [ \"$_dir\" != \"/\" ] && [ \"${_dir%/}\" != \"$_dir\" ]; do\n" +
		"            _dir=\"${_dir%/}\"\n" +
		"          done\n" +
		"          if [ \"$_dir\" = \"$_pbin\" ]; then\n" +
		"            continue\n" +
		"          fi\n" +
		"          if [ -z \"$_clean\" ]; then\n" +
		"            _clean=\"$_seg\"\n" +
		"          else\n" +
		"            _clean=\"$_clean:$_seg\"\n" +
		"          fi\n" +
		"        done\n" +
		"        export PATH=\"$_pbin${_clean:+:$_clean}\"\n" +
		"        ;;\n" +
		"    esac\n" +
		"  fi\n" +
		"  return $_ec\n" +
		"}\n" +
		"_ws_pin_provider_bin\n" +
		"case \"${PROMPT_COMMAND[*]:-}\" in\n" +
		"  *_ws_pin_provider_bin*) ;;\n" +
		"  *)\n" +
		"    case \"$(declare -p PROMPT_COMMAND 2>/dev/null)\" in\n" +
		"      \"declare -a\"*)\n" +
		"        PROMPT_COMMAND+=(\"_ws_pin_provider_bin\")\n" +
		"        ;;\n" +
		"      *)\n" +
		"        if [ -n \"${PROMPT_COMMAND:-}\" ]; then\n" +
		"          PROMPT_COMMAND=\"${PROMPT_COMMAND}\"$'\\n'\"_ws_pin_provider_bin\"\n" +
		"        else\n" +
		"          PROMPT_COMMAND=\"_ws_pin_provider_bin\"\n" +
		"        fi\n" +
		"        ;;\n" +
		"    esac\n" +
		"    ;;\n" +
		"esac\n"

	providerZshenvScript = "# LadyBox provider zsh env: delegate to user .zshenv with original ZDOTDIR then pin provider-bin first in PATH.\n" +
		"_ws_self=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [[ -n \"${_WS_ORIG_ZDOTDIR:-}\" && \"$_WS_ORIG_ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  _ws_orig=\"$_WS_ORIG_ZDOTDIR\"\n" +
		"  export ZDOTDIR=\"$_ws_orig\"\n" +
		"else\n" +
		"  _ws_orig=\"$HOME\"\n" +
		"  unset ZDOTDIR\n" +
		"fi\n" +
		"if [[ -r \"$_ws_orig/.zshenv\" && ! \"$_ws_orig/.zshenv\" -ef \"$_ws_self/.zshenv\" ]]; then\n" +
		"  . \"$_ws_orig/.zshenv\"\n" +
		"fi\n" +
		"if [[ -n \"${ZDOTDIR:-}\" && \"$ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  export _WS_ORIG_ZDOTDIR=\"$ZDOTDIR\"\n" +
		"elif [[ -z \"${ZDOTDIR:-}\" ]]; then\n" +
		"  unset _WS_ORIG_ZDOTDIR\n" +
		"fi\n" +
		"if [[ -d \"$_ws_self\" && ! -L \"$_ws_self\" ]]; then\n" +
		"  export ZDOTDIR=\"$_ws_self\"\n" +
		"fi\n" +
		"unset _ws_orig _ws_self\n" +
		"_ws_zsh_pin_provider_bin() {\n" +
		"  local _ec=$?\n" +
		"  emulate -L zsh\n" +
		"  if [[ \"${_WS_CLAUDE_SHIM_ACTIVE:-0}\" == \"1\" ]]; then\n" +
		"    return $_ec\n" +
		"  fi\n" +
		"  local _pbin=\"$HOME/.local/share/workbench/provider-bin\"\n" +
		"  if [[ -d \"$_pbin\" && ! -L \"$_pbin\" ]]; then\n" +
		"    if [[ \"${path[1]:-}\" != \"$_pbin\" ]]; then\n" +
		"      local -a _clean=()\n" +
		"      local _seg _dir\n" +
		"      for _seg in \"${path[@]}\"; do\n" +
		"        _dir=\"${_seg%/}\"\n" +
		"        while [[ \"$_dir\" != \"/\" && \"$_dir\" == */ ]]; do\n" +
		"          _dir=\"${_dir%/}\"\n" +
		"        done\n" +
		"        [[ \"$_dir\" == \"$_pbin\" ]] && continue\n" +
		"        _clean+=(\"$_seg\")\n" +
		"      done\n" +
		"      path=(\"$_pbin\" \"${_clean[@]}\")\n" +
		"      export PATH\n" +
		"    fi\n" +
		"  fi\n" +
		"  return $_ec\n" +
		"}\n" +
		"_ws_zsh_pin_provider_bin\n"

	providerZprofileScript = "# LadyBox provider zsh profile: delegate to user .zprofile with original ZDOTDIR then keep provider-bin pinned.\n" +
		"_ws_self=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [[ -n \"${_WS_ORIG_ZDOTDIR:-}\" && \"$_WS_ORIG_ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  _ws_orig=\"$_WS_ORIG_ZDOTDIR\"\n" +
		"  export ZDOTDIR=\"$_ws_orig\"\n" +
		"else\n" +
		"  _ws_orig=\"$HOME\"\n" +
		"  unset ZDOTDIR\n" +
		"fi\n" +
		"if [[ -r \"$_ws_orig/.zprofile\" && ! \"$_ws_orig/.zprofile\" -ef \"$_ws_self/.zprofile\" ]]; then\n" +
		"  . \"$_ws_orig/.zprofile\"\n" +
		"fi\n" +
		"if [[ -n \"${ZDOTDIR:-}\" && \"$ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  export _WS_ORIG_ZDOTDIR=\"$ZDOTDIR\"\n" +
		"elif [[ -z \"${ZDOTDIR:-}\" ]]; then\n" +
		"  unset _WS_ORIG_ZDOTDIR\n" +
		"fi\n" +
		"if [[ -d \"$_ws_self\" && ! -L \"$_ws_self\" ]]; then\n" +
		"  export ZDOTDIR=\"$_ws_self\"\n" +
		"fi\n" +
		"unset _ws_orig _ws_self\n" +
		"if typeset -f _ws_zsh_pin_provider_bin >/dev/null 2>&1; then\n" +
		"  _ws_zsh_pin_provider_bin\n" +
		"fi\n"

	providerZshrcScript = "# LadyBox provider interactive zshrc: delegate to user .zshrc with original ZDOTDIR then pin provider-bin and register precmd/chpwd hooks.\n" +
		"_ws_self=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [[ -n \"${_WS_ORIG_ZDOTDIR:-}\" && \"$_WS_ORIG_ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  _ws_orig=\"$_WS_ORIG_ZDOTDIR\"\n" +
		"  export ZDOTDIR=\"$_ws_orig\"\n" +
		"else\n" +
		"  _ws_orig=\"$HOME\"\n" +
		"  unset ZDOTDIR\n" +
		"fi\n" +
		"if [[ -r \"$_ws_orig/.zshrc\" && ! \"$_ws_orig/.zshrc\" -ef \"$_ws_self/.zshrc\" ]]; then\n" +
		"  . \"$_ws_orig/.zshrc\"\n" +
		"fi\n" +
		"if [[ -n \"${ZDOTDIR:-}\" && \"$ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  export _WS_ORIG_ZDOTDIR=\"$ZDOTDIR\"\n" +
		"elif [[ -z \"${ZDOTDIR:-}\" ]]; then\n" +
		"  unset _WS_ORIG_ZDOTDIR\n" +
		"fi\n" +
		"if [[ -d \"$_ws_self\" && ! -L \"$_ws_self\" ]]; then\n" +
		"  export ZDOTDIR=\"$_ws_self\"\n" +
		"fi\n" +
		"unset _ws_orig _ws_self\n" +
		"if typeset -f _ws_zsh_pin_provider_bin >/dev/null 2>&1; then\n" +
		"  _ws_zsh_pin_provider_bin\n" +
		"fi\n" +
		"() {\n" +
		"  emulate -L zsh\n" +
		"  if (( ${+precmd_functions} )); then\n" +
		"    (( ${precmd_functions[(Ie)_ws_zsh_pin_provider_bin]} )) || precmd_functions+=(_ws_zsh_pin_provider_bin)\n" +
		"  else\n" +
		"    precmd_functions=(_ws_zsh_pin_provider_bin)\n" +
		"  fi\n" +
		"  if (( ${+chpwd_functions} )); then\n" +
		"    (( ${chpwd_functions[(Ie)_ws_zsh_pin_provider_bin]} )) || chpwd_functions+=(_ws_zsh_pin_provider_bin)\n" +
		"  else\n" +
		"    chpwd_functions=(_ws_zsh_pin_provider_bin)\n" +
		"  fi\n" +
		"}\n"

	providerZloginScript = "# LadyBox provider zsh login: delegate to user .zlogin with original ZDOTDIR then keep provider-bin pinned.\n" +
		"_ws_self=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [[ -n \"${_WS_ORIG_ZDOTDIR:-}\" && \"$_WS_ORIG_ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  _ws_orig=\"$_WS_ORIG_ZDOTDIR\"\n" +
		"  export ZDOTDIR=\"$_ws_orig\"\n" +
		"else\n" +
		"  _ws_orig=\"$HOME\"\n" +
		"  unset ZDOTDIR\n" +
		"fi\n" +
		"if [[ -r \"$_ws_orig/.zlogin\" && ! \"$_ws_orig/.zlogin\" -ef \"$_ws_self/.zlogin\" ]]; then\n" +
		"  . \"$_ws_orig/.zlogin\"\n" +
		"fi\n" +
		"if [[ -n \"${ZDOTDIR:-}\" && \"$ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  export _WS_ORIG_ZDOTDIR=\"$ZDOTDIR\"\n" +
		"elif [[ -z \"${ZDOTDIR:-}\" ]]; then\n" +
		"  unset _WS_ORIG_ZDOTDIR\n" +
		"fi\n" +
		"if [[ -d \"$_ws_self\" && ! -L \"$_ws_self\" ]]; then\n" +
		"  export ZDOTDIR=\"$_ws_self\"\n" +
		"fi\n" +
		"unset _ws_orig _ws_self\n" +
		"if typeset -f _ws_zsh_pin_provider_bin >/dev/null 2>&1; then\n" +
		"  _ws_zsh_pin_provider_bin\n" +
		"fi\n"

	providerZlogoutScript = "# LadyBox provider zsh logout: restore original ZDOTDIR and delegate to user .zlogout.\n" +
		"_ws_self=\"$HOME/.local/share/workbench/provider-bin/zdotdir\"\n" +
		"if [[ -n \"${_WS_ORIG_ZDOTDIR:-}\" && \"$_WS_ORIG_ZDOTDIR\" != \"$_ws_self\" ]]; then\n" +
		"  _ws_orig=\"$_WS_ORIG_ZDOTDIR\"\n" +
		"  export ZDOTDIR=\"$_ws_orig\"\n" +
		"else\n" +
		"  _ws_orig=\"$HOME\"\n" +
		"  unset ZDOTDIR\n" +
		"fi\n" +
		"if [[ -r \"$_ws_orig/.zlogout\" && ! \"$_ws_orig/.zlogout\" -ef \"$_ws_self/.zlogout\" ]]; then\n" +
		"  . \"$_ws_orig/.zlogout\"\n" +
		"fi\n" +
		"unset _ws_orig _ws_self\n"

	providerInteractiveBashExec = `_ws_rc="$HOME/.local/share/workbench/provider-bin/bashrc"; if [ -r "$_ws_rc" ] && [ ! -L "$_ws_rc" ]; then exec bash --rcfile "$_ws_rc" -i; else exec bash -i; fi`
)

var _ core.TerminalInspector = (*Service)(nil)

// Deps supplies external dependencies required by the terminal domain service.
type Deps struct {
	Runtime   core.RuntimeContext
	Prefs     core.PreferencesProvider
	Jobs      core.JobLauncher
	Guest     core.GuestExecutor
	GuestAPI  core.GuestAPIExecutor
	Projects  core.ProjectResolver
	Accounts  core.AccountManager
	Providers core.ProviderController
	Mobile    core.MobileCoordinator
	Profile   string
	Origin    string
	Logger    *slog.Logger
}

// Service owns workbench PTY terminal creation, lifecycle, WebSocket streaming,
// login link handling, and guest Claude account snapshot/usage probing.
type Service struct {
	deps        Deps
	logger      *slog.Logger
	mu          sync.Mutex
	persistMu   sync.Mutex
	sessions    map[string]*TerminalSession
	sequence    int
	closed      bool
	workers     errgroup.Group
	loginLinkEG errgroup.Group
}

// New constructs a terminal domain Service with the given dependencies.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "terminal")
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// RegisterRoutes mounts all /api/terminals HTTP and WebSocket routes onto registry.
func (s *Service) RegisterRoutes(r *openapi.Registry) {
	terminals := r.Group("/api/terminals")
	terminals.GET("", openapi.Operation{
		OperationID: "listTerminals",
		Summary:     "List active and exited workbench terminal sessions",
		Tags:        []string{"terminal"},
		Response:    []TerminalSummaryResponse{},
	}, s.listTerminals)
	terminals.POST("", openapi.Operation{
		OperationID: "createTerminal",
		Summary:     "Start a new shell, Claude, or Claude OAuth login terminal session",
		Tags:        []string{"terminal"},
		Request:     core.TerminalRequest{},
		Response:    TerminalSummaryResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusInternalServerError, http.StatusServiceUnavailable},
	}, s.newTerminal)
	terminals.DELETE("/:id", openapi.Operation{
		OperationID: "closeTerminal",
		Summary:     "Close a standalone terminal session or archive a CLI-linked session",
		Tags:        []string{"terminal"},
		Response:    OKResponse{},
		Errors:      []int{http.StatusBadRequest},
	}, s.closeTerminal)
	terminals.POST("/:id/login-link", openapi.Operation{
		OperationID: "openTerminalLoginLink",
		Summary:     "Open a validated Claude OAuth authorization URL in the isolated login browser",
		Tags:        []string{"terminal"},
		Request:     LoginLinkRequest{},
		Response:    LoginLinkResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusNotFound, http.StatusBadGateway},
	}, s.terminalLoginLink)
	terminals.GET("/:id/stream", openapi.Operation{
		OperationID: "streamTerminal",
		Summary:     "Attach a WebSocket viewer for binary PTY output, history replay, resize, and input",
		Tags:        []string{"terminal"},
		WebSocket:   true,
		Errors:      []int{http.StatusNotFound},
	}, s.terminalStream)
}

func (s *Service) profile() string {
	if s.deps.Profile != "" {
		return s.deps.Profile
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) origin() string {
	if s.deps.Origin != "" {
		return s.deps.Origin
	}
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Origin()
	}
	return ""
}

func (s *Service) lifetimeContext() context.Context {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext() != nil {
		return s.deps.Runtime.LifetimeContext()
	}
	return context.Background()
}

func (s *Service) ready() bool {
	return s.deps.Runtime == nil || s.deps.Runtime.IsReady()
}

func (s *Service) closing() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsClosing()
}

func (s *Service) busy() bool {
	return s.deps.Jobs != nil && s.deps.Jobs.Busy()
}

func (s *Service) vmRunning() bool {
	return s.deps.Runtime == nil || s.deps.Runtime.IsVMRunning()
}

func (s *Service) guestUpdateRequired() bool {
	return s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
}

func (s *Service) workspace() string {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.Workspace()
	}
	return ""
}

func (s *Service) claudeTerminalCommand() string {
	if s.deps.Prefs != nil {
		return s.deps.Prefs.ClaudeTerminalCommand()
	}
	return "claude"
}

func (s *Service) cliWorkspace(ws string) string {
	if s.deps.Projects != nil {
		return s.deps.Projects.CLIWorkspace(ws)
	}
	return core.GuestPath(ws)
}

func (s *Service) startSession(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func()) (*TerminalSession, error) {
	return s.startSessionWithPTY(cmd, workspace, kind, selection, finished, func() (core.TerminalPTY, error) {
		return core.StartTerminalPTY(cmd, 100, 30)
	})
}

// StartSessionWithPTY starts a session wrapping an existing PTY factory callback under admission control.
func (s *Service) StartSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func(), start func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return s.startSessionWithPTY(cmd, workspace, kind, selection, finished, start)
}

func (s *Service) startSessionWithPTY(cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, finished func(), start func() (core.TerminalPTY, error)) (*TerminalSession, error) {
	return s.startSessionWithID("", "", cmd, workspace, kind, selection, "", finished, start)
}

func (s *Service) startSessionWithID(id, title string, cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, tmuxSession string, finished func(), start func() (core.TerminalPTY, error)) (*TerminalSession, error) {
	return s.startSessionWithMetadata(id, title, cmd, workspace, kind, selection, "", "", tmuxSession, finished, start)
}

func (s *Service) startSessionWithMetadata(id, title string, cmd *exec.Cmd, workspace, kind string, selection core.ClaudeSelection, providerID, cliSessionID, tmuxSession string, finished func(), start func() (core.TerminalPTY, error)) (*TerminalSession, error) {
	s.mu.Lock()
	if err := s.admissionErrorLocked(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	file, err := start()
	if err != nil {
		s.mu.Unlock()
		return nil, core.ErrTerminalStart
	}
	s.sequence++
	if title == "" {
		title = fmt.Sprintf("终端 %d", s.sequence)
		if kind == "claude" {
			title = fmt.Sprintf("Claude %d", s.sequence)
		} else if kind == "claude-login" {
			title = "Claude 账号登录"
		}
	}
	if id == "" {
		id = core.RandomToken()[:16]
	}
	session := newTerminalSession(file)
	session.id, session.title, session.workspace, session.cmd = id, title, workspace, cmd
	session.kind, session.claudeAccountID = kind, selection.ID
	session.providerID = providerID
	session.sharedID = cliSessionID
	session.tmuxSession = tmuxSession
	if kind == "claude-login" {
		session.loginGuestID = selection.GuestID
	}
	if selection.GuestID == "default" {
		session.claudeAccountSource = "default"
	} else if selection.ID != "" {
		session.claudeAccountSource = "managed"
	}
	if s.sessions == nil {
		s.sessions = make(map[string]*TerminalSession)
	}
	s.sessions[session.id] = session
	rec := persistedTerminal{
		ID:                   session.id,
		Title:                session.title,
		Workspace:            session.workspace,
		Kind:                 session.kind,
		ClaudeAccountID:      session.claudeAccountID,
		ClaudeAccountGuestID: selection.GuestID,
		ClaudeAccountSubject: selection.Subject,
		ClaudeAccountSource:  session.claudeAccountSource,
		ProviderID:           providerID,
		CLISessionID:         cliSessionID,
		TmuxSession:          tmuxSession,
	}
	s.workers.Go(func() error {
		session.run()
		if finished != nil {
			finished()
		}
		if tmuxSession != "" {
			s.checkAndPruneExitedTmuxSession(rec.ID, tmuxSession)
		}
		return nil
	})
	s.mu.Unlock()
	s.upsertPersistedTerminal(rec)
	return session, nil
}

func (s *Service) admissionErrorLocked() error {
	if s.closed {
		return core.ErrTerminalsClosed
	}
	if len(s.sessions) >= 12 {
		return core.ErrTerminalLimit
	}
	return nil
}

// CanStart checks whether a new terminal session may currently be admitted.
func (s *Service) CanStart() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.admissionErrorLocked()
}

// TerminalSnapshots returns metadata maps for all known terminal sessions.
func (s *Service) TerminalSnapshots() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]map[string]any, 0, len(s.sessions))
	for _, session := range s.sessions {
		out = append(out, session.Summary())
	}
	return out
}

// HasLiveTerminals reports whether any session is currently running or finishing.
func (s *Service) HasLiveTerminals() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		session.mu.Lock()
		closed := session.closed
		session.mu.Unlock()
		if !closed {
			return true
		}
		if session.done != nil {
			select {
			case <-session.done:
			default:
				return true
			}
		}
	}
	return false
}

func (s *Service) getSession(id string) *TerminalSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sessions[id]
}

// GetTerminal looks up a terminal session handle by ID, returning nil if absent.
func (s *Service) GetTerminal(id string) core.TerminalHandle {
	t := s.getSession(id)
	if t == nil {
		return nil
	}
	return t
}

// IsTerminalReady reports whether terminal id exists and is still open.
func (s *Service) IsTerminalReady(id string) bool {
	t := s.getSession(id)
	if t == nil {
		return false
	}
	t.mu.Lock()
	ready := !t.closed
	t.mu.Unlock()
	return ready
}

// SessionHistories returns a copy of buffered terminal outputs for diagnostic logging in tests.
func (s *Service) SessionHistories() []string {
	s.mu.Lock()
	sessions := make([]*TerminalSession, 0, len(s.sessions))
	for _, sess := range s.sessions {
		sessions = append(sessions, sess)
	}
	s.mu.Unlock()
	out := make([]string, 0, len(sessions))
	for _, sess := range sessions {
		sess.mu.Lock()
		out = append(out, string(sess.history))
		sess.mu.Unlock()
	}
	return out
}

// TerminalForConversation finds a currently open terminal bound to connectionID.
func (s *Service) TerminalForConversation(connection string) core.TerminalHandle {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		session.mu.Lock()
		matches := session.connectionID == connection && !session.closed
		session.mu.Unlock()
		if matches {
			return session
		}
	}
	return nil
}

// ExistingClaudeLogin reattaches an existing login PTY or blocks conflicting Claude/login runs on account id.
func (s *Service) ExistingClaudeLogin(id string, login bool) (core.TerminalHandle, error) {
	t, err := s.existingClaudeLogin(id, login)
	if t == nil {
		return nil, err
	}
	return t, err
}

func (s *Service) existingClaudeLogin(id string, login bool) (*TerminalSession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		if session.claudeAccountID != id {
			continue
		}
		select {
		case <-session.done:
			continue
		default:
		}
		if session.kind == "claude-login" && login {
			return session, nil
		}
		if login || session.kind == "claude-login" {
			return nil, errors.New("请先结束此账号的登录或运行中的终端，再更改登录身份")
		}
	}
	return nil, nil
}

// Remove stops and deletes terminal session id from the manager.
func (s *Service) Remove(id string) {
	s.mu.Lock()
	session := s.sessions[id]
	s.mu.Unlock()
	tmuxName := ""
	if session != nil {
		tmuxName = session.tmuxSession
		// Keep its Claude account reserved until the old PTY has exited.
		session.close()
		s.mu.Lock()
		delete(s.sessions, id)
		s.mu.Unlock()
	}
	s.removePersistedTerminal(id)
	if tmuxName != "" {
		s.killGuestTmuxSession(tmuxName)
	}
}

// CloseAll terminates all running PTYs while preserving ended session history entries.
func (s *Service) CloseAll() {
	s.mu.Lock()
	sessions := make([]*TerminalSession, 0, len(s.sessions))
	for _, session := range s.sessions {
		sessions = append(sessions, session)
	}
	s.mu.Unlock()
	for _, session := range sessions {
		session.close()
	}
}

// CloseMismatchedProviderTerminals terminates live terminals whose provider binding
// no longer matches the active provider mode or provider ID so stale provider shells
// cannot outlive a switch back to official Claude subscriptions or another provider.
func (s *Service) CloseMismatchedProviderTerminals(activeMode, activeProviderID string) int {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	var targets []*TerminalSession
	for _, session := range s.sessions {
		if session == nil {
			continue
		}
		session.mu.Lock()
		closed := session.closed
		provID := session.providerID
		kind := session.kind
		acctID := session.claudeAccountID
		acctSrc := session.claudeAccountSource
		session.mu.Unlock()
		if closed {
			continue
		}
		mismatch := false
		if activeMode != "provider" || strings.TrimSpace(activeProviderID) == "" {
			if provID != "" {
				mismatch = true
			}
		} else {
			if provID != "" && provID != activeProviderID {
				mismatch = true
			} else if provID == "" && kind == "claude" && acctID == "" && acctSrc == "" {
				mismatch = true
			}
		}
		if mismatch {
			targets = append(targets, session)
		}
	}
	s.mu.Unlock()

	for _, session := range targets {
		tmuxName := session.tmuxSession
		session.close()
		s.removePersistedTerminal(session.id)
		if tmuxName != "" {
			s.killGuestTmuxSession(tmuxName)
		}
	}
	return len(targets)
}

// Close permanently shuts down terminal admission, kills active PTYs, and waits for background workers.
func (s *Service) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.CloseAll()
	// The final login-status observation also belongs to the session worker.
	_ = s.workers.Wait()
	_ = s.loginLinkEG.Wait()
	return nil
}

// CreateTerminal acquires the runtime operation lock and launches a new terminal session.
func (s *Service) CreateTerminal(input core.TerminalRequest) (core.TerminalHandle, error) {
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		return nil, core.ErrTerminalBusy
	}
	defer s.deps.Runtime.OpUnlock()
	return s.CreateTerminalLocked(input)
}

// CreateTerminalLocked launches a new terminal session while the caller holds the operation lock.
func (s *Service) CreateTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	t, err := s.createTerminalLocked(input)
	if t == nil {
		return nil, err
	}
	return t, err
}

func (s *Service) createTerminalLocked(input core.TerminalRequest) (core.TerminalHandle, error) {
	var sharedRecord *core.MobileRecord
	if input.SharedID != "" {
		if s.deps.Mobile == nil {
			return nil, errors.New("移动会话管理不可用")
		}
		record, err := s.deps.Mobile.MobileRecord(input.SharedID)
		if err != nil {
			return nil, err
		}
		sharedRecord = record
		if record.Archived || record.Deleted {
			return nil, errors.New("此会话已归档或删除，请先从已归档会话恢复")
		}
		// The guest can be unreadable or not yet started while its host PTY
		// already owns this conversation. A stale snapshot cannot start a copy.
		if existing := s.GetTerminal(record.TerminalID); existing != nil && existing.OwnsConversation() {
			return existing, nil
		}
		if existing := s.GetTerminal(record.TerminalID); existing != nil && existing.Summary()["closed"] == true {
			s.Remove(record.TerminalID)
		}
	}
	closing := s.closing()
	componentUpdate := s.guestUpdateRequired()
	command := s.claudeTerminalCommand()
	if closing {
		return nil, core.ErrTerminalsClosed
	}
	if sharedRecord != nil && (!core.SharedCLILauncher(command) || (sharedRecord.Launcher != "" && sharedRecord.Launcher != command)) {
		return nil, errors.New("主机启动命令与原会话不一致，请恢复原配置后重试")
	}
	if !s.vmRunning() || s.busy() {
		return nil, core.ErrTerminalNotReady
	}
	// Reject a full manager before opening project shares. Start checks again
	// atomically with process publication because shutdown can race this work.
	if input.Kind != "claude-login" {
		if err := s.CanStart(); err != nil {
			return nil, err
		}
	}
	if input.Kind != "" && input.Kind != "shell" && input.Kind != "claude" && input.Kind != "claude-login" {
		return nil, errors.New("终端类型无效")
	}
	managed := input.Kind == "claude" || input.Kind == "claude-login"
	if !managed && input.ClaudeAccountID != "" {
		return nil, errors.New("普通终端不能指定 Claude 账号")
	}
	// Login works even when the last project is disconnected or has moved.
	// It always runs from the guest home, without loading project settings.
	workspace := s.workspace()
	var err error
	if input.Kind != "claude-login" && s.deps.Projects != nil {
		workspace, err = s.deps.Projects.ConnectProject(input.Workspace, false)
		if err != nil {
			return nil, err
		}
	} else if input.Workspace != "" {
		workspace = input.Workspace
	}
	launchCommand := command
	if input.Kind == "claude" && !core.SharedCLILauncher(command) && s.deps.Projects != nil {
		directories, err := s.deps.Projects.ProjectAdditionalDirectories(workspace)
		if err != nil {
			return nil, err
		}
		for _, directory := range directories {
			launchCommand += " --add-dir " + shellescape.Quote(directory)
		}
	}
	var selection core.ClaudeSelection
	script := terminalScript(s.cliWorkspace(workspace), input.Kind, launchCommand)
	useCustomProvider := false
	var activeProvider core.ActiveProviderInfo
	if s.deps.Providers != nil && input.Kind != "claude-login" && input.ClaudeAccountID == "" && input.SharedID == "" {
		if info := s.deps.Providers.ActiveProvider(); info.Active {
			pCtx, pCancel := context.WithTimeout(s.lifetimeContext(), 12*time.Second)
			bridgeErr := s.deps.Providers.EnsureActiveBridge(pCtx)
			pCancel()
			if bridgeErr != nil && input.Kind == "claude" {
				if s.logger != nil {
					s.logger.Warn("ensure active provider bridge before terminal launch failed", "err", bridgeErr)
				}
				return nil, errors.New("自定义供应商桥接尚未就绪，请检查供应商设置或重启隔离环境后重试")
			}
			activeProvider = s.deps.Providers.ActiveProvider()
			if activeProvider.Active && activeProvider.GuestConfigDir != "" {
				useCustomProvider = true
			}
		}
	}
	if useCustomProvider {
		if input.Kind == "claude" {
			script = providerClaudeTerminalScript(s.cliWorkspace(workspace), launchCommand, activeProvider.GuestConfigDir)
		} else {
			script = providerShellTerminalScript(s.cliWorkspace(workspace), activeProvider.GuestConfigDir)
		}
	} else if !managed && s.deps.Accounts != nil {
		if shellSel := s.deps.Accounts.DefaultManagedShellAccount(workspace); shellSel.GuestID != "" && shellSel.GuestID != "default" {
			selection = shellSel
			script = managedShellTerminalScript(s.cliWorkspace(workspace), shellSel.GuestID, shellSel.Subject)
		}
	}
	var finished func()
	if !useCustomProvider && managed && s.deps.Accounts != nil {
		login := input.Kind == "claude-login"
		if sharedRecord != nil && sharedRecord.Terminal {
			selection = sharedRecord.Account
			if selection.ID != "" {
				if _, bindErr := s.deps.Accounts.ResolveActiveGuestAccount(selection.ID); bindErr != nil {
					return nil, bindErr
				}
			} else if selection.GuestID == "default" {
				if bindErr := s.deps.Accounts.DefaultAccountBindingError(); bindErr != nil {
					return nil, bindErr
				}
			}
		} else {
			selection, err = s.selectTerminalClaudeAccount(command, input.ClaudeAccountID, login, workspace)
		}
		if err != nil {
			return nil, err
		}
		if selection.ID != "" {
			if componentUpdate {
				return nil, core.ErrGuestUpdateRequired
			}
			if !core.ValidClaudeID(selection.ID) || !core.ValidClaudeGuestID(selection.GuestID) || (login && selection.GuestID == "default") {
				return nil, errors.New("Claude 账号 ID 无效")
			}
			if login && s.deps.Mobile != nil && s.deps.Mobile.HasActiveAccountTurn(selection.ID) {
				return nil, errors.New("请先结束该账号正在执行的移动 CLI 轮次，再重新登录")
			}
			if existing, conflict := s.ExistingClaudeLogin(selection.ID, login); existing != nil || conflict != nil {
				return existing, conflict
			}
			if !login && selection.Subject == "" {
				return nil, errors.New("Claude 账号状态已变化，请重试")
			}
			script = managedClaudeTerminalScript(s.cliWorkspace(workspace), launchCommand, selection.GuestID, selection.Subject, login)
			if login {
				accounts := s.deps.Accounts
				lifetime := s.lifetimeContext()
				selID := selection.ID
				finished = func() {
					ctx, cancel := context.WithTimeout(lifetime, claudeLoginConfirmTimeout)
					defer cancel()
					if confirmErr := accounts.ConfirmClaudeLogin(ctx, selID); confirmErr != nil {
						s.logger.Warn("confirm claude login after terminal exit failed", "account_id", selID, "err", confirmErr)
					}
				}
			}
		}
	}
	var conversation *core.MobileRecord
	if !useCustomProvider && input.Kind == "claude" && core.SharedCLILauncher(command) && s.deps.Mobile != nil {
		script, conversation, err = s.deps.Mobile.PrepareTerminalConversation(workspace, selection, input.SharedID)
		if err != nil {
			return nil, err
		}
	}
	sessionID := ""
	tmuxSession := ""
	if input.Kind != "claude-login" {
		sessionID = core.RandomToken()[:16]
		tmuxSession = tmuxSessionName(sessionID)
		script = wrapTmuxTerminalScript(tmuxSession, script)
	}
	if input.RequestContext != nil && s.deps.Mobile != nil && !s.deps.Mobile.MobileAuthorized(input.RequestContext) {
		return nil, core.ErrMobileLocked
	}
	providerID := ""
	if useCustomProvider {
		providerID = activeProvider.ID
	}
	cliSessionID := ""
	if conversation != nil {
		cliSessionID = conversation.ID
	}
	session, err := s.startSessionWithMetadata(sessionID, "", nil, workspace, input.Kind, selection, providerID, cliSessionID, tmuxSession, finished, func() (core.TerminalPTY, error) {
		file, _, startErr := s.startGuestTerminalPTY(script, 100, 30)
		return file, startErr
	})
	if err == nil && conversation != nil {
		session.SetConversation(conversation.ID, conversation.Connection)
		s.updatePersistedCLISession(session.id, conversation.ID)
		if saveErr := s.deps.Mobile.SaveMobileRecordTerminalID(conversation.ID, session.id); saveErr != nil {
			s.Remove(session.id)
			return nil, saveErr
		}
		s.deps.Mobile.PrepareCLIConnection(session, conversation.ID)
	}
	if err == nil && input.Kind == "claude" && selection.ID != "" && s.deps.Accounts != nil {
		s.deps.Accounts.NoteClaudeSelection(selection.ID, workspace)
	}
	return session, err
}

func (s *Service) selectTerminalClaudeAccount(command, requested string, login bool, workspace string) (core.ClaudeSelection, error) {
	parts, valid := core.MobileLaunchArgs(command, core.ClaudeSelection{})
	if !login && valid == nil && len(parts) == 2 && parts[0] == "ccs" {
		if requested != "" && requested != "auto" {
			return core.ClaudeSelection{}, errors.New("CCS 使用自己的配置，不能指定 LadyBox 账号")
		}
		return core.ClaudeSelection{}, nil
	}
	if s.deps.Accounts == nil {
		return core.ClaudeSelection{}, nil
	}
	return s.deps.Accounts.SelectTerminalClaudeAccount(command, requested, login, workspace)
}

// ReadClaudeGuestSnapshot queries guest Claude account login/plan metadata for account id.
func (s *Service) ReadClaudeGuestSnapshot(ctx context.Context, id string) (core.ClaudeGuestSnapshot, error) {
	return s.readClaudeGuestReport(ctx, id, claudeSnapshotCommand(id))
}

// ReadClaudeGuestUsage queries guest Claude account quota windows for id and verified subject hash.
func (s *Service) ReadClaudeGuestUsage(ctx context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
	if _, err := hex.DecodeString(subject); err != nil || len(subject) != 64 {
		return core.ClaudeGuestSnapshot{}, errors.New("Claude 账号身份无效")
	}
	return s.readClaudeGuestReport(ctx, id, claudeGuestReportCommand(id, subject))
}

func (s *Service) readClaudeGuestReport(ctx context.Context, id, command string) (core.ClaudeGuestSnapshot, error) {
	var snapshot core.ClaudeGuestSnapshot
	if !core.ValidClaudeGuestID(id) {
		return snapshot, errors.New("Claude 账号 ID 无效")
	}
	if s.deps.Guest == nil {
		return snapshot, errors.New("无法读取账号状态，请确认环境已启动并同步环境组件")
	}
	data, err := s.deps.Guest.Guest(ctx, command)
	if err != nil || json.Unmarshal(data, &snapshot) != nil {
		return snapshot, errors.New("无法读取账号状态，请确认环境已启动并同步环境组件")
	}
	return snapshot, nil
}

func claudeSnapshotCommand(id string) string {
	return claudeGuestReportCommand(id, "")
}

func claudeGuestReportCommand(id, subject string) string {
	command := "exec /usr/local/bin/ws-cli-account snapshot " + id
	if subject != "" {
		command = "exec /usr/local/bin/ws-cli-account usage " + id + " " + shellescape.Quote(subject)
	}
	if id == "default" {
		// Use the same login shell a regular terminal opens, including its
		// configured API/provider environment. Isolate startup banners from
		// the JSON output and keep the probe outside every shared project.
		command = `set -o pipefail; cd "$HOME" && env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 /bin/bash -lic ` +
			shellescape.Quote(`printf '\nWS_CLI_SNAPSHOT '; `+command) +
			` | sed -n 's/^WS_CLI_SNAPSHOT //p'`
	}
	return command
}

func managedShellTerminalScript(workspace, accountID, subject string) string {
	body := `export WS_CLI_ACCOUNT_ID=` + shellescape.Quote(accountID) +
		` WS_CLI_SUBJECT=` + shellescape.Quote(subject) + `; ` +
		`export CLAUDE_CONFIG_DIR="$HOME/.local/share/workbench/claude-accounts/$WS_CLI_ACCOUNT_ID/config"; ` +
		`export PATH="/usr/local/lib/ws-cli-bin:$PATH"; exec bash -i`
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 bash -lic " + shellescape.Quote(body)
}

func managedClaudeTerminalScript(workspace, command, accountID, subject string, login bool) string {
	if login {
		return "cd \"$HOME\" && exec /usr/local/bin/ws-cli-account login " + shellescape.Quote(accountID)
	}
	// The interactive shell still interprets the user's saved command and
	// remains useful when Claude exits. The shim scopes subsequent invocations
	// in this shell to the same official CLI profile.
	env := `export WS_CLI_ACCOUNT_ID=` + shellescape.Quote(accountID) +
		` WS_CLI_SUBJECT=` + shellescape.Quote(subject) + "; "
	if accountID != "default" {
		env += `export CLAUDE_CONFIG_DIR="$HOME/.local/share/workbench/claude-accounts/$WS_CLI_ACCOUNT_ID/config"; `
	}
	env += `export PATH="/usr/local/lib/ws-cli-bin:$PATH"; `
	body := env + `eval "$WS_TERMINAL_COMMAND"; unset WS_TERMINAL_COMMAND; exec bash -i`
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 WS_TERMINAL_COMMAND=" +
		shellescape.Quote(command) + " bash -lic " + shellescape.Quote(body)
}

// TerminalScript builds the guest shell script for opening a workspace terminal or Claude launcher.
// The saved command is interpreted only by the guest's interactive shell.
// Reconnecting a viewer never executes it again; exiting Claude leaves a shell.
func TerminalScript(workspace, kind, command string) string {
	return terminalScript(workspace, kind, command)
}

func terminalScript(workspace, kind, command string) string {
	prefix := "cd " + shellescape.Quote(workspace) + " && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 "
	if kind != "claude" {
		return prefix + "bash -l"
	}
	return prefix + "WS_TERMINAL_COMMAND=" + shellescape.Quote(command) + " bash -lic " + shellescape.Quote("eval \"$WS_TERMINAL_COMMAND\"; unset WS_TERMINAL_COMMAND; exec bash -il")
}

// providerEnvExports loads provider runtime environment (including the ephemeral bridge token)
// inside the guest shell from /etc/workbench/ide-account.env using strict KEY=VALUE data parsing
// (never shell `source`/`.`) instead of passing bridge_token via host ssh or guest tmux argv.
// It installs a POSIX sh `claude` wrapper under $HOME/.local/share/workbench/provider-bin
// (prepended to PATH so zsh/sh subshells inherit it) and exports a Bash `claude` function
// delegating to it so every subsequent `claude` invocation clears all stale provider variables
// and reloads the current rotated bridge_token / active account cleanly.
func providerEnvExports(guestConfigDir string) string {
	var b strings.Builder
	b.WriteString(`_ws_load_provider_env() { local _f=/etc/workbench/ide-account.env _cr _line _k _v _seen_prov="" _seen_acct=""; [ -r "$_f" ] && [ ! -L "$_f" ] || return 1; _cr="$(printf '\r')"; while IFS= read -r _line || [ -n "$_line" ]; do _line="${_line%"$_cr"}"; case "$_line" in ''|\#*) continue ;; *=*) ;; *) continue ;; esac; _k="${_line%%=*}"; _v="${_line#*=}"; case "$_k" in ''|*[!A-Za-z0-9_]*) continue ;; esac; case "$_v" in \'*\') _v="${_v#\'}"; _v="${_v%\'}" ;; \"*\") _v="${_v#\"}"; _v="${_v%\"}" ;; esac; if [ "$_k" = "IDE_PROVIDER_ID" ]; then _seen_prov="$_v"; continue; fi; if [ "$_k" = "IDE_ACCOUNT_ID" ]; then _seen_acct="$_v"; continue; fi; case "$_k" in CLAUDE_CONFIG_DIR|ANTHROPIC_*|CLAUDE_CODE_*|API_TIMEOUT_MS|MAX_THINKING_TOKENS|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING|DISABLE_AUTOUPDATER|DISABLE_BUG_COMMAND) ;; *) continue ;; esac; export "$_k=$_v"; done < "$_f"; if [ -z "$_seen_prov" ] && [ -n "$_seen_acct" ] && [ "$_seen_acct" != "default" ]; then unset CLAUDE_CONFIG_DIR; return 2; fi; return 0; }; export -f _ws_load_provider_env; `)
	if dir := strings.TrimPrefix(strings.TrimSpace(guestConfigDir), "/"); dir != "" {
		b.WriteString(`export WS_PROVIDER_CONFIG_DIR="$HOME/"` + shellescape.Quote(dir) + `; `)
	}
	b.WriteString(`if _ws_load_provider_env; then if [ -z "${CLAUDE_CONFIG_DIR:-}" ] && [ -n "${WS_PROVIDER_CONFIG_DIR:-}" ]; then export CLAUDE_CONFIG_DIR="$WS_PROVIDER_CONFIG_DIR"; fi; fi; `)
	b.WriteString(`_ws_pbin="$HOME/.local/share/workbench/provider-bin"; `)
	b.WriteString(`if [ ! -L "$_ws_pbin" ] && mkdir -p "$_ws_pbin" 2>/dev/null && chmod 700 "$_ws_pbin" 2>/dev/null; then `)
	b.WriteString(`if [ ! -L "$_ws_pbin/claude" ]; then `)
	b.WriteString(`_ws_ptmp="$(mktemp "$_ws_pbin/.claude.XXXXXX" 2>/dev/null || true)"; `)
	b.WriteString(`if [ -n "$_ws_ptmp" ]; then printf '%s' ` + shellescape.Quote(providerClaudeShimScript) + ` >"$_ws_ptmp" && chmod 700 "$_ws_ptmp" && mv -f "$_ws_ptmp" "$_ws_pbin/claude" || rm -f "$_ws_ptmp"; fi; `)
	b.WriteString(`fi; `)
	b.WriteString(`if [ ! -L "$_ws_pbin/bashrc" ]; then `)
	b.WriteString(`_ws_rtmp="$(mktemp "$_ws_pbin/.bashrc.XXXXXX" 2>/dev/null || true)"; `)
	b.WriteString(`if [ -n "$_ws_rtmp" ]; then printf '%s' ` + shellescape.Quote(providerBashRCScript) + ` >"$_ws_rtmp" && chmod 600 "$_ws_rtmp" && mv -f "$_ws_rtmp" "$_ws_pbin/bashrc" || rm -f "$_ws_rtmp"; fi; `)
	b.WriteString(`fi; `)
	b.WriteString(`_ws_zdot="$_ws_pbin/zdotdir"; `)
	b.WriteString(`if [ ! -L "$_ws_zdot" ] && mkdir -p "$_ws_zdot" 2>/dev/null && chmod 700 "$_ws_zdot" 2>/dev/null; then `)
	for _, zf := range []struct {
		name    string
		content string
	}{
		{".zshenv", providerZshenvScript},
		{".zprofile", providerZprofileScript},
		{".zshrc", providerZshrcScript},
		{".zlogin", providerZloginScript},
		{".zlogout", providerZlogoutScript},
	} {
		b.WriteString(`if [ ! -L "$_ws_zdot/` + zf.name + `" ]; then `)
		b.WriteString(`_ws_ztmp="$(mktemp "$_ws_zdot/` + zf.name + `.XXXXXX" 2>/dev/null || true)"; `)
		b.WriteString(`if [ -n "$_ws_ztmp" ]; then printf '%s' ` + shellescape.Quote(zf.content) + ` >"$_ws_ztmp" && chmod 600 "$_ws_ztmp" && mv -f "$_ws_ztmp" "$_ws_zdot/` + zf.name + `" || rm -f "$_ws_ztmp"; fi; `)
		b.WriteString(`fi; `)
	}
	b.WriteString(`if [ -n "${ZDOTDIR:-}" ] && [ "$ZDOTDIR" != "$_ws_zdot" ]; then export _WS_ORIG_ZDOTDIR="$ZDOTDIR"; fi; `)
	b.WriteString(`export ZDOTDIR="$_ws_zdot"; `)
	b.WriteString(`fi; unset _ws_zdot _ws_ztmp; `)
	b.WriteString(`_ws_clean_path=""; _ws_rest="$PATH:"; while [ -n "$_ws_rest" ]; do _ws_seg="${_ws_rest%%:*}"; _ws_rest="${_ws_rest#*:}"; _ws_dir="$_ws_seg"; while [ "$_ws_dir" != "/" ] && [ "${_ws_dir%/}" != "$_ws_dir" ]; do _ws_dir="${_ws_dir%/}"; done; [ "$_ws_dir" = "$_ws_pbin" ] && continue; if [ -z "$_ws_clean_path" ]; then _ws_clean_path="$_ws_seg"; else _ws_clean_path="$_ws_clean_path:$_ws_seg"; fi; done; export PATH="$_ws_pbin${_ws_clean_path:+:$_ws_clean_path}"; unset _ws_clean_path _ws_rest _ws_seg _ws_dir; `)
	b.WriteString(`fi; `)
	b.WriteString(`claude() { if [ "${_WS_CLAUDE_SHIM_ACTIVE:-0}" = "1" ]; then command claude "$@"; return $?; fi; local _shim="$HOME/.local/share/workbench/provider-bin/claude"; if [ -x "$_shim" ] && [ ! -L "$_shim" ]; then "$_shim" "$@"; return $?; fi; ( unset ` + providerUnsetVars + ` ${!ANTHROPIC_@} ${!CLAUDE_CODE_@}; _ws_load_provider_env; local _rc=$?; if [ "$_rc" -eq 2 ]; then printf '%s\n' "ladybox: 已切回官方订阅账号，当前供应商终端缺少账号独立隔离环境；为防封号风险已阻止直接启动 claude，请重新打开终端。" >&2; exit 1; elif [ "$_rc" -eq 0 ] && [ -z "${CLAUDE_CONFIG_DIR:-}" ] && [ -n "${WS_PROVIDER_CONFIG_DIR:-}" ]; then export CLAUDE_CONFIG_DIR="$WS_PROVIDER_CONFIG_DIR"; fi; exec command claude "$@"; ); }; export -f claude; `)
	return b.String()
}

func providerShellTerminalScript(workspace, guestConfigDir string) string {
	body := providerEnvExports(guestConfigDir) + providerInteractiveBashExec
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 bash -lic " + shellescape.Quote(body)
}

func providerClaudeTerminalScript(workspace, command, guestConfigDir string) string {
	body := providerEnvExports(guestConfigDir) + `eval "$WS_TERMINAL_COMMAND"; unset WS_TERMINAL_COMMAND; ` + providerInteractiveBashExec
	return "cd " + shellescape.Quote(workspace) +
		" && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 WS_TERMINAL_COMMAND=" +
		shellescape.Quote(command) + " bash -lic " + shellescape.Quote(body)
}
