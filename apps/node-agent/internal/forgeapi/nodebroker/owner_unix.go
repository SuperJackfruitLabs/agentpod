//go:build unix

package nodebroker

import (
	"errors"
	"os"
	"syscall"
)

func checkOwner(st os.FileInfo) error {
	s, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	if s.Uid != 0 && int(s.Uid) != os.Geteuid() {
		return errors.New("must be owned by root or the node's user")
	}
	return nil
}

// openNoFollow opens path read-only and refuses a symlink.
func openNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
}
