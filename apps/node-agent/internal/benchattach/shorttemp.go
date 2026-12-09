package benchattach

// A short temp dir for a remote bench session whose Hermes profile home is deep.
//
// Hermes's SSH backend puts its ControlMaster socket at
// `tempfile.gettempdir()/hermes-ssh/<16 hex>.sock`, and ssh binds a temporary listener at that
// path plus `.` and 16 random characters before renaming it. Hermes points the temp dir at the
// profile's scratch, `<HERMES_HOME>/cache/scratch`, unless TMPDIR, TMP or TEMP is already set to
// something other than its own HERMES_SCRATCH_DIR marker. A profile home a few characters too
// deep puts the listener past Linux's sun_path limit, and every terminal and file call of the
// session fails before it runs ("too long for Unix domain socket"). Hermes passes ControlPath on
// ssh's command line, so no ssh config can move it.
//
// So a session that serves a remote bench, and only one whose socket would not fit, gets
// TMPDIR, TMP and TEMP pointed at a directory of its own under the node user's home,
// `<home>/.ap-tmp/<12 hex>`: mode 0700, created before the process starts and removed once it
// has been reaped. Anything the node left behind (a crash) is swept when the node starts.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
)

const (
	// sunPathMax is Linux's sizeof(sun_path), the terminating NUL included: a socket path may
	// have at most sunPathMax-1 bytes.
	sunPathMax = 108
	// SocketPathMargin is kept free below that limit, so a small change in how Hermes or ssh
	// names the socket does not put a path that only just fitted over it.
	SocketPathMargin = 4
	// SocketPathBudget is the longest socket path the node accepts as fitting.
	SocketPathBudget = sunPathMax - 1 - SocketPathMargin
	// hermesSocketTail is what Hermes and ssh add to the temp root: "/hermes-ssh/", 16 hex, ".sock"
	// (Hermes; its SendEnv siblings have the same length), then "." and 16 characters (ssh's
	// temporary listener).
	hermesSocketTail = len("/hermes-ssh/") + 16 + len(".sock") + len(".") + 16

	// ShortTempDir is the directory under the node user's home that holds the short temp dirs.
	ShortTempDir   = ".ap-tmp"
	shortTempIDLen = 12
)

var shortTempName = regexp.MustCompile(`^[0-9a-f]{12}$`)

// HermesSocketLen is the length of the longest path ssh binds for Hermes's SSH backend under
// tempRoot.
func HermesSocketLen(tempRoot string) int { return len(tempRoot) + hermesSocketTail }

// hermesTempVars are the variables Hermes checks before choosing its scratch dir, and
// pythonTempOrder the order Python's tempfile reads them in.
var (
	hermesTempVars  = []string{"TMPDIR", "TMP", "TEMP"}
	pythonTempOrder = []string{"TMPDIR", "TEMP", "TMP"}
)

// HermesTempRoot is the directory `tempfile.gettempdir()` returns in `hermes -p` for the profile
// at profileHome, launched with the environment getenv reads. A temp variable set to anything
// but Hermes's own HERMES_SCRATCH_DIR marker is respected, and Python takes the first of TMPDIR,
// TEMP and TMP that is set; otherwise it is the profile's scratch dir.
func HermesTempRoot(profileHome string, getenv func(string) string) string {
	marker := getenv("HERMES_SCRATCH_DIR")
	for _, k := range hermesTempVars {
		if v := strings.TrimSpace(getenv(k)); v != "" && v != marker {
			for _, k := range pythonTempOrder {
				if v := getenv(k); v != "" {
					return v
				}
			}
		}
	}
	return filepath.Join(profileHome, "cache", "scratch")
}

// ShortTemp makes, removes and sweeps the per-session dirs under Home/.ap-tmp.
type ShortTemp struct {
	Home string
	// uid is the owner every dir must have; os.Getuid when nil.
	uid func() int
}

func (s ShortTemp) owner() int {
	if s.uid != nil {
		return s.uid()
	}
	return os.Getuid()
}

// Root is the directory that holds the per-session dirs.
func (s ShortTemp) Root() string { return filepath.Join(s.Home, ShortTempDir) }

// SocketLen is the socket path length a session dir under Home gives Hermes.
func (s ShortTemp) SocketLen() int {
	return HermesSocketLen(filepath.Join(s.Root(), "000000000000"))
}

// fits refuses a home too long for any session dir under it to hold Hermes's socket.
func (s ShortTemp) fits() error {
	if !filepath.IsAbs(s.Home) {
		return fmt.Errorf("the node user's home %q is not an absolute path", s.Home)
	}
	if n := s.SocketLen(); n > SocketPathBudget {
		return fmt.Errorf("the node user's home %s is too long for a short temp dir: Hermes's ssh socket under it would be %d bytes, over the %d-byte budget (home at most %d characters)",
			s.Home, n, SocketPathBudget, len(s.Home)-(n-SocketPathBudget))
	}
	return nil
}

// ownedDir is whether info is a real directory (never a symlink) owned by uid.
func ownedDir(info os.FileInfo, uid int) bool {
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == uid
}

// root makes Root (0700) when it is missing and checks it is a directory of this user's.
func (s ShortTemp) root() (string, error) {
	root := s.Root()
	if err := os.Mkdir(root, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", fmt.Errorf("benchattach: creating %s: %w", root, err)
	}
	info, err := os.Lstat(root)
	if err != nil {
		return "", fmt.Errorf("benchattach: %w", err)
	}
	if !ownedDir(info, s.owner()) {
		return "", fmt.Errorf("benchattach: %s is not a directory the node's user owns", root)
	}
	if info.Mode().Perm() != 0o700 {
		if err := os.Chmod(root, 0o700); err != nil {
			return "", fmt.Errorf("benchattach: %w", err)
		}
	}
	return root, nil
}

// Create makes a new session dir, mode 0700, and returns its path.
func (s ShortTemp) Create() (string, error) {
	if err := s.fits(); err != nil {
		return "", fmt.Errorf("benchattach: %w", err)
	}
	root, err := s.root()
	if err != nil {
		return "", err
	}
	for range 8 {
		var b [shortTempIDLen / 2]byte
		if _, err := rand.Read(b[:]); err != nil {
			return "", err
		}
		dir := filepath.Join(root, hex.EncodeToString(b[:]))
		err := os.Mkdir(dir, 0o700)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", fmt.Errorf("benchattach: creating %s: %w", dir, err)
		}
		// The umask may have taken bits away, never added them; set it exactly anyway.
		if err := os.Chmod(dir, 0o700); err != nil {
			_ = os.Remove(dir)
			return "", fmt.Errorf("benchattach: %w", err)
		}
		return dir, nil
	}
	return "", errors.New("benchattach: could not name a new short temp dir")
}

// Remove deletes a session dir Create made, and nothing else: a path outside Root, a name Create
// would not give, a symlink or another user's directory is left alone.
func (s ShortTemp) Remove(dir string) error {
	if filepath.Dir(dir) != s.Root() || !shortTempName.MatchString(filepath.Base(dir)) {
		return fmt.Errorf("benchattach: %s is not a short temp dir", dir)
	}
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !ownedDir(info, s.owner()) {
		return fmt.Errorf("benchattach: %s is not a directory the node's user owns; left alone", dir)
	}
	// RemoveAll removes a symlink inside the tree, never what it points at.
	return os.RemoveAll(dir)
}

// Sweep removes every session dir under Root. It runs when the node starts, before any session
// can have one, so each it finds was left by a node that stopped without removing it. Root
// itself, when it is not a directory of this user's, and any entry that is a symlink, another
// user's or not named as Create names them, are left alone.
func (s ShortTemp) Sweep() (removed []string, err error) {
	root := s.Root()
	info, err := os.Lstat(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !ownedDir(info, s.owner()) {
		return nil, fmt.Errorf("benchattach: %s is not a directory the node's user owns; not swept", root)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		dir := filepath.Join(root, e.Name())
		if !shortTempName.MatchString(e.Name()) {
			continue
		}
		if err := s.Remove(dir); err != nil {
			log.Printf("benchattach: sweep: %v", err)
			continue
		}
		removed = append(removed, dir)
	}
	return removed, nil
}

// nodeHome is the node user's home: $HOME, or the account's when HOME is unset.
func nodeHome() (string, error) {
	if h := os.Getenv("HOME"); h != "" {
		return h, nil
	}
	u, err := user.Current()
	if err != nil {
		return "", fmt.Errorf("the node user's home: %w", err)
	}
	return u.HomeDir, nil
}

func (m Manager) shortTemp() (ShortTemp, error) {
	if m.TempHome != "" {
		return ShortTemp{Home: m.TempHome}, nil
	}
	h, err := nodeHome()
	return ShortTemp{Home: h}, err
}

func (m Manager) getenv(k string) string {
	if m.Getenv != nil {
		return m.Getenv(k)
	}
	return os.Getenv(k)
}

// socketPlan is what Hermes would bind for a remote bench session of the profile, and what the
// node does about it.
type socketPlan struct {
	TempRoot string
	Len      int
	// Short is set when the socket would not fit: the session gets a short temp dir.
	Short    bool
	Home     string
	ShortLen int
	// Err is set when even a short temp dir cannot fit.
	Err error
}

func (m Manager) planSocket(profileDir string) socketPlan {
	p := socketPlan{TempRoot: HermesTempRoot(profileDir, m.getenv)}
	p.Len = HermesSocketLen(p.TempRoot)
	if p.Len <= SocketPathBudget {
		return p
	}
	p.Short = true
	st, err := m.shortTemp()
	if err != nil {
		p.Err = err
		return p
	}
	p.Home, p.ShortLen = st.Home, st.SocketLen()
	p.Err = st.fits()
	return p
}

// SweepShortTemp removes the short temp dirs a previous run of the node left. Call it once, at
// start, before any ACP session opens.
func (m Manager) SweepShortTemp() {
	st, err := m.shortTemp()
	if err != nil {
		log.Printf("benchattach: short temp sweep: %v", err)
		return
	}
	removed, err := st.Sweep()
	if err != nil {
		log.Printf("benchattach: short temp sweep: %v", err)
	}
	if len(removed) > 0 {
		log.Printf("benchattach: removed %d short temp dir(s) a previous run left under %s", len(removed), st.Root())
	}
}

// attachedProfile is the profile directory of the station with this key while it is attached to
// a bench. It reads the journal without the attach lock: records are replaced atomically, and an
// ACP open must not wait behind another station's attach.
func (m Manager) attachedProfile(stationKey string) (string, bool) {
	for _, id := range stations(m.Root) {
		r, ok, err := readRecord(m.Root, id)
		if err != nil || !ok || r.State == stateAttaching || r.StationKey != stationKey {
			continue
		}
		return r.ProfileDir, true
	}
	return "", false
}

// ACPScope is the acp.LaunchScope of a node that attaches stations to benches. A session for a
// station attached to a bench whose Hermes SSH socket would not fit gets TMPDIR, TMP and TEMP
// pointed at a new short temp dir, removed when the process is gone. Every other session gets
// nothing. A socket that cannot fit even under a short temp dir refuses the session, naming why.
func (m Manager) ACPScope(stationKey string) ([]string, func(), error) {
	profileDir, ok := m.attachedProfile(stationKey)
	if !ok {
		return nil, nil, nil
	}
	p := m.planSocket(profileDir)
	if !p.Short {
		return nil, nil, nil
	}
	if p.Err != nil {
		return nil, nil, fmt.Errorf("benchattach: %s: Hermes's ssh socket under %s would be %d bytes, over the %d-byte budget, and %w",
			stationKey, p.TempRoot, p.Len, SocketPathBudget, p.Err)
	}
	st, err := m.shortTemp()
	if err != nil {
		return nil, nil, err
	}
	dir, err := st.Create()
	if err != nil {
		return nil, nil, err
	}
	log.Printf("benchattach: %s: Hermes's ssh socket under %s would be %d bytes; this session's temp dir is %s",
		stationKey, p.TempRoot, p.Len, dir)
	var once sync.Once
	release := func() {
		once.Do(func() {
			if err := st.Remove(dir); err != nil {
				log.Printf("benchattach: removing %s: %v", dir, err)
			}
		})
	}
	return []string{"TMPDIR=" + dir, "TMP=" + dir, "TEMP=" + dir}, release, nil
}
