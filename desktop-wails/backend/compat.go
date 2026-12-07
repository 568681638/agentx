package backend

import (
	"os"

	"agentx/backend/store"
	"agentx/internal/fsutil"
	"agentx/internal/jsutil"
)

// The storage layer lives in the store package; these aliases keep the rest of the
// backend (and the existing call sites) unchanged.

type Session = store.Session
type Store = store.Store
type Sessions = store.Sessions
type Projects = store.Projects
type Clipboard = store.Clipboard

func NewSessions(s *Store) *Sessions   { return store.NewSessions(s) }
func NewProjects(s *Store) *Projects   { return store.NewProjects(s) }
func NewClipboard(s *Store) *Clipboard { return store.NewClipboard(s) }

// ResolveProject accepts only absolute local directories and returns the real path.
func ResolveProject(value string) (string, error) { return store.ResolveProject(value) }

// sessionIDPattern validates session ids; storage owns the canonical pattern.
var sessionIDPattern = store.SessionIDPattern

// JSON helpers mirror the JavaScript semantics used by the original server.
func decodeJSON(data []byte, v any) error { return jsutil.Decode(data, v) }
func marshalJSON(v any) ([]byte, error)   { return jsutil.Marshal(v) }
func truthy(v any) bool                   { return jsutil.Truthy(v) }
func number(v any) float64                { return jsutil.Number(v) }
func randomUUID() string                  { return jsutil.RandomUUID() }

func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	return fsutil.WriteFileAtomic(path, data, perm)
}
