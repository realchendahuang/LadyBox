package files

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) savedBrowserDownloads(c *gin.Context) {
	s.ServeSavedDownloads(c)
}

// ServeSavedDownloads writes the list of persistently recorded host downloads to c.
func (s *Service) ServeSavedDownloads(c *gin.Context) {
	profile := ""
	if s.deps.Runtime != nil {
		profile = s.deps.Runtime.Profile()
	}
	ServeSavedDownloadsForProfile(c, profile)
}

// ServeSavedDownloadsForProfile reads up to 100 saved download receipts from profile.
func ServeSavedDownloadsForProfile(c *gin.Context, profile string) {
	entries, err := os.ReadDir(filepath.Join(profile, "browser-downloads"))
	if err != nil && !os.IsNotExist(err) {
		core.AbortError(c, http.StatusInternalServerError, "无法读取已保存的位置")
		return
	}
	records := []core.SavedDownload{}
	for _, entry := range entries {
		name := entry.Name()
		if len(name) != 41 {
			continue
		}
		if saved, err := core.ReadSavedDownload(profile, name[:36]); err == nil {
			records = append(records, saved)
		}
	}
	sort.Slice(records, func(i, j int) bool { return records[i].SavedAt.After(records[j].SavedAt) })
	if len(records) > 100 {
		records = records[:100]
	}
	c.JSON(http.StatusOK, records)
}

// BrowserFile executes a native save, open, or reveal action for download id.
// BrowserFile is called by native dialogs, which supply the chosen path. HTTP
// clients can stream known downloads but cannot supply an arbitrary host path.
func BrowserFile(configPath, action, id, destination string) (core.SavedDownload, error) {
	return BrowserFileForConnection(configPath, "", action, id, destination)
}

// BrowserFileForConnection executes a native save, open, or reveal action for
// download id scoped to connectionID over the local controller IPC socket.
func BrowserFileForConnection(configPath, connectionID, action, id, destination string) (core.SavedDownload, error) {
	var result core.SavedDownload
	if !core.IsValidBrowserFileID(id) || (action != "save" && action != "open" && action != "reveal") {
		return result, errors.New("下载操作无效")
	}
	client, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return result, err
	}
	defer client.Close()
	client.Client.Timeout = 30 * time.Minute
	entry, _ := url.Parse(client.Launch.URL)
	status, err := client.Call(http.MethodPost, "/api/session", map[string]string{"token": entry.Fragment}, nil)
	if err != nil || status != http.StatusOK {
		return result, errors.New("无法连接下载会话")
	}
	connection, err := client.BindConnection(connectionID)
	if err != nil {
		return result, err
	}
	profile := filepath.Dir(configPath)
	if connection.DesktopGateway && connection.Mode == "local" {
		profile = filepath.Dir(profile)
	}
	saveProfile, err := core.ClientDownloadProfile(profile, connection)
	if err != nil {
		return result, err
	}
	var item core.BrowserDownloadInfo
	if connection.Mode == "remote" && action != "save" {
		saved, readErr := core.ReadSavedDownload(saveProfile, id)
		if readErr != nil || saved.InstanceID != connection.InstanceID {
			return result, errors.New("请先将文件另存为到本机，再打开或显示所在位置")
		}
		result = saved
	} else {
		status, err = client.Call(http.MethodGet, "/api/browser/files/downloads/"+id, nil, &item)
		if err != nil || status != http.StatusOK {
			return result, errors.New("下载文件不可用，请确认 Cage 已解锁且下载已完成")
		}
		result = core.SavedDownload{ID: id, Name: item.Name, Path: item.Path}
		if connection.Mode == "remote" {
			result.Path = ""
			result.InstanceID = connection.InstanceID
		}
	}
	if action == "save" {
		if !filepath.IsAbs(destination) || filepath.Base(destination) == "." {
			return result, errors.New("保存位置无效")
		}
		parent, resolveErr := filepath.EvalSymlinks(filepath.Dir(destination))
		if resolveErr != nil {
			return result, errors.New("所选保存文件夹已不可用")
		}
		destination = filepath.Join(parent, filepath.Base(destination))
		request, _ := http.NewRequest(http.MethodGet, client.Origin+"/api/browser/files/downloads/"+id+"/content", nil)
		request.Header.Set("Origin", client.Origin)
		client.Client.Timeout = 30 * time.Minute
		response, err := client.Client.Do(request)
		if err != nil {
			return result, errors.New("无法读取下载文件，请重试")
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return result, errors.New("下载源文件已不可用，请从原网页重新下载")
		}
		if err = saveDownloadedStream(destination, response.Body, response.ContentLength); err != nil {
			return result, err
		}
		result.Path = destination
		result.Name = filepath.Base(destination)
		if err = core.RememberDownload(saveProfile, result, false); err != nil {
			return result, err
		}
	} else {
		file, err := openDownloadedFile(result.Path)
		if err != nil {
			return result, errors.New("文件已移动、删除或无法访问")
		}
		_ = file.Close()
		if err = openHostFile(result.Path, action); err != nil {
			return result, err
		}
	}
	return result, nil
}

func saveDownloadedStream(destination string, source io.Reader, size int64) error {
	if existing, err := os.Lstat(destination); err == nil && !existing.Mode().IsRegular() {
		return errors.New("请选择普通文件保存位置")
	}
	temporary, err := os.CreateTemp(filepath.Dir(destination), ".cage-download-*.part")
	if err != nil {
		return errors.New("无法写入所选文件夹")
	}
	defer os.Remove(temporary.Name())
	count, err := io.Copy(temporary, source)
	if err == nil && size >= 0 && count != size {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = temporary.Sync()
	}
	closeErr := temporary.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return errors.New("保存未完成，原文件未覆盖；请检查空间或连接后重试")
	}
	if err = os.Rename(temporary.Name(), destination); err != nil {
		return errors.New("无法保存到所选位置，原文件未覆盖")
	}
	return nil
}
