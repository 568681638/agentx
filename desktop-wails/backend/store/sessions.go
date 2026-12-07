package store

import (
	"agentx/internal/fsutil"
	"agentx/internal/jsutil"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

var SessionIDPattern = regexp.MustCompile(`(?i)^[a-f0-9-]{36}$`)

// Session is kept as a generic map so fields this port does not know yet survive a load/save round trip.
type Session = map[string]any

type Sessions struct {
	store   *Store
	mu      sync.Mutex
	locks   map[string]*sync.Mutex
	checked map[string]bool

	// Parsed sessions keyed by id, refreshed when the file's size or mtime changes.
	cacheMu sync.Mutex
	cache   map[string]cachedSession
}

type cachedSession struct {
	mod  int64
	size int64
	data Session
}

func NewSessions(s *Store) *Sessions {
	return &Sessions{store: s, locks: map[string]*sync.Mutex{}, checked: map[string]bool{},
		cache: map[string]cachedSession{}}
}

// cachedLoad returns the parsed session, reusing the last parse when the file is unchanged.
// A shallow copy is returned so callers can set top-level fields without touching the cache.
func (x *Sessions) cachedLoad(id string, info os.FileInfo) (Session, error) {
	mod, size := info.ModTime().UnixNano(), info.Size()
	x.cacheMu.Lock()
	hit, ok := x.cache[id]
	x.cacheMu.Unlock()
	if ok && hit.mod == mod && hit.size == size {
		return shallowCopy(hit.data), nil
	}
	s, err := x.Load(id)
	if err != nil {
		x.cacheMu.Lock()
		delete(x.cache, id)
		x.cacheMu.Unlock()
		return nil, err
	}
	x.cacheMu.Lock()
	x.cache[id] = cachedSession{mod: mod, size: size, data: s}
	if len(x.cache) > 500 {
		x.cache = map[string]cachedSession{id: {mod: mod, size: size, data: s}}
	}
	x.cacheMu.Unlock()
	return shallowCopy(s), nil
}

func shallowCopy(s Session) Session {
	out := make(Session, len(s))
	for k, v := range s {
		out[k] = v
	}
	return out
}

// decodeJSON keeps numbers as json.Number so timestamps and counters are written back unchanged.

// marshalJSON matches JSON.stringify: no HTML escaping, no trailing newline.

func isVersion2(s Session) bool {
	return jsutil.Number(s["version"]) == 2
}

// upgradeSession mirrors server.mjs: version 1 sessions were plain Claude Code sessions whose id is the Claude session id.
func upgradeSession(s Session) Session {
	if isVersion2(s) {
		return s
	}
	messages, _ := s["messages"].([]any)
	started, has := s["started"]
	delete(s, "started")
	begun := len(messages) > 0
	if has && started != nil {
		begun = jsutil.Truthy(started)
	}
	native := map[string]any{}
	if begun {
		native["claude"] = map[string]any{"id": s["id"], "synced": len(messages)}
	}
	if messages == nil {
		messages = []any{}
	}
	for _, m := range messages {
		if msg, ok := m.(map[string]any); ok && msg["role"] == "assistant" && !jsutil.Truthy(msg["agent"]) {
			msg["agent"] = "claude"
		}
	}
	s["version"] = 2
	s["agent"] = "claude"
	s["options"] = map[string]any{}
	s["native"] = native
	s["messages"] = messages
	return s
}

func (x *Sessions) Load(id string) (Session, error) {
	if !SessionIDPattern.MatchString(id) {
		return nil, errors.New("无效的会话 ID。")
	}
	data, err := os.ReadFile(filepath.Join(x.store.Sessions(), id+".json"))
	if err != nil {
		return nil, err
	}
	var s Session
	if err := jsutil.Decode(data, &s); err != nil {
		return nil, err
	}
	return upgradeSession(s), nil
}

func (x *Sessions) lock(id string) *sync.Mutex {
	x.mu.Lock()
	defer x.mu.Unlock()
	l := x.locks[id]
	if l == nil {
		l = &sync.Mutex{}
		x.locks[id] = l
	}
	return l
}

// Save writes sessions/<id>.json atomically. The first rewrite of a version 1 file keeps a copy in sessions-v1-backup.
func (x *Sessions) Save(s Session) error {
	id, _ := s["id"].(string)
	if !SessionIDPattern.MatchString(id) {
		return errors.New("无效的会话 ID。")
	}
	data, err := jsutil.Marshal(s)
	if err != nil {
		return err
	}
	l := x.lock(id)
	l.Lock()
	defer l.Unlock()
	target := filepath.Join(x.store.Sessions(), id+".json")
	if !x.checked[id] {
		if previous, err := os.ReadFile(target); err == nil {
			var old Session
			if jsutil.Decode(previous, &old) == nil && !isVersion2(old) {
				backup := filepath.Join(x.store.Root, "sessions-v1-backup")
				if err := os.MkdirAll(backup, 0o755); err != nil {
					return err
				}
				f, err := os.OpenFile(filepath.Join(backup, id+".json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
				if err == nil {
					_, werr := f.Write(previous)
					f.Close()
					if werr != nil {
						return werr
					}
				} else if !errors.Is(err, os.ErrExist) {
					return err
				}
			}
		}
		x.checked[id] = true
	}
	return fsutil.WriteFileAtomic(target, data, 0o644)
}

// All loads every readable session; broken files are skipped like in the Node build.
func (x *Sessions) All() ([]Session, error) {
	if err := os.MkdirAll(x.store.Sessions(), 0o755); err != nil {
		return nil, err
	}
	files, err := os.ReadDir(x.store.Sessions())
	if err != nil {
		return nil, err
	}
	out := []Session{}
	for _, f := range files {
		if !strings.HasSuffix(f.Name(), ".json") {
			continue
		}
		info, err := f.Info()
		if err != nil || info.IsDir() {
			continue
		}
		if s, err := x.cachedLoad(strings.TrimSuffix(f.Name(), ".json"), info); err == nil {
			out = append(out, s)
		}
	}
	return out, nil
}
