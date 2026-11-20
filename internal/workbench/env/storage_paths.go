package env

import (
	"errors"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) validateStoragePlacement(directory string) error {
	target, err := cage.StoragePhysicalPath(directory)
	if err != nil {
		return err
	}
	projects, err := s.projectPaths()
	if err != nil {
		return err
	}
	for _, project := range projects {
		physical, err := cage.StoragePhysicalPath(project)
		if err != nil {
			return err
		}
		if cage.StoragePathsOverlap(physical, target) {
			return errors.New("环境存储目录与已共享的项目重叠，请选择项目以外的专用文件夹")
		}
	}
	return nil
}

// PrivateProjectDirectories delegates resolution of protected Cage and storage directories to core.
func PrivateProjectDirectories(profile string) ([]string, error) {
	return core.PrivateProjectDirectories(profile)
}

// ValidateHostProjectData delegates project sharing safety validation to core.
func ValidateHostProjectData(root, profile string) error {
	return core.ValidateHostProjectData(root, profile)
}
