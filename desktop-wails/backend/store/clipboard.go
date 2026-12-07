package store

import (
	"agentx/internal/fsutil"
	"agentx/internal/jsutil"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const defaultClipboardLimit = 10

var clipboardID = regexp.MustCompile(`^\d{13}-[0-9a-f-]{36}\.txt$`)

// Clipboard keeps the history in clipboard-history/, one <millis>-<uuid>.txt file per entry.
type Clipboard struct {
	dir  string
	mu   sync.Mutex // serialises writers, like mutateClipboard in the Node build
	last int64
}

func NewClipboard(s *Store) *Clipboard { return &Clipboard{dir: s.File("clipboard-history")} }

func (c *Clipboard) settings() string { return filepath.Join(c.dir, "settings.json") }

// entries lists stored ids, newest first.
func (c *Clipboard) entries() ([]string, error) {
	files, err := os.ReadDir(c.dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, f := range files {
		if f.Type().IsRegular() && clipboardID.MatchString(f.Name()) {
			out = append(out, f.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(out)))
	return out, nil
}

func (c *Clipboard) limit() (int, error) {
	data, err := os.ReadFile(c.settings())
	if errors.Is(err, os.ErrNotExist) {
		return defaultClipboardLimit, nil
	}
	if err != nil {
		return 0, err
	}
	var v struct {
		Limit int `json:"limit"`
	}
	if json.Unmarshal(data, &v) != nil || v.Limit < 1 {
		return 0, errors.New("剪贴板保留条数配置无效。")
	}
	return v.Limit, nil
}

func (c *Clipboard) remove(entry string) error {
	if err := os.Remove(filepath.Join(c.dir, entry)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (c *Clipboard) trim() error {
	entries, err := c.entries()
	if err != nil {
		return err
	}
	limit, err := c.limit()
	if err != nil {
		return err
	}
	if len(entries) > limit {
		for _, e := range entries[limit:] {
			if err := c.remove(e); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *Clipboard) SetLimit(limit int) (map[string]any, error) {
	if limit < 1 {
		return nil, errors.New("请输入大于 0 的整数。")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	data, _ := json.Marshal(map[string]int{"limit": limit})
	if err := fsutil.WriteFileAtomic(c.settings(), data, 0o600); err != nil {
		return nil, err
	}
	if err := c.trim(); err != nil {
		return nil, err
	}
	return map[string]any{"limit": limit}, nil
}

func (c *Clipboard) Record(text string) (map[string]any, error) {
	if text == "" {
		return nil, errors.New("剪贴板条目需要包含文本。")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.last = max(time.Now().UnixMilli(), c.last+1)
	entry := fmt.Sprintf("%013d-%s.txt", c.last, jsutil.RandomUUID())
	if err := fsutil.WriteFileAtomic(filepath.Join(c.dir, entry), []byte(text), 0o600); err != nil {
		return nil, err
	}
	if err := c.trim(); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

func (c *Clipboard) List(query string) (map[string]any, error) {
	query = strings.TrimSpace(query)
	search := strings.ToLower(query)
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	recent, err := c.entries()
	if err != nil {
		return nil, err
	}
	if len(recent) > limit {
		recent = recent[:limit]
	}
	items := []map[string]any{}
	for _, e := range recent {
		data, err := os.ReadFile(filepath.Join(c.dir, e))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		text := string(data)
		if search != "" && !strings.Contains(strings.ToLower(text), search) {
			continue
		}
		items = append(items, map[string]any{"entry": e, "preview": jsutil.Clip(text, 180)})
	}
	return map[string]any{"query": query, "limit": limit, "count": len(recent), "entries": items}, nil
}

func (c *Clipboard) Read(entry string) (map[string]any, error) {
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	recent, err := c.entries()
	if err != nil {
		return nil, err
	}
	if len(recent) > limit {
		recent = recent[:limit]
	}
	found := false
	for _, e := range recent {
		found = found || e == entry
	}
	if !clipboardID.MatchString(entry) || !found {
		return nil, errors.New("这条剪贴板记录已过期。")
	}
	data, err := os.ReadFile(filepath.Join(c.dir, entry))
	if err != nil {
		return nil, err
	}
	return map[string]any{"text": string(data)}, nil
}

func (c *Clipboard) Delete(entry string) (map[string]any, error) {
	if !clipboardID.MatchString(entry) {
		return nil, errors.New("无效的剪贴板记录。")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.remove(entry); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

func (c *Clipboard) DeleteMany(entries []string) (map[string]any, error) {
	if len(entries) == 0 {
		return nil, errors.New("无效的剪贴板记录。")
	}
	for _, e := range entries {
		if !clipboardID.MatchString(e) {
			return nil, errors.New("无效的剪贴板记录。")
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	seen := map[string]bool{}
	deleted := []string{}
	failed := 0
	for _, e := range entries {
		if seen[e] {
			continue
		}
		seen[e] = true
		if c.remove(e) == nil {
			deleted = append(deleted, e)
		} else {
			failed++
		}
	}
	return map[string]any{"deleted": deleted, "failed": failed}, nil
}
