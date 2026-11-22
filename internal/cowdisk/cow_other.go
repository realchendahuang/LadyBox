//go:build !darwin && !linux

package cowdisk

func cloneDiskPlatform(string, string) (string, bool, error) {
	return "", false, nil
}
