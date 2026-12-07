// Package fsutil has the small filesystem primitives shared by the storage and agent layers.
package fsutil

import (
	"os"
	"path/filepath"

	"agentx/internal/jsutil"
)

// WriteFileAtomic writes next to the target and renames, so readers never see a partial file.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + "." + jsutil.RandomUUID() + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
