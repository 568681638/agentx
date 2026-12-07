package backend

import (
	"agentx/internal/jsutil"
)

// bomPrefix is the UTF-8 byte order mark as a string.
var bomPrefix = jsutil.BOM

// clip mirrors agents/shared.mjs: text longer than limit is cut to limit UTF-16 code units
// (JS string length) and gets an ellipsis. Counting code units keeps previews cut at the
// same place as the Node build.
func clip(text string, limit int) string { return jsutil.Clip(text, limit) }
