//go:build !unix

package nodebroker

import "os"

func fileOwner(os.FileInfo) (uint32, bool) { return 0, false }

func openNoFollow(path string) (*os.File, error) { return os.Open(path) }
