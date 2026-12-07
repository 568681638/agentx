package store

import (
	"agentx/internal/fsutil"
	"agentx/internal/jsutil"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

// Store is the on-disk layout shared with the Node build (CC_SIDEBAR_HOME):
// sessions/<id>.json plus project, layout, clipboard and token files next to it.
type Store struct {
	Root string
}

func (s *Store) Sessions() string        { return filepath.Join(s.Root, "sessions") }
func (s *Store) Uploads() string         { return filepath.Join(s.Root, "uploads") }
func (s *Store) File(name string) string { return filepath.Join(s.Root, name) }

// randomUUID returns a version 4 UUID in the 36-character form session ids use.
func randomUUID() string { return jsutil.RandomUUID() }

// WriteFileAtomic writes next to the target and renames, so readers never see a partial file.
func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	return fsutil.WriteFileAtomic(path, data, perm)
}

var tokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

// Token returns the API token from local-server.json, creating it on first use.
// The file is linked into place, so concurrent starters agree on one token.
func (s *Store) Token() (string, error) {
	path := s.File("local-server.json")
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return "", err
		}
		data, _ := json.Marshal(map[string]string{"token": hex.EncodeToString(raw)})
		if err := os.MkdirAll(s.Root, 0o755); err != nil {
			return "", err
		}
		tmp := path + "." + randomUUID() + ".tmp"
		if err := os.WriteFile(tmp, data, 0o600); err != nil {
			return "", err
		}
		linkErr := os.Link(tmp, path)
		_ = os.Remove(tmp)
		if linkErr != nil && !errors.Is(linkErr, os.ErrExist) {
			return "", linkErr
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var cfg struct {
		Token string `json:"token"`
	}
	if json.Unmarshal(data, &cfg) != nil || !tokenPattern.MatchString(cfg.Token) {
		return "", fmt.Errorf("本机服务配置无效，请删除 %s 后重试。", path)
	}
	return cfg.Token, nil
}
