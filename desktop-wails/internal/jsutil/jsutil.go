// Package jsutil holds the JavaScript-compatibility helpers the app needs: JSON handling
// that round-trips like JSON.parse/JSON.stringify, and string measurement that counts
// UTF-16 code units the way JavaScript does.
package jsutil

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf16"
)

// BOM is the UTF-8 byte order mark as a string.
var BOM = string(rune(0xFEFF))

// Decode is JSON.parse with numbers kept as json.Number, so values survive a round trip.
func Decode(data []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	return d.Decode(v)
}

// Marshal is JSON.stringify: no HTML escaping and no trailing newline.
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// IndentJSON is JSON.stringify(value, null, 2).
func IndentJSON(v any) (string, error) {
	data, err := json.MarshalIndent(v, "", "  ")
	return string(data), err
}

// Truthy is JS truthiness for decoded JSON values.
func Truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case json.Number:
		f, _ := t.Float64()
		return f != 0
	}
	return true
}

// Number reads a decoded JSON value as a float, returning 0 for anything else.
func Number(v any) float64 {
	switch t := v.(type) {
	case json.Number:
		f, _ := t.Float64()
		return f
	case float64:
		return t
	case int:
		return float64(t)
	}
	return 0
}

// AsString is JS String(value) for decoded JSON values.
func AsString(v any) string {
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
	data, err := Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(data)
}

// Len is the JS string length: UTF-16 code units, not runes.
func Len(s string) int { return len(utf16.Encode([]rune(s))) }

// Slice cuts to n UTF-16 code units, like String.prototype.slice(0, n).
func Slice(s string, n int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= n {
		return s
	}
	return string(utf16.Decode(units[:n]))
}

// Clip cuts to limit code units and appends an ellipsis, matching the Node build's previews.
func Clip(text string, limit int) string {
	units := utf16.Encode([]rune(text))
	if len(units) <= limit {
		return text
	}
	return string(utf16.Decode(units[:limit])) + "…"
}

// Itoa is strconv.Itoa kept as a short alias used throughout the protocol code.
func Itoa(n int) string { return fmt.Sprint(n) }

// TimeNowMillis is Date.now().
func TimeNowMillis() int64 { return time.Now().UnixMilli() }

// RandomUUID is crypto.randomUUID().
func RandomUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// DecodeBase64 decodes standard base64, tolerating embedded whitespace.
func DecodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(strings.Join(strings.Fields(s), ""))
}
