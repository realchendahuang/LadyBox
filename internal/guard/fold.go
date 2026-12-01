package guard

import (
	"strings"
	"unicode"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// FoldName normalizes a filename component across case, Unicode NFD/NFC
// decomposition, dotless-i, and default-ignorable code points so host-side
// file guards match macOS APFS case-insensitive lookups consistently.
func FoldName(s string) string {
	if isPlainASCII(s) {
		return strings.ToLower(s)
	}
	s = strings.Map(foldRune, s)
	s = norm.NFD.String(cases.Fold().String(norm.NFD.String(s)))
	return strings.Map(foldRune, s)
}

func isPlainASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func foldRune(r rune) rune {
	switch {
	case r == 'ı':
		return 'i'
	case r < 0x80:
		return r
	case unicode.Is(unicode.Cf, r), unicode.Is(unicode.Variation_Selector, r), unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r):
		return -1
	}
	return r
}
