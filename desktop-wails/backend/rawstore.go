package backend

import (
	"os"
	"path/filepath"
	"regexp"
)

var rawRefPattern = regexp.MustCompile(`^[0-9a-f-]{36}\.json$`)

// RawStore keeps the complete input and output of tool calls in uploads/<session>/tool-data/,
// so a session handed to another agent still carries everything the page only shows shortened.
type RawStore struct {
	store *Store
}

func NewRawStore(s *Store) *RawStore { return &RawStore{store: s} }

func (r *RawStore) folder(sessionID string) string {
	return filepath.Join(r.store.Uploads(), sessionID, "tool-data")
}

// Save writes the Raw of every tool item that has one and records the file name as rawRef.
func (r *RawStore) Save(sessionID string, items []*Item) error {
	for _, item := range items {
		if item.Raw == nil {
			continue
		}
		if ref, _ := item.M["rawRef"].(string); ref != "" {
			continue
		}
		name := randomUUID() + ".json"
		data, err := marshalJSON(item.Raw)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(r.folder(sessionID), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(r.folder(sessionID), name), data, 0o644); err != nil {
			return err
		}
		item.M["rawRef"] = name
	}
	return nil
}

// Read returns the stored raw record of a tool item, or nil when it has none.
func (r *RawStore) Read(sessionID string, item map[string]any) map[string]any {
	ref, _ := item["rawRef"].(string)
	if !rawRefPattern.MatchString(ref) {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(r.folder(sessionID), ref))
	if err != nil {
		return nil
	}
	var v map[string]any
	if decodeJSON(data, &v) != nil {
		return nil
	}
	return v
}
