//go:build unix

package nodebroker

import (
	"os"
	"syscall"
)

// fileOwner returns the file's owning uid; ok is false when the platform does not say.
func fileOwner(st os.FileInfo) (uint32, bool) {
	s, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return s.Uid, true
}

// openNoFollow opens path read-only and refuses a symlink.
func openNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
}
