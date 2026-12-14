package stkclient

import (
	"reflect"
	"strings"
	"testing"
)

const prn = "prn_0123456789abcdef0123"

func newBroker(out, errOut string, code int) (BrokerClient, *[]call) {
	var calls []call
	c, err := NewCommand([]string{"sudo", "-n", "-u", "stk", "env", "STK_HOME=/var/lib/stk", "/usr/local/bin/stk"}, Options{
		Run: stub(out, errOut, code, nil, &calls),
	})
	if err != nil {
		panic(err)
	}
	return c, &calls
}

func TestNewCommandRefusesAnEmptyCommand(t *testing.T) {
	for _, argv := range [][]string{nil, {}, {""}, {"  "}} {
		if _, err := NewCommand(argv, Options{}); err == nil {
			t.Fatalf("NewCommand(%q) accepted an empty command", argv)
		}
	}
}

func TestBrokerHandoverOpenRunsThePrefixWithThePrincipalAndEnvelopeOnStdin(t *testing.T) {
	c, calls := newBroker(`{"service":"forge","stored":true}`, "", 0)
	if err := c.HandoverOpenFor(ctx(), "forge", prn, secretEnvelope); err != nil {
		t.Fatal(err)
	}
	got := (*calls)[0]
	if got.name != "sudo" {
		t.Fatalf("name = %q", got.name)
	}
	want := []string{"-n", "-u", "stk", "env", "STK_HOME=/var/lib/stk", "/usr/local/bin/stk", "handover", "open", "forge", "--principal", prn, "--json"}
	if !reflect.DeepEqual(got.args, want) {
		t.Fatalf("args = %v want %v", got.args, want)
	}
	if string(got.stdin) != secretEnvelope {
		t.Fatalf("stdin = %q", got.stdin)
	}
	for _, a := range got.args {
		if strings.Contains(a, secretEnvelope) {
			t.Fatal("envelope on the command line")
		}
	}
}

func TestBrokerHandoverOpenRequiresStored(t *testing.T) {
	c, _ := newBroker(`{"service":"forge","stored":false}`, "", 0)
	if err := c.HandoverOpenFor(ctx(), "forge", prn, secretEnvelope); err == nil {
		t.Fatal("stored:false accepted")
	}
}

func TestBrokerRefusesABadPrincipalBeforeRunning(t *testing.T) {
	c, calls := newBroker(`{"stored":true}`, "", 0)
	for _, p := range []string{"", "prn_", "prn_0123456789ABCDEF0123", "prn_0123456789abcdef01234", "x_0123456789abcdef0123", "prn_0123456789abcdef012;"} {
		if err := c.HandoverOpenFor(ctx(), "forge", p, secretEnvelope); err == nil {
			t.Fatalf("principal %q accepted", p)
		}
		if err := c.ForgetFor(ctx(), "forge", p); err == nil {
			t.Fatalf("forget principal %q accepted", p)
		}
	}
	if len(*calls) != 0 {
		t.Fatalf("stk ran %d times", len(*calls))
	}
}

func TestBrokerForgetRunsForgetWithThePrincipal(t *testing.T) {
	c, calls := newBroker("forgotten", "", 0)
	if err := c.ForgetFor(ctx(), "forge", prn); err != nil {
		t.Fatal(err)
	}
	args := (*calls)[0].args
	tail := args[len(args)-4:]
	if !reflect.DeepEqual(tail, []string{"forget", "forge", "--principal", prn}) {
		t.Fatalf("args = %v", args)
	}
}

func TestBrokerAccessLoadedReadsTheDoctorAccessLine(t *testing.T) {
	loaded := `{"checks":[{"name":"access","ok":true,"detail":"access: policy version 4, refreshed 3s ago"}],"isolation":{"level":"same-user"}}`
	c, calls := newBroker(loaded, "", 0)
	ok, err := c.AccessLoaded(ctx())
	if err != nil || !ok {
		t.Fatalf("loaded = %v, %v", ok, err)
	}
	if a := (*calls)[0].args; !reflect.DeepEqual(a[len(a)-2:], []string{"doctor", "--json"}) {
		t.Fatalf("args = %v", a)
	}
	notLoaded := `{"checks":[{"name":"access","ok":false,"warn":true,"detail":"access: not loaded (the first refresh has not finished)"}],"isolation":{"level":"same-user"}}`
	c, _ = newBroker(notLoaded, "", 0)
	if ok, err := c.AccessLoaded(ctx()); err != nil || ok {
		t.Fatalf("not loaded = %v, %v", ok, err)
	}
	c, _ = newBroker(`{"checks":[],"isolation":{"level":"same-user"}}`, "", 0)
	if ok, _ := c.AccessLoaded(ctx()); ok {
		t.Fatal("no access line counted as loaded")
	}
}

// stk's doctor --json exits non-zero when any check fails (credentials, leak check, live probe);
// only the access line decides whether the broker's access is loaded.
func TestBrokerAccessLoadedReadsDoctorWhateverItsExit(t *testing.T) {
	loaded := `{"checks":[{"name":"credentials","ok":false,"detail":"forge: no credential"},{"name":"access","ok":true,"detail":"access: policy version 4, refreshed 3s ago"}],"isolation":{"level":"same-user"}}`
	c, _ := newBroker(loaded, "1 check failed", 1)
	if ok, err := c.AccessLoaded(ctx()); err != nil || !ok {
		t.Fatalf("exit 1 with access healthy = %v, %v", ok, err)
	}
	notLoaded := `{"checks":[{"name":"credentials","ok":false,"detail":"forge: no credential"},{"name":"access","ok":false,"detail":"access: not loaded"}],"isolation":{"level":"same-user"}}`
	c, _ = newBroker(notLoaded, "2 checks failed", 1)
	if ok, err := c.AccessLoaded(ctx()); err != nil || ok {
		t.Fatalf("exit 1 with access not loaded = %v, %v", ok, err)
	}
	c, _ = newBroker("doctor crashed", "boom", 1)
	if _, err := c.AccessLoaded(ctx()); err == nil {
		t.Fatal("unparseable doctor output accepted")
	}
}
