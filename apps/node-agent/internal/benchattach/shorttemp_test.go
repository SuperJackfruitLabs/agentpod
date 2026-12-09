package benchattach

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/acp"
)

// The shape of the failing path: a 15-character profile name under /home/agentpod.
const failingSocket = "/home/agentpod/.hermes/profiles/a-profile-named/cache/scratch/hermes-ssh/fedcba9876543210.sock.0123456789abcdef"

func envOf(vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

// pathOfLen is an absolute path of exactly n bytes.
func pathOfLen(n int) string { return "/" + strings.Repeat("a", n-1) }

func TestHermesSocketLenIsTheFailingPath(t *testing.T) {
	root := HermesTempRoot("/home/agentpod/.hermes/profiles/a-profile-named", envOf(nil))
	if root != "/home/agentpod/.hermes/profiles/a-profile-named/cache/scratch" {
		t.Fatalf("temp root = %q", root)
	}
	if got := HermesSocketLen(root); got != len(failingSocket) {
		t.Fatalf("socket length = %d, the failing path is %d", got, len(failingSocket))
	}
	if SocketPathBudget != 103 {
		t.Fatalf("budget = %d, want 108 - NUL - margin 4", SocketPathBudget)
	}
}

func TestHermesTempRootFollowsHermes(t *testing.T) {
	home := "/h/.hermes/profiles/p"
	scratch := home + "/cache/scratch"
	for _, c := range []struct {
		name string
		env  map[string]string
		want string
	}{
		{"nothing set", nil, scratch},
		{"blank is unset", map[string]string{"TMPDIR": "  "}, scratch},
		{"the caller's TMPDIR is respected", map[string]string{"TMPDIR": "/t"}, "/t"},
		{"Python reads TEMP before TMP", map[string]string{"TMP": "/b", "TEMP": "/a"}, "/a"},
		{"Hermes's own marker is re-derived", map[string]string{"TMPDIR": "/old/scratch", "TMP": "/old/scratch", "TEMP": "/old/scratch",
			"HERMES_SCRATCH_DIR": "/old/scratch"}, scratch},
	} {
		if got := HermesTempRoot(home, envOf(c.env)); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

// At the budget fits; one byte over gets a short temp dir; a home too long for even that fails.
func TestPlanSocketFitsAtTheLimitAndNotOver(t *testing.T) {
	home := "/home/agentpod"
	maxRoot := SocketPathBudget - hermesSocketTail
	plan := func(tmp string, tempHome string) socketPlan {
		m := Manager{TempHome: tempHome, Getenv: envOf(map[string]string{"TMPDIR": tmp})}
		return m.planSocket("/unused")
	}
	if p := plan(pathOfLen(maxRoot), home); p.Short || p.Len != SocketPathBudget {
		t.Fatalf("at the limit: %+v", p)
	}
	if p := plan(pathOfLen(maxRoot+1), home); !p.Short || p.Err != nil || p.ShortLen > SocketPathBudget {
		t.Fatalf("one over: %+v", p)
	}
	longest := pathOfLen(maxRoot - len("/"+ShortTempDir+"/") - shortTempIDLen)
	if p := plan(pathOfLen(maxRoot+1), longest); p.Err != nil || p.ShortLen != SocketPathBudget {
		t.Fatalf("longest home: %+v", p)
	}
	if p := plan(pathOfLen(maxRoot+1), longest+"b"); p.Err == nil || !strings.Contains(p.Err.Error(), "too long") {
		t.Fatalf("home one too long: %+v", p)
	}
}

// writeAttached journals an attached station whose profile is profileDir.
func writeAttached(t *testing.T, root, id, stationKey, profileDir, state string) {
	t.Helper()
	if err := writeRecord(root, record{StationID: id, StationKey: stationKey, State: state, ProfileDir: profileDir,
		ValidBefore: time.Now().Add(time.Hour)}); err != nil {
		t.Fatal(err)
	}
}

// longProfile is a profile dir whose scratch puts Hermes's socket over the budget.
var longProfile = "/home/agentpod/.hermes/profiles/a-long-profile-name"

func scopeManager(t *testing.T) (Manager, string) {
	t.Helper()
	home := shortHome(t)
	return Manager{Root: t.TempDir(), TempHome: home, Getenv: envOf(nil)}, home
}

// shortHome is a home short enough for a short temp dir, removed after the test.
func shortHome(t *testing.T) string {
	t.Helper()
	home, err := os.MkdirTemp("/tmp", "h")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(home) })
	return home
}

func TestACPScopeOnlyForAnAttachedStationWhoseSocketWouldNotFit(t *testing.T) {
	m, home := scopeManager(t)
	writeAttached(t, m.Root, "st_long", "hermes:a-long-profile-name", longProfile, stateAttached)
	writeAttached(t, m.Root, "st_short", "hermes:ok", "/home/agentpod/.hermes/profiles/ok", stateAttached)
	writeAttached(t, m.Root, "st_half", "hermes:a-long-profile-half", longProfile, stateAttaching)

	for _, k := range []string{"hermes:not-attached", "hermes:ok", "hermes:a-long-profile-half"} {
		env, release, err := m.ACPScope(k)
		if env != nil || release != nil || err != nil {
			t.Errorf("%s: %v, %v; want no change", k, env, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(home, ShortTempDir)); !os.IsNotExist(err) {
		t.Fatalf("a session that needs no short temp dir made %s", ShortTempDir)
	}

	env, release, err := m.ACPScope("hermes:a-long-profile-name")
	if err != nil || len(env) != 3 || release == nil {
		t.Fatalf("long profile: %v, %v", env, err)
	}
	dir := strings.TrimPrefix(env[0], "TMPDIR=")
	if env[1] != "TMP="+dir || env[2] != "TEMP="+dir {
		t.Fatalf("env = %v", env)
	}
	if filepath.Dir(dir) != filepath.Join(home, ShortTempDir) || !shortTempName.MatchString(filepath.Base(dir)) {
		t.Fatalf("dir = %s", dir)
	}
	if n := HermesSocketLen(dir); n > SocketPathBudget {
		t.Fatalf("socket under the short dir is %d bytes", n)
	}
	for _, p := range []string{filepath.Dir(dir), dir} {
		info, err := os.Lstat(p)
		if err != nil || info.Mode().Perm() != 0o700 || !ownedDir(info, os.Getuid()) {
			t.Fatalf("%s: %v %v", p, info.Mode(), err)
		}
	}
	mustWrite(t, filepath.Join(dir, "hermes-ssh", "x.sock"), "")
	release()
	release()
	if _, err := os.Lstat(dir); !os.IsNotExist(err) {
		t.Fatalf("release left %s: %v", dir, err)
	}
}

func TestACPScopeRefusesWhenTheHomeIsTooLong(t *testing.T) {
	m, _ := scopeManager(t)
	m.TempHome = filepath.Join(shortHome(t), strings.Repeat("h", 40))
	writeAttached(t, m.Root, "st_long", "hermes:a-long-profile-name", longProfile, stateAttached)
	env, release, err := m.ACPScope("hermes:a-long-profile-name")
	if err == nil || env != nil || release != nil || !strings.Contains(err.Error(), "too long for a short temp dir") {
		t.Fatalf("%v, %v", env, err)
	}
	if _, err := os.Lstat(filepath.Join(m.TempHome, ShortTempDir)); !os.IsNotExist(err) {
		t.Fatal("a refused session made a directory")
	}
}

// The launch as the node does it: today's code started this session with no TMPDIR, and Hermes
// put its socket under the profile's scratch.
func TestRemoteBenchSessionLaunchesWithAShortTempDir(t *testing.T) {
	m, home := scopeManager(t)
	writeAttached(t, m.Root, "st_long", "hermes:a-long-profile-name", longProfile, stateAttached)
	mgr := acp.NewManager()
	mgr.SetLaunchScope(m.ACPScope)
	defer mgr.Shutdown()

	open := func(k string) string {
		out := filepath.Join(t.TempDir(), "tmpdir")
		s, err := mgr.Open(k, "", []string{"/bin/sh", "-c", `printf %s "$TMPDIR" > "$0"`, out}, t.TempDir(), nil)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		s.OnExit(func(string) { close(done) })
		<-done
		return read(t, out)
	}
	got := open("hermes:a-long-profile-name")
	if filepath.Dir(got) != filepath.Join(home, ShortTempDir) {
		t.Fatalf("remote bench session TMPDIR = %q, want one under %s", got, filepath.Join(home, ShortTempDir))
	}
	waitGone(t, got)
	if got := open("hermes:ordinary"); got != os.Getenv("TMPDIR") {
		t.Fatalf("ordinary session TMPDIR = %q, want the node's own %q", got, os.Getenv("TMPDIR"))
	}
}

func waitGone(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s is still there after its session ended", path)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestShortTempRemoveTouchesOnlyItsOwnDirs(t *testing.T) {
	st := ShortTemp{Home: shortHome(t)}
	dir, err := st.Create()
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(st.Home, "keep")
	mustWrite(t, filepath.Join(outside, "f"), "x")
	for _, p := range []string{outside, filepath.Join(st.Root(), "not-ours"), filepath.Join(dir, "..", "..", "keep")} {
		if err := st.Remove(p); err == nil {
			t.Errorf("Remove(%s) succeeded", p)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "f")); err != nil {
		t.Fatal(err)
	}
	if err := (ShortTemp{Home: st.Home, uid: func() int { return os.Getuid() + 1 }}).Remove(dir); err == nil {
		t.Fatal("removed a directory another user owns")
	}
	if err := st.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := st.Remove(dir); err != nil {
		t.Fatalf("removing a gone dir: %v", err)
	}
}

// A root that is a symlink is never followed: neither created through nor swept.
func TestShortTempRootSymlinkIsLeftAlone(t *testing.T) {
	st := ShortTemp{Home: shortHome(t)}
	elsewhere := t.TempDir()
	stale := filepath.Join(elsewhere, "0123456789ab")
	mustWrite(t, filepath.Join(stale, "f"), "x")
	if err := os.Symlink(elsewhere, st.Root()); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Create(); err == nil {
		t.Fatal("created a dir through a symlinked root")
	}
	if _, err := st.Sweep(); err == nil {
		t.Fatal("swept a symlinked root")
	}
	if _, err := os.Stat(filepath.Join(stale, "f")); err != nil {
		t.Fatal("the sweep followed the root's symlink")
	}
}

func TestShortTempSweep(t *testing.T) {
	st := ShortTemp{Home: shortHome(t)}
	staleA, err := st.Create()
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(staleA, "hermes-ssh", "deep", "f"), "x")
	staleB, err := st.Create()
	if err != nil {
		t.Fatal(err)
	}
	// A symlink named like a session dir, pointing at something that must survive.
	target := t.TempDir()
	mustWrite(t, filepath.Join(target, "precious"), "x")
	link := filepath.Join(st.Root(), "aaaaaaaaaaaa")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	// Something that is not a session dir.
	other := filepath.Join(st.Root(), "notes")
	mustWrite(t, filepath.Join(other, "f"), "x")

	// Another user's dirs are never removed.
	foreign := ShortTemp{Home: st.Home, uid: func() int { return os.Getuid() + 1 }}
	if removed, err := foreign.Sweep(); err == nil || len(removed) != 0 {
		t.Fatalf("a root another user owns was swept: %v, %v", removed, err)
	}
	removed, err := st.Sweep()
	if err != nil {
		t.Fatal(err)
	}
	if len(removed) != 2 {
		t.Fatalf("removed %v, want the two stale session dirs", removed)
	}
	for _, p := range []string{staleA, staleB} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("%s survived the sweep", p)
		}
	}
	for _, p := range []string{link, filepath.Join(target, "precious"), filepath.Join(other, "f")} {
		if _, err := os.Lstat(p); err != nil {
			t.Errorf("%s was removed: %v", p, err)
		}
	}
}

// A session dir another user owns, in a root this user owns, survives the sweep.
func TestShortTempSweepLeavesAForeignOwnedDir(t *testing.T) {
	st := ShortTemp{Home: shortHome(t)}
	dir, err := st.Create()
	if err != nil {
		t.Fatal(err)
	}
	var stat syscall.Stat_t
	if err := syscall.Lstat(dir, &stat); err != nil {
		t.Fatal(err)
	}
	// The root is ours; this one dir is judged by an owner it does not have.
	other := int(stat.Uid) + 1
	picky := ShortTemp{Home: st.Home, uid: func() int { return other }}
	if err := picky.Remove(dir); err == nil {
		t.Fatal("removed a dir not owned by the expected user")
	}
	if _, err := os.Lstat(dir); err != nil {
		t.Fatal(err)
	}
}

func TestPreflightSocketLines(t *testing.T) {
	maxRoot := SocketPathBudget - hermesSocketTail
	for _, c := range []struct {
		name     string
		tmp      string
		home     string
		ok       bool
		contains string
	}{
		{"fits", pathOfLen(maxRoot), "/home/agentpod", true, "103 bytes under"},
		{"short temp dir", pathOfLen(maxRoot + 1), "/home/agentpod", true, "short temp dir will be used"},
		{"cannot fit", pathOfLen(maxRoot + 1), pathOfLen(40), false, "too long for a short temp dir"},
	} {
		f := readyFixture(t)
		f.m.TempHome, f.m.Getenv = c.home, envOf(map[string]string{"TMPDIR": c.tmp})
		checks, err := f.m.Preflight(context.Background(), station, key)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := byName(checks)[CheckSSHSocket]
		if !ok || got.OK != c.ok || got.Warn || !strings.Contains(got.Detail, c.contains) {
			t.Errorf("%s: %+v", c.name, got)
		}
		if !c.ok && !strings.Contains(got.Next, "at most 32 characters") {
			t.Errorf("%s: next = %q", c.name, got.Next)
		}
		if _, err := os.Lstat(filepath.Join(c.home, ShortTempDir)); c.home != "/home/agentpod" && !os.IsNotExist(err) {
			t.Errorf("%s: the preflight wrote a directory", c.name)
		}
	}
}
