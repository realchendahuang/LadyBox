// SPDX-License-Identifier: Apache-2.0

package guestidentity

import (
	"fmt"
	"strings"
	"testing"
)

func TestSMBIOSProfileDeterministicAndVaried(t *testing.T) {
	seen := make(map[string]struct{})
	for i := range 24 {
		uuid := fmt.Sprintf("12345678-1234-4123-8123-0000000000%02x", i)
		p1 := SMBIOSProfile(uuid)
		p2 := SMBIOSProfile(uuid)
		if p1 != p2 {
			t.Fatalf("SMBIOSProfile not deterministic for %s: %+v != %+v", uuid, p1, p2)
		}
		for _, field := range []string{
			p1.SystemManufacturer,
			p1.SystemProduct,
			p1.SystemSerial,
			p1.BaseboardManufacturer,
			p1.BaseboardProduct,
			p1.BaseboardSerial,
			p1.ChassisManufacturer,
			p1.ChassisSerial,
		} {
			if field == "" {
				t.Fatalf("empty SMBIOS field in %+v", p1)
			}
			if strings.Contains(field, ",") {
				t.Fatalf("SMBIOS field contains comma separator: %q", field)
			}
		}
		if strings.Contains(p1.SystemVersion, ",") {
			t.Fatalf("SystemVersion contains comma: %q", p1.SystemVersion)
		}
		if strings.HasSuffix(p1.BaseboardProduct, "-MB") {
			t.Fatalf("BaseboardProduct used synthetic -MB suffix: %q", p1.BaseboardProduct)
		}
		if p1.ChassisSerial == p1.SystemSerial {
			t.Fatalf("ChassisSerial duplicated SystemSerial: %q", p1.ChassisSerial)
		}
		seen[p1.SystemManufacturer+"|"+p1.SystemProduct+"|"+p1.SystemSerial] = struct{}{}
	}
	if len(seen) < 20 {
		t.Fatalf("expected high SMBIOS entropy across UUIDs, got %d unique profiles", len(seen))
	}
}

func TestLinuxArmHostnameAndSMBIOSCoherence(t *testing.T) {
	for range 64 {
		host, err := GenerateHostnameForOS("linux/arm64")
		if err != nil {
			t.Fatal(err)
		}
		upper := strings.ToUpper(host)
		for _, forbidden := range []string{"DESKTOP-", "LAPTOP-", "OP70", "EL80", "B860"} {
			if strings.HasPrefix(upper, forbidden) {
				t.Fatalf("linux/arm64 generated Windows/x86 hostname %q", host)
			}
		}
	}
	tp := SMBIOSProfileForIdentity("12345678-1234-4123-8123-0000000000aa", "thinkpad-7a9b2")
	if tp.SystemManufacturer != "LENOVO" || !strings.Contains(strings.ToLower(tp.SystemProduct), "thinkpad") {
		t.Fatalf("expected LENOVO ThinkPad SMBIOS for thinkpad hostname, got %+v", tp)
	}
	dell := SMBIOSProfileForIdentity("12345678-1234-4123-8123-0000000000bb", "op7020-a1b2c3")
	if dell.SystemManufacturer != "Dell Inc." || !strings.Contains(dell.SystemProduct, "7020") {
		t.Fatalf("expected Dell 7020 SMBIOS for op7020 hostname, got %+v", dell)
	}
}
