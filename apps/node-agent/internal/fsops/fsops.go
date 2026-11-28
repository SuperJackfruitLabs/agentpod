// Package fsops provides path-jailed filesystem write operations for the
// node-agent. All operations validate that the resolved path stays within the
// station's workspace root before touching the filesystem.
//
// Jail is the check: filepath.Clean-based prefix checking with EvalSymlinks on
// the deepest existing ancestor, against traversal (../) and symlink escapes.
// The operation itself then goes through os.Root, so a folder swapped for a
// symlink after the check still cannot lead out of the workspace.
package fsops

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ErrEscape is returned by Jail when the resolved path would escape the root.
var ErrEscape = errors.New("path escapes workspace")

// Jail resolves rel against root and returns the absolute path if and only if
// it stays within root. Two checks are applied:
//
//  1. String-prefix check after filepath.Clean — catches ".." traversal.
//  2. EvalSymlinks on the deepest existing ancestor — catches symlink escapes.
//
// root must exist; root symlinks are resolved once up front so all comparisons
// are canonical.
func Jail(root, rel string) (string, error) {
	// Absolute rel paths are always rejected: callers must use relative paths.
	if filepath.IsAbs(rel) {
		return "", ErrEscape
	}

	// Normalize root (resolve symlinks so comparisons are canonical).
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", fmt.Errorf("jail: eval root %q: %w", root, err)
	}

	// Build and clean the candidate path using the canonical root.
	clean := filepath.Clean(filepath.Join(resolvedRoot, rel))

	// ── Check 1: string-prefix (catches ".." traversal) ───────────────────────
	if clean != resolvedRoot && !strings.HasPrefix(clean, resolvedRoot+string(os.PathSeparator)) {
		return "", ErrEscape
	}

	// ── Check 2: symlink escape — EvalSymlinks the deepest existing ancestor ──
	// Walk up from clean until we reach an existing filesystem entry (or root).
	ancestor := clean
	for {
		if _, lerr := os.Lstat(ancestor); lerr == nil {
			break // found an existing path
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			// Reached the filesystem root without finding anything existing.
			// There are no symlinks to follow, so string-prefix check is sufficient.
			return clean, nil
		}
		ancestor = parent
	}

	// Resolve all symlinks in the existing ancestor.
	resolvedAncestor, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return "", fmt.Errorf("jail: eval ancestor %q: %w", ancestor, err)
	}

	// The resolved ancestor must still be within resolvedRoot.
	if resolvedAncestor != resolvedRoot && !strings.HasPrefix(resolvedAncestor, resolvedRoot+string(os.PathSeparator)) {
		return "", ErrEscape
	}

	return clean, nil
}

// afterCheck runs between Jail's check and the operation. A no-op outside tests, which use it to
// change the tree at exactly that point.
var afterCheck = func() {}

// within checks rel with Jail, then runs op on the workspace opened as an os.Root, with the
// checked path made relative to it. dir is the resolved workspace root.
func within(root, rel string, op func(r *os.Root, dir, name string) error) error {
	p, err := Jail(root, rel)
	if err != nil {
		return err
	}
	dir, err := filepath.EvalSymlinks(root)
	if err != nil {
		return fmt.Errorf("jail: eval root %q: %w", root, err)
	}
	name, err := filepath.Rel(dir, p)
	if err != nil {
		return ErrEscape
	}
	r, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer r.Close()
	afterCheck()
	return escaped(op(r, dir, name))
}

// escaped turns os.Root's refusal of a path that leaves the root into ErrEscape. The standard
// library does not export that error, so it is matched by its text.
func escaped(err error) error {
	if err != nil && strings.Contains(err.Error(), "path escapes from parent") {
		return ErrEscape
	}
	return err
}

// Write writes content to root/rel, creating parent directories as needed.
// If encoding is "base64", content is base64-decoded first; otherwise it is
// treated as UTF-8 text. If backup is true and the file already exists, the
// current file is copied to <path>.<RFC3339-timestamp>.bak before writing.
// Returns the number of bytes written and the backup path (empty if no backup).
func Write(root, rel, content, encoding string, backup bool) (n int, backupPath string, err error) {
	var data []byte
	err = within(root, rel, func(r *os.Root, dir, name string) error {
		// Decode content.
		switch encoding {
		case "base64":
			var derr error
			if data, derr = base64.StdEncoding.DecodeString(content); derr != nil {
				return fmt.Errorf("fsops write: base64 decode: %w", derr)
			}
		default: // "utf8" or anything else — treat as UTF-8 text
			data = []byte(content)
		}

		// Ensure parent directories exist.
		if err := r.MkdirAll(filepath.Dir(name), 0755); err != nil {
			return fmt.Errorf("fsops write: mkdir parent: %w", escaped(err))
		}

		// Backup existing file if requested.
		if backup {
			if _, serr := r.Stat(name); serr == nil {
				// File exists — copy it to a .bak path.
				ts := time.Now().UTC().Format(time.RFC3339)
				bName := name + "." + ts + ".bak"
				if copyErr := copyFile(r, name, bName); copyErr != nil {
					return fmt.Errorf("fsops write: backup: %w", escaped(copyErr))
				}
				backupPath = filepath.Join(dir, bName)
			}
		}

		// Write (create or truncate).
		if err := r.WriteFile(name, data, 0644); err != nil {
			return fmt.Errorf("fsops write: %w", escaped(err))
		}
		return nil
	})
	if err != nil {
		return 0, "", err
	}
	return len(data), backupPath, nil
}

// Mkdir creates the directory at root/rel and all necessary parents (0755).
func Mkdir(root, rel string) error {
	return within(root, rel, func(r *os.Root, _, name string) error {
		return r.MkdirAll(name, 0755)
	})
}

// Move renames root/from to root/to. Both paths are jailed.
func Move(root, from, to string) error {
	if _, err := Jail(root, from); err != nil {
		return fmt.Errorf("fsops move from: %w", err)
	}
	toPath, err := Jail(root, to)
	if err != nil {
		return fmt.Errorf("fsops move to: %w", err)
	}
	return within(root, from, func(r *os.Root, dir, name string) error {
		toName, err := filepath.Rel(dir, toPath)
		if err != nil {
			return ErrEscape
		}
		return r.Rename(name, toName)
	})
}

// Delete removes root/rel. If recursive is true it removes the entire tree
// (RemoveAll); otherwise it calls Remove, which errors on a non-empty
// directory — the desired behaviour for safety.
func Delete(root, rel string, recursive bool) error {
	return within(root, rel, func(r *os.Root, _, name string) error {
		if recursive {
			return r.RemoveAll(name)
		}
		return r.Remove(name)
	})
}

// copyFile copies src to dst inside r (creating dst, 0644).
func copyFile(r *os.Root, src, dst string) error {
	in, err := r.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := r.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0644)
	if err != nil {
		return err
	}

	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}
