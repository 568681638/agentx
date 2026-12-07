package backend

import (
	"encoding/json"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Item is one entry of a reply (text, thinking, tool, note). Raw holds a tool call's complete
// input and output; it never reaches the page and is written to its own file when the turn ends.
type Item struct {
	M   map[string]any
	Raw map[string]any
}

func NewItem(m map[string]any) *Item { return &Item{M: m} }

func (i *Item) MarshalJSON() ([]byte, error) { return marshalJSON(i.M) }
func (i *Item) Kind() string                 { s, _ := i.M["type"].(string); return s }
func (i *Item) Text() string                 { s, _ := i.M["text"].(string); return s }
func (i *Item) ID() string                   { s, _ := i.M["id"].(string); return s }

// runInput is a user message sent to the CLI; steered ones are shown in the queue until replayed.
type runInput struct {
	Message Session
	Steered bool
}

// Request is a pending permission or question card.
type Request struct {
	ID     string
	Method string
	RPCID  any            // Codex JSON-RPC id to answer
	Input  map[string]any // Claude can_use_tool request
	View   map[string]any // Codex card, built when the request arrives
}

// Agent is implemented by the Claude and Codex adapters.
type Agent interface {
	ID() string
	Label() string
	StartTurn(r *Run, message Session) error
	// SendInput hands a message to a running turn (steering); false means it was not accepted.
	SendInput(r *Run, message Session) bool
	Release(r *Run)
	Pending(req *Request) map[string]any
	Respond(r *Run, req *Request, args map[string]any)
	Interrupt(r *Run)
	Validate(option, value string) bool
	SetOption(s Session, option, value string, active bool) (string, error)
	Dispose(sessionID string)
	DisposeAll()
}

// Run is one agent reply in progress. mu guards every field except Version and the wake-up signal.
type Run struct {
	mu      sync.Mutex
	Session Session
	Adapter Agent
	AgentID string
	Turn    int
	Queue   []Session
	Steered []Session

	Items         []*Item
	ArchivedItems []*Item
	Requests      []*Request

	Status     string
	Context    any
	Window     any
	Model      string
	Final      *string
	Failed     bool
	Stopped    bool
	Finishing  bool
	Done       bool
	SpawnError string
	Proc       any // adapter-owned process handle

	// Claude stream state
	Streaming   map[int]*Item     // content blocks being streamed, by block index
	EditPaths   map[string]string // tool_use id -> file edited by that tool
	EditedFiles map[string]bool
	Inputs      []runInput // user messages written to stdin, in order, until the CLI replays them
	Checkpoint  string
	Cost        *float64
	DurationMs  *float64

	// Codex state
	ThreadID    string
	CodexTurn   string
	StreamItems map[string]*Item
	ErrorText   string

	Version atomic.Int64

	sig     sync.Mutex
	changed chan struct{}
	timer   *time.Timer
}

func NewRun(session Session, adapter Agent, turn int, queue []Session, version int64) *Run {
	r := &Run{Session: session, Adapter: adapter, AgentID: adapter.ID(), Turn: turn, Queue: queue, changed: make(chan struct{})}
	r.Version.Store(version)
	return r
}

// Bump marks the run as changed. Changes within 30 ms share one wake-up of the long pollers.
func (r *Run) Bump() {
	r.Version.Add(1)
	r.sig.Lock()
	defer r.sig.Unlock()
	if r.timer != nil {
		return
	}
	r.timer = time.AfterFunc(30*time.Millisecond, func() {
		r.sig.Lock()
		close(r.changed)
		r.changed = make(chan struct{})
		r.timer = nil
		r.sig.Unlock()
	})
}

// Wait blocks until the next Bump or the timeout.
func (r *Run) Wait(d time.Duration) {
	r.sig.Lock()
	ch := r.changed
	r.sig.Unlock()
	select {
	case <-ch:
	case <-time.After(d):
	}
}

// FindRequest looks up a pending request; the caller holds r.mu.
func (r *Run) FindRequest(id string) *Request {
	for _, q := range r.Requests {
		if q.ID == id {
			return q
		}
	}
	return nil
}

// DeleteRequest removes a pending request; the caller holds r.mu.
func (r *Run) DeleteRequest(id string) {
	kept := r.Requests[:0]
	for _, q := range r.Requests {
		if q.ID != id {
			kept = append(kept, q)
		}
	}
	r.Requests = kept
}

// queuedMessages labels the steered and queued messages shown above the input box; the caller holds r.mu.
func (r *Run) queuedMessages() []string {
	out := []string{}
	all := append(append([]Session{}, r.Steered...), r.Queue...)
	for _, m := range all {
		label := clip(argStr(m, "text"), 140)
		if label == "" {
			parts := []string{}
			if files, ok := m["files"].([]any); ok {
				for _, f := range files {
					if fm, ok := f.(map[string]any); ok {
						parts = append(parts, argStr(fm, "name"))
					}
				}
			}
			if images, ok := m["images"].([]any); ok && len(images) > 0 {
				parts = append(parts, strconv.Itoa(len(images))+" 张图片")
			}
			label = strings.Join(parts, "、")
		}
		out = append(out, label)
	}
	return out
}

func (r *Run) pending() []map[string]any {
	out := []map[string]any{}
	for _, q := range r.Requests {
		out = append(out, r.Adapter.Pending(q))
	}
	return out
}

// Runs is the registry of replies in progress or recently finished, keyed by session id.
type Runs struct {
	mu sync.Mutex
	m  map[string]*Run
}

func NewRuns() *Runs { return &Runs{m: map[string]*Run{}} }

func (x *Runs) Get(id string) *Run {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.m[id]
}

func (x *Runs) Set(id string, r *Run) {
	x.mu.Lock()
	x.m[id] = r
	x.mu.Unlock()
}

// DeleteIf removes the entry only while it still points at r.
func (x *Runs) DeleteIf(id string, r *Run) {
	x.mu.Lock()
	if x.m[id] == r {
		delete(x.m, id)
	}
	x.mu.Unlock()
}

// Active counts replies that have not finished.
func (x *Runs) Active() int {
	x.mu.Lock()
	defer x.mu.Unlock()
	n := 0
	for _, r := range x.m {
		r.mu.Lock()
		if !r.Done {
			n++
		}
		r.mu.Unlock()
	}
	return n
}

// Running reports whether the session has a reply in progress.
func (x *Runs) Running(id string) bool {
	r := x.Get(id)
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return !r.Done
}

// Poll implements poll_events: it waits (up to 25 s) for a change, then returns the state the page lacks.
func (x *Runs) Poll(args map[string]any) (any, error) {
	id := argStr(args, "id")
	run := x.Get(id)
	if run == nil {
		return map[string]any{"done": true, "version": -1}, nil
	}
	version, hasVersion := args["version"].(float64)
	turn, hasTurn := argInt(args, "turn")
	run.mu.Lock()
	idle := !run.Done && hasVersion && run.Version.Load() == int64(version) && (!hasTurn || run.Turn == turn)
	run.mu.Unlock()
	if idle {
		wait := 1500
		if w, ok := argInt(args, "wait"); ok {
			wait = min(max(w, 0), 25000)
		}
		run.Wait(time.Duration(wait) * time.Millisecond)
	}
	if latest := x.Get(id); latest != nil {
		run = latest
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	current := run.Version.Load()
	out := map[string]any{
		"done": run.Done, "version": current, "agent": run.AgentID, "status": run.Status,
		"turn": run.Turn, "stopping": run.Stopped, "queued": run.queuedMessages(),
	}
	changedTurn := !hasTurn || turn != run.Turn
	if changedTurn {
		messages, _ := run.Session["messages"].([]any)
		out["messages"] = messages[:min(run.Turn+1, len(messages))]
	}
	if changedTurn || !hasVersion || int64(version) != current {
		items := run.Items
		if items == nil {
			items = []*Item{}
		}
		out["items"] = items
		out["pending"] = run.pending()
		if run.Context != nil {
			out["context"] = run.Context
		}
	}
	// Serialise under the lock: adapters keep mutating items while the response is written.
	data, err := marshalJSON(out)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(data), nil
}
