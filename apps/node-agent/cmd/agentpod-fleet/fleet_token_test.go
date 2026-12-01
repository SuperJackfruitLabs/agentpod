package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcred"
)

const (
	tokDevID     = "dev_0123456789abcdef0123"
	tokDevSecret = "s3cret-device-secret"
)

func tokenEnv(t *testing.T, planeURL string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	if planeURL == "" {
		return
	}
	d := fleetcred.Device{ID: tokDevID, Secret: tokDevSecret, Hub: "https://hub.test", PlaneURL: planeURL, Audience: "https://hub.test"}
	if err := fleetcred.SaveDevice(d); err != nil {
		t.Fatal(err)
	}
	if err := fleetcred.Save("stored-hub-token", "https://hub.test"); err != nil {
		t.Fatal(err)
	}
}

func runToken(args []string, tty bool) (string, string, int) {
	var out, errb bytes.Buffer
	code := fleetToken(args, &out, &errb, func() bool { return tty })
	return out.String(), errb.String(), code
}

func TestFleetTokenRefusesATerminal(t *testing.T) {
	tokenEnv(t, "")
	out, errs, code := runToken([]string{"--audience", "https://h.example"}, true)
	if code == 0 || out != "" || !strings.Contains(errs, "fleet token prints a bearer token: pipe it") {
		t.Fatalf("code=%d out=%q err=%q", code, out, errs)
	}
}

func TestFleetTokenRefusesANonHTTPSAudience(t *testing.T) {
	tokenEnv(t, "")
	for _, a := range []string{"", "http://h.example", "h.example", "/x", "file:///etc/passwd"} {
		args := []string{"--audience", a}
		if a == "" {
			args = nil
		}
		out, _, code := runToken(args, false)
		if code == 0 || out != "" {
			t.Fatalf("audience %q: code=%d out=%q", a, code, out)
		}
	}
}

func TestFleetTokenNotSignedIn(t *testing.T) {
	tokenEnv(t, "")
	_, errs, code := runToken([]string{"--audience", "https://h.example"}, false)
	if code == 0 || !strings.Contains(errs, "Not signed in to a fleet.") {
		t.Fatalf("code=%d err=%q", code, errs)
	}
}

func TestFleetTokenPostsTheAudiencePrintsOnlyTheTokenAndStoresNothing(t *testing.T) {
	var gotAud, gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b map[string]string
		_ = json.NewDecoder(r.Body).Decode(&b)
		gotAud, gotAuth = b["audience"], r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"access_token":"minted-for-host"}`))
	}))
	defer srv.Close()
	// ValidatePlaneURL allows plain http only for loopback, which httptest uses.
	tokenEnv(t, srv.URL)
	tokBefore, _ := os.ReadFile(fleetcred.Path())
	devBefore, _ := os.ReadFile(fleetcred.DevicePath())

	out, errs, code := runToken([]string{"--audience", "https://h-0f3a9c.hosts.example"}, false)
	if code != 0 || out != "minted-for-host\n" {
		t.Fatalf("code=%d out=%q err=%q", code, out, errs)
	}
	if gotAud != "https://h-0f3a9c.hosts.example" {
		t.Fatalf("posted audience %q", gotAud)
	}
	if gotAuth != "Bearer "+tokDevID+":"+tokDevSecret {
		t.Fatal("the device credential was not sent as the bearer")
	}
	if strings.Contains(out+errs, tokDevSecret) {
		t.Fatal("device secret leaked")
	}
	tokAfter, _ := os.ReadFile(fleetcred.Path())
	devAfter, _ := os.ReadFile(fleetcred.DevicePath())
	if !bytes.Equal(tokBefore, tokAfter) || !bytes.Equal(devBefore, devAfter) {
		t.Fatal("stored token or device credential changed")
	}
	if d, _ := fleetcred.LoadDevice(); d.Audience != "https://hub.test" {
		t.Fatalf("stored audience changed to %q", d.Audience)
	}
}

func TestFleetTokenRefusalCarriesNoSecret(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
	}))
	defer srv.Close()
	tokenEnv(t, srv.URL)
	out, errs, code := runToken([]string{"--audience", "https://h.example"}, false)
	if code == 0 || out != "" || strings.Contains(errs, tokDevSecret) {
		t.Fatalf("code=%d out=%q err=%q", code, out, errs)
	}
}
