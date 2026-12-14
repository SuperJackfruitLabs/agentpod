//go:build !unix

package nodebroker

import "os"

func checkOwner(os.FileInfo) error { return nil }

func openNoFollow(path string) (*os.File, error) { return os.Open(path) }
