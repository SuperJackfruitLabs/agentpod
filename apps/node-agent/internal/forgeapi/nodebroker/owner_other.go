//go:build !unix

package nodebroker

import "os"

func checkOwner(os.FileInfo) error { return nil }
