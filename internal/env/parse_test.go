package env

import (
	"testing"
)

var corpus = []string{
	"",
	"A=1\n",
	"A=1",
	"export A=1\nB=2\n",
	"  export   A='x y'\n",
	"A='multi\nline\nB=inside'\nB=2\n",
	"A='open\nB=2\n",
	"A=\"plain\"\nB=\"$HOME\"\n",
	"A=x # comment\nB=y#notcomment\n",
	"A=x;rm -rf /\n",
	"A=$(id)\n",
	"A=$HOME\n",
	"B=1\nA=x$y\n",
	"A=~/x\n",
	"# just a comment\n\n   \nA=1\r\nB='crlf'\r\n",
	"A=1\nA=2\n",
	"A='it'\"'\"'s'\n",
	"not an assignment\nA=1\n",
	"A=x\\\ny\n",
	"A= 1\n",
	"A=\tB\n",
	"1A=x\n",
	"A=x y\n",
	"A='x' # c\n",
	"A=$'esc\\'aped'\nB=after\n",
	"A=\"dq \\\" esc\"\nB=after\n",
	"A='a'\"b\"c\n",
	"export\tA=1\nexport B\n",
	"A=x # ' not a quote\nB=1\n",
	"A='x # not a comment'\nB=1\n",
	"A=café\nB='naïve'\n",
	"A=\x92\xff\n",
}

func TestRead(t *testing.T) {
	cases := []struct {
		content, key, want string
		status             int
	}{
		{"", "A", "", NotFound},
		{"A=1\n", "A", "1", Found},
		{"A=1", "A", "1", Found},
		{"export A=1\nB=2\n", "A", "1", Found},
		{"export A=1\nB=2\n", "C", "", NotFound},
		{"  export   A='x y'\n", "A", "x y", Found},
		{"A='multi\nline\nB=inside'\nB=2\n", "A", "multi\nline\nB=inside", Found},
		{"A='multi\nline\nB=inside'\nB=2\n", "B", "2", Found},
		{"A='open\nB=2\n", "A", "", Refused},
		{"A=\"plain\"\nB=\"$HOME\"\n", "A", "", Refused},
		{"A=x # comment\nB=y#notcomment\n", "A", "x", Found},
		{"A=x # comment\nB=y#notcomment\n", "B", "y#notcomment", Found},
		{"A=x;rm -rf /\n", "A", "", Refused},
		{"A=$(id)\n", "A", "", Refused},
		{"# just a comment\n\n   \nA=1\r\nB='crlf'\r\n", "B", "crlf", Found},
		{"A=1\nA=2\n", "A", "2", Found},
		{"A='it'\"'\"'s'\n", "A", "it's", Found},
		{"A='a'\"b\"c\n", "A", "abc", Found},
		{"A='x # not a comment'\nB=1\n", "A", "x # not a comment", Found},
		{"A=\x92\xff\n", "A", "\x92\xff", Found},
	}
	for _, c := range cases {
		v, st := Lookup(c.content, c.key)
		if v != c.want || st != c.status {
			t.Errorf("Lookup(%q, %s) = %q %d, want %q %d", c.content, c.key, v, st, c.want, c.status)
		}
	}
	for _, c := range corpus {
		// Corpus stays exercised without panics across keys A/B/C.
		for _, k := range []string{"A", "B", "C"} {
			Lookup(c, k)
		}
	}
}

func TestNamesDrop(t *testing.T) {
	multi := "A='multi\nline\nB=inside'\nB=2\n"
	if got := Names(multi); len(got) != 2 || got[0] != "A" || got[1] != "B" {
		t.Errorf("Names(multi) = %v", got)
	}
	if got := Drop(multi, "A"); got != "B=2\n" {
		t.Errorf("Drop(multi, A) = %q", got)
	}
	if got := Names("A=1\nA=2\n"); len(got) != 2 || got[0] != "A" || got[1] != "A" {
		t.Errorf("Names(duplicate) = %v", got)
	}
}

func TestSQEscape(t *testing.T) {
	cases := map[string]string{
		"":         "",
		"plain":    "plain",
		"O'Brien":  `O'"'"'Brien`,
		"''":       `'"'"''"'"'`,
		"a'b'c":    `a'"'"'b'"'"'c`,
		"new\nline": "new\nline",
	}
	for s, want := range cases {
		if got := SQEscape(s); got != want {
			t.Errorf("SQEscape(%q) = %q, want %q", s, got, want)
		}
	}
}
