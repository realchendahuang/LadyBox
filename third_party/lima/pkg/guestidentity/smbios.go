// SPDX-License-Identifier: Apache-2.0

package guestidentity

import (
	"crypto/sha256"
	"encoding/binary"
	"strings"
)

// SMBIOS holds QEMU-safe Type 1/2/3 hardware identity strings derived from an
// environment UUID. None of the fields contain commas or QEMU option separators.
type SMBIOS struct {
	SystemManufacturer    string
	SystemProduct         string
	SystemVersion         string
	SystemSerial          string
	BaseboardManufacturer string
	BaseboardProduct      string
	BaseboardSerial       string
	ChassisManufacturer   string
	ChassisSerial         string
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
	digest := sha256.Sum256([]byte("smbios:" + seed))
	catalog, err := loadHardwareCatalog()
	if err != nil || len(catalog.computers) == 0 {
		mfg := "Dell Inc."
		return SMBIOS{
			SystemManufacturer:    mfg,
			SystemProduct:         "Latitude 7440",
			SystemVersion:         "A01",
			SystemSerial:          vendorSerial("Dell", digest, 0),
			BaseboardManufacturer: mfg,
			BaseboardProduct:      "0W84P5",
			BaseboardSerial:       "CN0" + deterministicAlnum(digest, 8, 11),
			ChassisManufacturer:   mfg,
			ChassisSerial:         vendorSerial("Dell", digest, 16),
		}
	}

	idx := int(binary.BigEndian.Uint32(digest[:4]) % uint32(len(catalog.computers)))
	comp := catalog.computers[idx]
	mfg := smbiosVendorName(comp.vendor)
	model := sanitizeSMBIOSToken(comp.model)
	sysSerial := vendorSerial(comp.vendor, digest, 4)

	boardProduct := sanitizeSMBIOSToken(comp.prefix) + "-MB"
	if comp.vendor == "Dell" {
		boardProduct = "0" + deterministicAlnum(digest, 12, 5)
	} else if len(catalog.motherboards) > 0 && comp.vendor == "ASRock" {
		mbIdx := int(binary.BigEndian.Uint32(digest[4:8]) % uint32(len(catalog.motherboards)))
		boardProduct = sanitizeSMBIOSToken(catalog.motherboards[mbIdx].model)
	}

	versions := []string{"A01", "Rev 1.0", "ThinkPad", "1.0"}
	version := versions[int(digest[8])%len(versions)]
	if comp.vendor == "Dell" || comp.vendor == "HP" {
		version = ""
	}

	return SMBIOS{
		SystemManufacturer:    mfg,
		SystemProduct:         model,
		SystemVersion:         version,
		SystemSerial:          sysSerial,
		BaseboardManufacturer: mfg,
		BaseboardProduct:      boardProduct,
		BaseboardSerial:       deterministicAlnum(digest, 10, 12),
		ChassisManufacturer:   mfg,
		ChassisSerial:         sysSerial,
	}
}
