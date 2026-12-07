// Package posixpath carries the POSIX path rules used for remote hosts, kept apart from the
// Windows filesystem rules so remote and local paths never mix.
package posixpath

import (
	"path"
	"strings"
)

// Normalize is path.Clean.
func Normalize(p string) string { return path.Clean(p) }

// Join is path.Join.
func Join(parts ...string) string { return path.Join(parts...) }

// Rel returns target relative to base, in POSIX form.
func Rel(base, target string) string {
	base = path.Clean(base)
	target = path.Clean(target)
	if base == target {
		return ""
	}
	bs := strings.Split(strings.TrimPrefix(base, "/"), "/")
	ts := strings.Split(strings.TrimPrefix(target, "/"), "/")
	i := 0
	for i < len(bs) && i < len(ts) && bs[i] == ts[i] {
		i++
	}
	out := []string{}
	for j := i; j < len(bs); j++ {
		out = append(out, "..")
	}
	out = append(out, ts[i:]...)
	return strings.Join(out, "/")
}
