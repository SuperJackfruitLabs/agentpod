package descriptor

import (
	"context"
	"testing"
)

// fakeDescriptor is a minimal test-only Descriptor.
type fakeDescriptor struct {
	harness  string
	stations []Station
}

func (f *fakeDescriptor) Harness() string { return f.harness }

func (f *fakeDescriptor) Detect() ([]Station, error) { return f.stations, nil }

func (f *fakeDescriptor) Health(key string) (Health, error) {
	return Health{Running: true}, nil
}

func (f *fakeDescriptor) ListDir(key, path string) ([]FsEntry, error) {
	return []FsEntry{{Name: "file.txt", Path: path + "/file.txt", Type: "file"}}, nil
}

func (f *fakeDescriptor) ReadFile(key, path string, maxBytes int64) ([]byte, string, bool, error) {
	return []byte("hello"), "utf8", false, nil
}

func (f *fakeDescriptor) TailLogs(ctx context.Context, key string, follow bool, emit func([]byte) error) error {
	return emit([]byte("log line\n"))
}

// --- Registry tests ---

func TestRegistryDetectAll(t *testing.T) {
	reg := NewRegistry()
	fake := &fakeDescriptor{
		harness: "fake",
		stations: []Station{
			{Key: "fake:s1", Harness: "fake", Kind: "agent", DisplayName: "S1", Capabilities: []string{}},
		},
	}
	reg.Register(fake)

	stations := reg.DetectAll()
	if len(stations) != 1 {
		t.Fatalf("expected 1 station, got %d", len(stations))
	}
	if stations[0].Key != "fake:s1" {
		t.Fatalf("expected key fake:s1, got %s", stations[0].Key)
	}
}

func TestRegistryFor_FullKey(t *testing.T) {
	reg := NewRegistry()
	reg.Register(&fakeDescriptor{harness: "fake"})

	d, err := reg.For("fake:s1")
	if err != nil {
		t.Fatalf("For(fake:s1): %v", err)
	}
	if d.Harness() != "fake" {
		t.Fatalf("expected harness fake, got %s", d.Harness())
	}
}

func TestRegistryFor_BareHarness(t *testing.T) {
	reg := NewRegistry()
	reg.Register(&fakeDescriptor{harness: "fake"})

	d, err := reg.For("fake")
	if err != nil {
		t.Fatalf("For(fake): %v", err)
	}
	if d.Harness() != "fake" {
		t.Fatalf("expected harness fake, got %s", d.Harness())
	}
}

func TestRegistryFor_Unknown(t *testing.T) {
	reg := NewRegistry()
	_, err := reg.For("unknown:key")
	if err == nil {
		t.Fatal("expected error for unknown harness")
	}
}

// What the node's owner turned off is not advertised on any station, and the descriptor's own
// list is left as it was.
func TestRegistryWithholdsCapabilitiesTheOwnerTurnedOff(t *testing.T) {
	own := []string{"health", "fs.read", "fs.write", "terminal"}
	reg := NewRegistry()
	reg.Register(&fakeDescriptor{harness: "fake", stations: []Station{
		{Key: "fake:s1", Harness: "fake", Kind: "agent", DisplayName: "S1", Capabilities: own},
	}})

	has := func(caps []string, want string) bool {
		for _, c := range caps {
			if c == want {
				return true
			}
		}
		return false
	}
	if got := reg.DetectAll()[0].Capabilities; !has(got, "terminal") || !has(got, "fs.write") {
		t.Fatalf("nothing withheld, yet capabilities = %v", got)
	}

	reg.WithholdCapability("terminal")
	got := reg.DetectAll()[0].Capabilities
	if has(got, "terminal") {
		t.Errorf("terminal still advertised: %v", got)
	}
	if !has(got, "fs.write") || !has(got, "fs.read") || !has(got, "health") {
		t.Errorf("withholding terminal dropped something else: %v", got)
	}

	reg.WithholdCapability("fs.write")
	got = reg.DetectAll()[0].Capabilities
	if has(got, "fs.write") || has(got, "terminal") {
		t.Errorf("fs.write or terminal still advertised: %v", got)
	}
	if len(own) != 4 || own[2] != "fs.write" || own[3] != "terminal" {
		t.Errorf("the descriptor's own list was changed: %v", own)
	}
}
