package backend

import "encoding/json"

// readSession returns the in-memory session of a reply in progress, otherwise the saved one.
// The in-progress session is serialised under the run lock because adapters keep mutating it.
func (a *App) readSession(id string) (any, error) {
	if run := a.Engine.Runs.Get(id); run != nil {
		run.mu.Lock()
		if !run.Done {
			data, err := marshalJSON(map[string]any{"session": run.Session, "running": true, "queued": run.queuedMessages()})
			run.mu.Unlock()
			if err != nil {
				return nil, err
			}
			return json.RawMessage(data), nil
		}
		run.mu.Unlock()
	}
	s, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	// A reply may have started while the file was being read.
	if run := a.Engine.Runs.Get(id); run != nil {
		run.mu.Lock()
		if !run.Done {
			data, err := marshalJSON(map[string]any{"session": run.Session, "running": true, "queued": run.queuedMessages()})
			run.mu.Unlock()
			if err != nil {
				return nil, err
			}
			return json.RawMessage(data), nil
		}
		run.mu.Unlock()
	}
	return map[string]any{"session": s, "running": false, "queued": []any{}}, nil
}
