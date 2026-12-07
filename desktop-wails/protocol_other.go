//go:build !windows

package main

func registerProtocol(exe string) {}

func sessionFromArgs(args []string) string { return "" }
