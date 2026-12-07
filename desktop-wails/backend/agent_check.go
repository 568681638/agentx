package backend

// Compile-time check that the adapters satisfy the Agent interface.
var _ Agent = (*ClaudeAgent)(nil)
