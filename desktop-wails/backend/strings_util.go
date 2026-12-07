package backend

import (
	"agentx/internal/jsutil"
	"encoding/json"
	"fmt"
)

// asString is JS String(value) for decoded JSON values.
func asString(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case string:
		return t
	case json.Number:
		return t.String()
	case float64:
		return fmt.Sprint(t)
	case bool:
		if t {
			return "true"
		}
		return "false"
	}
	data, _ := marshalJSON(v)
	return string(data)
}

// indentJSON is JSON.stringify(value, null, 2).
func indentJSON(v any) (string, error) {
	data, err := json.MarshalIndent(v, "", "  ")
	return string(data), err
}

// decodeBase64 decodes standard base64, tolerating embedded whitespace.
func decodeBase64(s string) ([]byte, error) { return jsutil.DecodeBase64(s) }
