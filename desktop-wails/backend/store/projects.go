package store

import (
	"agentx/internal/fsutil"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Projects owns projects.json, project-names.json and project-layout.json.
type Projects struct {
	store *Store
	mu    sync.Mutex
}

func NewProjects(s *Store) *Projects { return &Projects{store: s} }

func readStrings(path string) []string {
	data, err := os.ReadFile(path)
	if err != nil {
		return []string{}
	}
	var raw []any
	if json.Unmarshal(data, &raw) != nil {
		return []string{}
	}
	out := []string{}
	for _, v := range raw {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// List returns the saved project paths; a missing or broken file counts as empty.
func (p *Projects) List() []string { return readStrings(p.store.File("projects.json")) }

func (p *Projects) Write(list []string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if list == nil {
		list = []string{}
	}
	data, _ := json.Marshal(list)
	return fsutil.WriteFileAtomic(p.store.File("projects.json"), data, 0o644)
}

func (p *Projects) Collapsed() []string { return readStrings(p.store.File("project-layout.json")) }

func (p *Projects) SetCollapsed(project string, collapsed bool) error {
	if !filepath.IsAbs(project) {
		return errors.New("无效的项目折叠状态。")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	out := []string{}
	for _, item := range p.Collapsed() {
		if item != project {
			out = append(out, item)
		}
	}
	if collapsed {
		out = append(out, project)
	}
	data, _ := json.Marshal(out)
	return fsutil.WriteFileAtomic(p.store.File("project-layout.json"), data, 0o644)
}

func (p *Projects) Names() map[string]string {
	out := map[string]string{}
	data, err := os.ReadFile(p.store.File("project-names.json"))
	if err != nil {
		return out
	}
	var raw map[string]any
	if json.Unmarshal(data, &raw) != nil {
		return out
	}
	for k, v := range raw {
		if s, ok := v.(string); ok {
			out[k] = s
		}
	}
	return out
}

// Rename sets or (with an empty name) clears the display name; names keep 60 characters.
func (p *Projects) Rename(project, name string) (string, error) {
	name = strings.TrimSpace(name)
	if r := []rune(name); len(r) > 60 {
		name = string(r[:60])
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	names := p.Names()
	if name != "" {
		names[project] = name
	} else {
		delete(names, project)
	}
	data, _ := json.Marshal(names)
	return name, fsutil.WriteFileAtomic(p.store.File("project-names.json"), data, 0o644)
}

// ResolveProject accepts only absolute local directories (no UNC paths) and returns the real path.
func ResolveProject(value string) (string, error) {
	project := strings.TrimSpace(value)
	if !filepath.IsAbs(project) || strings.HasPrefix(project, `\\`) {
		return "", errors.New("请输入本机项目的绝对路径。")
	}
	resolved, err := filepath.EvalSymlinks(project)
	if err != nil {
		return "", errors.New("项目目录不存在。")
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", errors.New("项目目录不存在。")
	}
	return resolved, nil
}
