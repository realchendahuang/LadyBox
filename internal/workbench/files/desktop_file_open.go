package files

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	pathpkg "path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Resolve a guest path against directory grants, never against the host root.
// Both lexical traversal and a host-side symlink out of the project are denied.
func resolveProjectFilePath(guest string, projects []string) (string, error) {
	if !pathpkg.IsAbs(guest) || pathpkg.Clean(guest) != guest || strings.ContainsAny(guest, "\x00\\") {
		return "", errors.New("文件位置无效")
	}
	for _, project := range projects {
		root := strings.TrimRight(core.GuestPath(project), "/")
		if guest != root && !strings.HasPrefix(guest, root+"/") {
			continue
		}
		hostRoot, err := filepath.EvalSymlinks(project)
		if err != nil {
			continue
		}
		target, err := filepath.EvalSymlinks(filepath.Join(hostRoot, filepath.FromSlash(strings.TrimPrefix(guest, root))))
		if err != nil {
			return "", errors.New("文件已移动、删除或无法访问")
		}
		relative, err := filepath.Rel(hostRoot, target)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || filepath.IsAbs(relative) {
			return "", errors.New("文件指向 LadyBox 项目目录之外，无法打开")
		}
		info, err := os.Stat(target)
		if err != nil || (!info.Mode().IsRegular() && !info.IsDir()) {
			return "", errors.New("请选择 LadyBox 项目中的普通文件或文件夹")
		}
		return target, nil
	}
	return "", errors.New("只能打开 LadyBox 项目目录中的文件和文件夹")
}

func (s *Service) resolveDesktopProjectFile(guest string, projects []string) (string, error) {
	if pathpkg.Clean(guest) != guest || strings.ContainsAny(guest, "\x00\\") {
		return "", errors.New("文件位置无效")
	}
	for _, project := range projects {
		roots := []string{core.GuestPath(project)}
		if s.deps.Projects != nil {
			roots = []string{s.deps.Projects.CLIWorkspace(project), core.GuestPath(project)}
		}
		for _, root := range roots {
			root = strings.TrimRight(root, "/")
			if !core.CLIWorkspaceWithin(guest, root, false) {
				continue
			}
			mapped := strings.TrimRight(core.GuestPath(project), "/") + guest[len(root):]
			return resolveProjectFilePath(mapped, []string{project})
		}
	}
	return resolveProjectFilePath(guest, projects)
}

func (s *Service) desktopFileOpenAction(c *gin.Context) {
	var input DesktopFileOpenActionRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !core.IsValidBrowserFileID(input.ID) || (input.Stage != "claim" && input.Stage != "complete") {
		core.AbortError(c, http.StatusBadRequest, "文件打开请求无效")
		return
	}
	if !s.FileTargetReady("desktop", "") {
		core.AbortError(c, http.StatusConflict, "环境尚未就绪")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Minute)
	defer cancel()
	body, _ := json.Marshal(input)
	result, err := s.GuestFiles(ctx, "desktop", http.MethodPost, "/open-"+input.Stage, bytes.NewReader(body), "")
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if input.Stage == "complete" || result["handled"] == true {
		c.JSON(http.StatusOK, result)
		return
	}
	guest, _ := result["path"].(string)
	action, _ := result["action"].(string)
	var target string
	if message, _ := result["error"].(string); message != "" {
		err = errors.New(message)
	} else if action != "open" && action != "reveal" {
		err = errors.New("文件打开操作无效")
	} else {
		var projects []string
		if s.deps.Projects == nil {
			err = errors.New("项目目录解析服务不可用")
		} else {
			projects, err = s.deps.Projects.ProjectPaths()
		}
		if err == nil {
			target, err = s.resolveDesktopProjectFile(guest, projects)
		}
	}
	if err != nil {
		body, _ = json.Marshal(map[string]string{"id": input.ID, "error": err.Error()})
		cleanup, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancelCleanup()
		_, _ = s.GuestFiles(cleanup, "desktop", http.MethodPost, "/open-complete", bytes.NewReader(body), "")
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, DesktopFileOpenResponse{ID: input.ID, Path: target, Action: action})
}

// DesktopFileForConnection consumes one pending app request over the local controller IPC.
// The web bridge supplies only an opaque ID; the authenticated local controller owns its path.
func DesktopFileForConnection(configPath, connectionID, id string) (map[string]any, error) {
	if !core.IsValidBrowserFileID(id) {
		return nil, errors.New("文件打开标识无效")
	}
	client, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return nil, err
	}
	defer client.Close()
	entry, _ := url.Parse(client.Launch.URL)
	status, err := client.Call(http.MethodPost, "/api/session", map[string]string{"token": entry.Fragment}, nil)
	if err != nil || status != http.StatusOK {
		return nil, errors.New("无法连接文件操作会话")
	}
	connection, err := client.BindConnection(connectionID)
	if err != nil {
		return nil, err
	}
	var request DesktopFileOpenResponse
	err = desktopOpenCall(client, map[string]string{"id": id, "stage": "claim"}, &request)
	if err != nil {
		return nil, err
	}
	if request.Handled {
		return map[string]any{"handled": true}, nil
	}
	if connection.Mode == "remote" {
		err = errors.New("此文件位于远程环境，请先在下载列表中保存到本机")
	} else if request.ID != id || !filepath.IsAbs(request.Path) || (request.Action != "open" && request.Action != "reveal") {
		err = errors.New("文件打开响应无效")
	} else {
		err = openHostFile(request.Path, request.Action)
	}
	message := ""
	if err != nil {
		message = err.Error()
	}
	completeErr := desktopOpenCall(client, map[string]string{"id": id, "stage": "complete", "error": message}, nil)
	if err != nil {
		return nil, err
	}
	if completeErr != nil {
		return nil, completeErr
	}
	return map[string]any{"ok": true}, nil
}

func desktopOpenCall(client *core.ControllerClient, input map[string]string, output any) error {
	body, _ := json.Marshal(input)
	request, _ := http.NewRequest(http.MethodPost, client.Origin+"/api/input/files/desktop/open", bytes.NewReader(body))
	request.Header.Set("Origin", client.Origin)
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Client.Do(request)
	if err != nil {
		return errors.New("文件操作连接已中断，请重新打开")
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 65537))
	if err != nil || len(data) > 65536 {
		return errors.New("文件操作响应无效")
	}
	if response.StatusCode != http.StatusOK {
		var apiErr core.APIError
		if json.Unmarshal(data, &apiErr) == nil && strings.TrimSpace(apiErr.Error) != "" {
			return errors.New(apiErr.Error)
		}
		message := strings.TrimSpace(string(data))
		if message == "" {
			message = "文件打开请求已失效，请重新操作"
		}
		return errors.New(message)
	}
	if output != nil && json.Unmarshal(data, output) != nil {
		return errors.New("文件操作响应无效")
	}
	return nil
}

func windowsExplorerSelectCmdLine(path string) string {
	// explorer.exe parses /select,"<path>" correctly even when <path> contains
	// spaces or commas, whereas passing "/select,"+path as one argv element causes
	// Go to quote the entire argument ("/select,C:\My Docs\a.txt") which explorer ignores.
	clean := strings.ReplaceAll(path, `"`, `\"`)
	return `explorer.exe /select,"` + clean + `"`
}

func hostFileCommand(platform, path, action string, directory bool) *exec.Cmd {
	switch platform {
	case "darwin":
		if action == "reveal" {
			return exec.Command("/usr/bin/open", "-R", "--", path)
		}
		return exec.Command("/usr/bin/open", "--", path)
	case "windows":
		if action == "reveal" {
			cmd := exec.Command("explorer.exe", "/select,", path)
			applyWindowsRevealCmdLine(cmd, windowsExplorerSelectCmdLine(path))
			return cmd
		}
		if directory {
			return exec.Command("explorer.exe", path)
		}
		return exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", path)
	default:
		if action == "reveal" {
			uri := (&url.URL{Scheme: "file", Path: filepath.ToSlash(path)}).String()
			return exec.Command("gdbus", "call", "--session", "--dest", "org.freedesktop.FileManager1", "--object-path", "/org/freedesktop/FileManager1", "--method", "org.freedesktop.FileManager1.ShowItems", "[\""+uri+"\"]", "")
		}
		return exec.Command("gio", "open", path)
	}
}

var (
	// Executable, script, installer, and OS launcher extensions must never be
	// directly executed via action="open"; downgrade safely to "reveal".
	blockedOpenFileExtensions = map[string]struct{}{
		".command": {}, ".terminal": {}, ".tool": {}, ".webloc": {}, ".inetloc": {}, ".fileloc": {},
		".app": {}, ".pkg": {}, ".mpkg": {}, ".dmg": {}, ".iso": {}, ".sparseimage": {}, ".sparsebundle": {},
		".workflow": {}, ".action": {}, ".scpt": {}, ".scptd": {}, ".applescript": {}, ".osax": {},
		".prefpane": {}, ".qlgenerator": {}, ".kext": {}, ".mobileconfig": {},
		".sh": {}, ".bash": {}, ".zsh": {}, ".csh": {}, ".ksh": {}, ".fish": {}, ".dash": {},
		".desktop": {}, ".run": {}, ".bin": {}, ".elf": {}, ".out": {}, ".appimage": {},
		".deb": {}, ".rpm": {}, ".flatpak": {}, ".flatpakref": {}, ".snap": {},
		".bat": {}, ".cmd": {}, ".ps1": {}, ".psm1": {}, ".psd1": {}, ".ps1xml": {},
		".vbs": {}, ".vbe": {}, ".vb": {}, ".vba": {},
		".js": {}, ".jse": {}, ".ws": {}, ".wsc": {}, ".wsf": {}, ".wsh": {}, ".hta": {},
		".lnk": {}, ".url": {}, ".scf": {}, ".pif": {}, ".cpl": {},
		".exe": {}, ".com": {}, ".msi": {}, ".msp": {}, ".mst": {}, ".msix": {}, ".appx": {},
		".scr": {}, ".dll": {}, ".ocx": {}, ".sys": {}, ".reg": {}, ".inf": {}, ".chm": {},
		".jar": {}, ".jnlp": {}, ".ade": {}, ".adp": {}, ".mde": {}, ".msc": {},
		".application": {}, ".gadget": {}, ".settingcontent-ms": {}, ".library-ms": {},
	}
	blockedOpenDirExtensions = map[string]struct{}{
		".app": {}, ".pkg": {}, ".mpkg": {}, ".workflow": {}, ".action": {}, ".scptd": {},
		".prefpane": {}, ".kext": {}, ".bundle": {}, ".framework": {}, ".plugin": {},
		".appex": {}, ".xpc": {}, ".qlgenerator": {}, ".mdimporter": {}, ".saver": {}, ".wdgt": {},
	}
	execHostFileCommand = defaultExecHostFileCommand
)

func effectiveHostFileAction(path, action string, info os.FileInfo) string {
	if action != "open" || info == nil {
		return action
	}
	ext := strings.ToLower(filepath.Ext(strings.TrimRight(path, "/\\")))
	if info.IsDir() {
		if _, blocked := blockedOpenDirExtensions[ext]; blocked {
			return "reveal"
		}
		return "open"
	}
	if _, blocked := blockedOpenFileExtensions[ext]; blocked {
		return "reveal"
	}
	if info.Mode().Perm()&0o111 != 0 {
		return "reveal"
	}
	return "open"
}

func defaultExecHostFileCommand(path, action string, directory bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	command := hostFileCommand(runtime.GOOS, path, action, directory)
	cmd := exec.CommandContext(ctx, command.Path, command.Args[1:]...)
	if runtime.GOOS == "windows" && action == "reveal" {
		applyWindowsRevealCmdLine(cmd, windowsExplorerSelectCmdLine(path))
	}
	host.HideCommandWindow(cmd)
	if err := cmd.Run(); err != nil {
		if runtime.GOOS != "linux" || action != "reveal" {
			return errors.New("无法打开本机文件或文件管理器，请检查默认应用和文件权限")
		}
		fallback := exec.CommandContext(ctx, "gio", "open", filepath.Dir(path))
		if fallback.Run() != nil {
			return errors.New("无法打开本机文件管理器，请检查桌面环境和文件权限")
		}
	}
	return nil
}

func openVerifiedHostFile(file *os.File, path, action string) error {
	if file == nil {
		return errors.New("文件已移动、删除或无法访问")
	}
	verifiedInfo, err := file.Stat()
	if err != nil || !verifiedInfo.Mode().IsRegular() {
		return errors.New("文件已移动、删除或无法访问")
	}
	effectiveAction := effectiveHostFileAction(path, action, verifiedInfo)
	// Re-verify immediately before exec while holding the verified descriptor
	// open so a symlink swap or mode change cannot slip through TOCTOU.
	currentInfo, err := os.Lstat(path)
	if err != nil || currentInfo.Mode()&os.ModeSymlink != 0 || !currentInfo.Mode().IsRegular() || !os.SameFile(verifiedInfo, currentInfo) {
		return errors.New("文件已移动、删除或包含符号链接，无法访问")
	}
	if effectiveHostFileAction(path, action, currentInfo) != effectiveAction {
		effectiveAction = "reveal"
	}
	return execHostFileCommand(path, effectiveAction, false)
}

func openHostFile(path, action string) error {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || (!info.Mode().IsRegular() && !info.IsDir()) {
		return errors.New("文件已移动、删除或无法访问")
	}
	if info.Mode().IsRegular() {
		file, openErr := openDownloadedFile(path)
		if openErr != nil {
			return errors.New("文件已移动、删除或无法访问")
		}
		defer file.Close()
		return openVerifiedHostFile(file, path, action)
	}
	effectiveAction := effectiveHostFileAction(path, action, info)
	currentInfo, err := os.Lstat(path)
	if err != nil || currentInfo.Mode()&os.ModeSymlink != 0 || !currentInfo.IsDir() || !os.SameFile(info, currentInfo) {
		return errors.New("文件已移动、删除或无法访问")
	}
	return execHostFileCommand(path, effectiveAction, true)
}
