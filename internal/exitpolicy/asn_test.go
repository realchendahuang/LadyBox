package exitpolicy

import "testing"

func TestClassifyHostingASN(t *testing.T) {
	for _, raw := range []string{"AS14061", "14061", "as16509", "AS20473", "AS24940", "AS36351", "AS54574", "AS21859", "AS136787", "AS197540", "AS396356"} {
		provider, hosting := ClassifyHostingASN(raw)
		if !hosting || provider == "" {
			t.Fatalf("expected %q to be classified as datacenter/hosting ASN, got (%q, %t)", raw, provider, hosting)
		}
	}
	for _, raw := range []string{"", "AS7922", "7018", "AS4134", "AS209"} {
		if provider, hosting := ClassifyHostingASN(raw); hosting {
			t.Fatalf("residential/ISP ASN %q misclassified as hosting %q", raw, provider)
		}
	}
}
