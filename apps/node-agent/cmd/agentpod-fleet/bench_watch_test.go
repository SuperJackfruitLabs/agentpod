package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const watchReply = `{"certificate":"ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t",
"user":"b-0123456789abcdef0123456789abcdef","address":"10.0.0.5:2222",
"hostKey":"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGhvc3Qta2V5LWZpeHR1cmU",
"hostKeyFingerprint":"SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","workingDirectory":"/bounded/benches/card-1",
"validBefore":"2026-11-29T12:15:00Z","grantId":"89abcdef0123456789abcdef01234567","grantExpiresAt":"2026-11-29T20:00:00Z",
"principal":"agentpod:usr_1"}`

const watcherPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHdhdGNoZXIta2V5LWZpeHR1cmU watcher@example"

// TestFleetBenchWatchWritesCertAndKnownHosts: the public key goes to the hub, and the reply becomes
// a certificate file beside the key (where OpenSSH looks for it), a known_hosts line pinning the
// bench host, and the ssh line that uses both.
func TestFleetBenchWatchWritesCertAndKnownHosts(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, watchReply)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	dir := t.TempDir()
	pub := filepath.Join(dir, "id_watch.pub")
	if err := os.WriteFile(pub, []byte(watcherPublicKey+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	kh := filepath.Join(dir, "bench_known_hosts")
	out, code := run(t, bin, env, "bench", "watch", "card_abc123", "--public-key", pub, "--hours", "3", "--known-hosts-out", kh)
	if code != 0 {
		t.Fatalf("exit = %d\n%s", code, out)
	}
	method, path, _, body, _ := rec.snapshot()
	if method != http.MethodPost || path != "/api/admin/bench/watch" {
		t.Fatalf("called %s %s", method, path)
	}
	if got, want := mustJSON(t, body), mustJSON(t, map[string]any{"cardId": "card_abc123", "publicKey": watcherPublicKey, "hours": 3}); got != want {
		t.Errorf("body = %s\nwant   %s", got, want)
	}
	cert := filepath.Join(dir, "id_watch-cert.pub")
	for file, want := range map[string]string{
		cert: "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29t\n",
		kh:   "[10.0.0.5]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGhvc3Qta2V5LWZpeHR1cmU\n",
	} {
		got, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != want {
			t.Errorf("%s = %q, want %q", file, got, want)
		}
		info, err := os.Stat(file)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o644 {
			t.Errorf("%s mode = %v, want 0644", file, info.Mode().Perm())
		}
	}
	key := filepath.Join(dir, "id_watch")
	line := "ssh -i " + key + " -o CertificateFile=" + cert + " -o UserKnownHostsFile=" + kh +
		" -o StrictHostKeyChecking=yes -p 2222 b-0123456789abcdef0123456789abcdef@10.0.0.5"
	for _, want := range []string{line, "/bounded/benches/card-1", "2026-11-29T12:15:00Z", "2026-11-29T20:00:00Z"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}

	// Without --hours the hub's default is used, and --certificate-out is honoured.
	other := filepath.Join(dir, "elsewhere-cert.pub")
	if out, code := run(t, bin, env, "bench", "watch", "card_abc123", "--public-key", pub, "--certificate-out", other); code != 0 {
		t.Fatalf("exit = %d\n%s", code, out)
	}
	if _, _, _, body, _ = rec.snapshot(); mustJSON(t, body) != mustJSON(t, map[string]any{"cardId": "card_abc123", "publicKey": watcherPublicKey}) {
		t.Errorf("body without --hours = %v", body)
	}
	if _, err := os.Stat(other); err != nil {
		t.Errorf("--certificate-out not written: %v", err)
	}

	// unwatch names the card and prints how many grants were removed.
	unrec := &recorded{}
	unsrv := unrec.server(t, `{"removed":2}`)
	out, code = run(t, bin, []string{"AGENTPOD_HUB=" + unsrv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")},
		"bench", "unwatch", "card_abc123")
	if code != 0 {
		t.Fatalf("unwatch exit = %d\n%s", code, out)
	}
	if _, path, _, body, _ := unrec.snapshot(); path != "/api/admin/bench/unwatch" || mustJSON(t, body) != `{"cardId":"card_abc123"}` {
		t.Errorf("unwatch called %s %v", path, body)
	}
	if !strings.Contains(out, "removed 2") {
		t.Errorf("unwatch output %q", out)
	}
}

// TestFleetBenchWatchRefusesPrivateKeyFile: a private key handed to --public-key never leaves the
// machine; nor does a request go out without a key or a card.
func TestFleetBenchWatchRefusesPrivateKeyFile(t *testing.T) {
	bin := build(t)
	rec := &recorded{}
	srv := rec.server(t, watchReply)
	env := []string{"AGENTPOD_HUB=" + srv.URL, "AGENTPOD_TOKEN=" + jwtish("prn_operator", "human")}
	dir := t.TempDir()
	private := filepath.Join(dir, "id_watch")
	if err := os.WriteFile(private, []byte("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, code := run(t, bin, env, "bench", "watch", "card_abc123", "--public-key", private)
	if code == 0 {
		t.Fatalf("a private key file was accepted:\n%s", out)
	}
	if !strings.Contains(out, "is a private key") {
		t.Errorf("the refusal does not say why:\n%s", out)
	}
	if strings.Contains(out, "b3BlbnNzaC1rZXktdjEAAAAA") {
		t.Errorf("the private key was echoed:\n%s", out)
	}
	for _, args := range [][]string{{"bench", "watch", "card_abc123"}, {"bench", "watch", "--public-key", private}, {"bench", "unwatch"}} {
		if _, code := run(t, bin, env, args...); code != 2 {
			t.Errorf("%v: exit = %d, want 2", args, code)
		}
	}
	if _, _, _, _, calls := rec.snapshot(); calls != 0 {
		t.Errorf("the hub was called %d times, want 0", calls)
	}
}
