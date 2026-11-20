package browser

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ReadFavorites loads the persisted favorites and folders from the runtime profile.
func (s *Service) ReadFavorites() (core.Favorites, error) {
	f := core.Favorites{Items: []core.Favorite{}, Folders: []core.FavoriteFolder{}}
	profile := ""
	if s.deps.Runtime != nil {
		profile = s.deps.Runtime.Profile()
	}
	b, err := os.ReadFile(filepath.Join(profile, "favorites.json"))
	if os.IsNotExist(err) {
		return f, nil
	}
	if err != nil {
		return f, errors.New("无法读取收藏，请检查配置目录权限")
	}
	if json.Unmarshal(b, &f) != nil {
		return f, errors.New("收藏文件无法读取，请保留文件并修复后重试")
	}
	if f.Items == nil {
		f.Items = []core.Favorite{}
	}
	if f.Folders == nil {
		f.Folders = []core.FavoriteFolder{}
	}
	return f, nil
}

func (s *Service) serveFavorites(c *gin.Context) {
	var change *core.FavoriteChange
	if c.Request.Method == http.MethodPost {
		change = &core.FavoriteChange{}
		if !core.ReadJSON(c, change) {
			return
		}
	}
	f, err := s.ChangeFavorites(change)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, f)
}

// ChangeFavorites atomically reads, optionally updates, and persists favorites.
// Read and modify the latest host collection under the same lock on both clients.
func (s *Service) ChangeFavorites(input *core.FavoriteChange) (core.Favorites, error) {
	s.favoritesMu.Lock()
	defer s.favoritesMu.Unlock()
	f, err := s.ReadFavorites()
	if err != nil || input == nil {
		return f, err
	}
	input.Title = strings.TrimSpace(input.Title)
	input.URL = strings.TrimSpace(input.URL)
	itemIndex := slices.IndexFunc(f.Items, func(item core.Favorite) bool { return item.ID == input.ID })
	folderIndex := slices.IndexFunc(f.Folders, func(folder core.FavoriteFolder) bool { return folder.ID == input.ID })
	switch input.Action {
	case "save", "save_folder":
		if input.Title == "" || len(input.Title) > 1000 {
			return f, errors.New("请输入名称；名称过长时请缩短后重试")
		}
		if input.Action == "save_folder" {
			if input.ID == "" {
				f.Folders = append(f.Folders, core.FavoriteFolder{ID: core.RandomToken()[:24], Title: input.Title})
			} else if folderIndex >= 0 {
				f.Folders[folderIndex].Title = input.Title
			} else {
				return f, errors.New("收藏夹已不存在，请重新打开收藏夹")
			}
			break
		}
		u, parseErr := url.Parse(input.URL)
		if parseErr != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || len(input.URL) > 16384 {
			return f, errors.New("收藏地址须为不含用户名和密码的 HTTP(S) 网址")
		}
		if input.FolderID != "" && !slices.ContainsFunc(f.Folders, func(folder core.FavoriteFolder) bool { return folder.ID == input.FolderID }) {
			return f, errors.New("所选收藏夹已不存在，请重新选择")
		}
		if input.ID == "" {
			// Repeated clicks on a page's star update its existing favorite.
			itemIndex = slices.IndexFunc(f.Items, func(item core.Favorite) bool { return item.URL == input.URL })
			if itemIndex >= 0 {
				input.ID = f.Items[itemIndex].ID
			} else {
				input.ID = core.RandomToken()[:24]
			}
		} else if itemIndex < 0 {
			return f, errors.New("收藏已不存在，请重新打开收藏夹")
		}
		item := core.Favorite{ID: input.ID, Title: input.Title, URL: input.URL, FolderID: input.FolderID}
		if itemIndex < 0 {
			f.Items = append(f.Items, item)
		} else {
			f.Items[itemIndex] = item
		}
	case "delete":
		if itemIndex >= 0 {
			f.Items = slices.Delete(f.Items, itemIndex, itemIndex+1)
		}
	case "delete_folder":
		if folderIndex >= 0 {
			f.Folders = slices.Delete(f.Folders, folderIndex, folderIndex+1)
			for i := range f.Items {
				if f.Items[i].FolderID == input.ID {
					f.Items[i].FolderID = ""
				}
			}
		}
	default:
		return f, errors.New("未知收藏操作")
	}
	profile := ""
	if s.deps.Runtime != nil {
		profile = s.deps.Runtime.Profile()
	}
	if err := core.WritePrivate(filepath.Join(profile, "favorites.json"), f); err != nil {
		return f, errors.New("收藏未能保存，请检查磁盘空间和权限后重试")
	}
	return f, nil
}
