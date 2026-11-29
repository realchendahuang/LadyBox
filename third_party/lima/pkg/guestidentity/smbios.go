// SPDX-License-Identifier: Apache-2.0

package guestidentity

import (
	"crypto/sha256"
	"encoding/binary"
	"strings"
)

// SMBIOS holds QEMU-safe Type 0/1/2/3/4 hardware identity strings derived from an
// environment UUID. None of the fields contain commas or QEMU option separators.
type SMBIOS struct {
	BIOSVendor            string
	BIOSVersion           string
	BIOSDate              string
	SystemManufacturer    string
	SystemProduct         string
	SystemVersion         string
	SystemSerial          string
	BaseboardManufacturer string
	BaseboardProduct      string
	BaseboardSerial       string
	ChassisManufacturer   string
	ChassisSerial         string
	CPUManufacturer       string
	CPUVersion            string
	DiskSerial            string
}

func smbiosVendorName(vendor string) string {
	switch vendor {
	case "Dell":
		return "Dell Inc."
	case "Lenovo":
		return "LENOVO"
	case "HP":
		return "HP"
	case "ASRock":
		return "ASRock"
	default:
		return sanitizeSMBIOSToken(vendor)
	}
}

func sanitizeSMBIOSToken(value string) string {
	if first, _, ok := strings.Cut(value, "/"); ok {
		value = first
	}
	value = strings.ReplaceAll(value, ",", " ")
	value = strings.TrimSpace(value)
	if value == "" {
		return "System"
	}
	return value
}

func deterministicAlnum(digest [32]byte, offset, length int) string {
	const alphabet = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ"
	out := make([]byte, length)
	for i := range length {
		idx := int(digest[(offset+i)%len(digest)]) % len(alphabet)
		out[i] = alphabet[idx]
	}
	return string(out)
}

func vendorSerial(vendor string, digest [32]byte, salt int) string {
	switch vendor {
	case "Dell":
		return deterministicAlnum(digest, salt, 7)
	case "HP":
		prefixes := []string{"5CD", "2UA", "MXL", "8CG"}
		prefix := prefixes[int(digest[salt%len(digest)])%len(prefixes)]
		return prefix + deterministicAlnum(digest, salt+1, 7)
	case "Lenovo":
		prefixes := []string{"PF", "PC", "MJ", "R9"}
		prefix := prefixes[int(digest[salt%len(digest)])%len(prefixes)]
		return prefix + deterministicAlnum(digest, salt+1, 6)
	default:
		return deterministicAlnum(digest, salt, 10)
	}
}

// SMBIOSProfile deterministically selects a realistic OEM Type 1/2/3 SMBIOS
// profile from the embedded hardware catalog for the given environment UUID.
func SMBIOSProfile(seed string) SMBIOS {
	return SMBIOSProfileForIdentity(seed, "")
}

// SMBIOSProfileForIdentity selects a realistic OEM Type 0/1/2/3/4 SMBIOS profile
// that stays vendor/model-coherent with hostname when hostname carries an OEM stem.
func SMBIOSProfileForIdentity(seed, hostname string) SMBIOS {
	return SMBIOSProfileForIdentityAndArch(seed, hostname, "x86_64")
}

// SMBIOSProfileForIdentityAndArch selects an architecture-aware OEM SMBIOS profile
// (distinct x86_64 vs aarch64 CPU/BIOS identity + deterministic disk serial).
func SMBIOSProfileForIdentityAndArch(seed, hostname, arch string) SMBIOS {
	digest := sha256.Sum256([]byte("smbios:" + seed))
	isArm := strings.EqualFold(arch, "aarch64") || strings.EqualFold(arch, "arm64")
	cpuVendor := "Intel(R) Corporation"
	cpuVersions := []string{
		"13th Gen Intel(R) Core(TM) i7-1365U",
		"13th Gen Intel(R) Core(TM) i5-1345U",
		"Intel(R) Core(TM) Ultra 7 155H",
		"AMD Ryzen 7 PRO 7840U",
	}
	if isArm {
		cpuVendor = "Qualcomm Technologies Inc."
		cpuVersions = []string{
			"Snapdragon(R) X Elite - X1E80100",
			"Snapdragon(R) X Plus - X1P64100",
			"ARM Neoverse-N2",
		}
	}
	cpuVersion := cpuVersions[int(digest[28])%len(cpuVersions)]
	if strings.HasPrefix(cpuVersion, "AMD") {
		cpuVendor = "Advanced Micro Devices Inc."
	}
	biosDates := []string{"04/18/2024", "07/12/2024", "10/03/2024", "01/22/2025"}
	biosDate := biosDates[int(digest[29])%len(biosDates)]
	diskSerial := "S6" + deterministicAlnum(digest, 22, 12)

	catalog, err := loadHardwareCatalog()
	if err != nil || len(catalog.computers) == 0 {
		mfg := "Dell Inc."
		return SMBIOS{
			BIOSVendor:            mfg,
			BIOSVersion:           "1.14.0",
			BIOSDate:              biosDate,
			SystemManufacturer:    mfg,
			SystemProduct:         "Latitude 7440",
			SystemVersion:         "A01",
			SystemSerial:          vendorSerial("Dell", digest, 0),
			BaseboardManufacturer: mfg,
			BaseboardProduct:      "0W84P5",
			BaseboardSerial:       "CN0" + deterministicAlnum(digest, 8, 11),
			ChassisManufacturer:   mfg,
			ChassisSerial:         vendorSerial("Dell", digest, 16),
			CPUManufacturer:       cpuVendor,
			CPUVersion:            cpuVersion,
			DiskSerial:            diskSerial,
		}
	}

	candidates := filterComputersForHostname(catalog.computers, hostname)
	idx := int(binary.BigEndian.Uint32(digest[:4]) % uint32(len(candidates)))
	comp := candidates[idx]
	mfg := smbiosVendorName(comp.vendor)
	model := sanitizeSMBIOSToken(comp.model)
	sysSerial := vendorSerial(comp.vendor, digest, 4)

	var boardProduct string
	switch comp.vendor {
	case "Dell":
		boardProduct = "0" + deterministicAlnum(digest, 12, 5)
	case "HP":
		boardProduct = "8" + deterministicAlnum(digest, 12, 3)
	case "Lenovo":
		boardProduct = "SDK0" + deterministicAlnum(digest, 12, 6)
	case "ASRock":
		if len(catalog.motherboards) > 0 {
			mbIdx := int(binary.BigEndian.Uint32(digest[4:8]) % uint32(len(catalog.motherboards)))
			boardProduct = sanitizeSMBIOSToken(catalog.motherboards[mbIdx].model)
		} else {
			boardProduct = sanitizeSMBIOSToken(comp.prefix) + deterministicAlnum(digest, 12, 4)
		}
	default:
		boardProduct = sanitizeSMBIOSToken(comp.prefix) + deterministicAlnum(digest, 12, 4)
	}

	version := "1.0"
	switch comp.vendor {
	case "Dell", "HP":
		version = ""
	case "Lenovo":
		if strings.Contains(strings.ToLower(model), "thinkpad") {
			version = "ThinkPad"
		} else if strings.Contains(strings.ToLower(model), "ideapad") {
			version = "IdeaPad"
		}
	case "ASRock", "ASUS", "MSI", "Gigabyte":
		versions := []string{"1.0", "Rev 1.0", "Rev 1.xx"}
		version = versions[int(digest[8])%len(versions)]
	}

	biosVendor := mfg
	biosVersion := "1." + deterministicAlnum(digest, 24, 2) + ".0"
	switch comp.vendor {
	case "Lenovo":
		biosVersion = "N3QET" + deterministicAlnum(digest, 24, 2) + "W"
	case "HP":
		biosVersion = "U70 Ver. 01." + deterministicAlnum(digest, 24, 2)
	case "ASRock", "ASUS", "MSI", "Gigabyte":
		biosVendor = "American Megatrends International LLC."
	}

	return SMBIOS{
		BIOSVendor:            biosVendor,
		BIOSVersion:           biosVersion,
		BIOSDate:              biosDate,
		SystemManufacturer:    mfg,
		SystemProduct:         model,
		SystemVersion:         version,
		SystemSerial:          sysSerial,
		BaseboardManufacturer: mfg,
		BaseboardProduct:      boardProduct,
		BaseboardSerial:       deterministicAlnum(digest, 10, 12),
		ChassisManufacturer:   mfg,
		ChassisSerial:         vendorSerial(comp.vendor, digest, 20),
		CPUManufacturer:       cpuVendor,
		CPUVersion:            cpuVersion,
		DiskSerial:            diskSerial,
	}
}

func filterComputersForHostname(computers []hardwareProfile, hostname string) []hardwareProfile {
	stem, _, _ := strings.Cut(strings.TrimSpace(hostname), "-")
	if stem == "" {
		return computers
	}
	upperStem := strings.ToUpper(stem)
	lowerStem := strings.ToLower(stem)
	var byPrefix []hardwareProfile
	for _, c := range computers {
		if c.prefix == upperStem {
			byPrefix = append(byPrefix, c)
		}
	}
	if len(byPrefix) > 0 {
		return byPrefix
	}
	var wantVendor, wantSubstr string
	switch lowerStem {
	case "thinkpad":
		wantVendor, wantSubstr = "Lenovo", "thinkpad"
	case "xps", "latitude", "precision":
		wantVendor, wantSubstr = "Dell", lowerStem
	case "elitebook":
		wantVendor, wantSubstr = "HP", "elitebook"
	}
	if wantVendor == "" {
		return computers
	}
	var matched []hardwareProfile
	for _, c := range computers {
		if c.vendor == wantVendor && strings.Contains(strings.ToLower(c.model), wantSubstr) {
			matched = append(matched, c)
		}
	}
	if len(matched) > 0 {
		return matched
	}
	return computers
}
