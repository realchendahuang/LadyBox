package diagnostics

import (
	"archive/zip"
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// ExportOptions configures optional diagnostic supplements included in the ZIP bundle.
type ExportOptions struct {
	GuestLogs     []byte
	GuestState    string
	RuntimeStatus []byte // Redacted and written to runtime/status.json when non-empty.
}

// Export accepts only an explicit metadata map and fixed-name supplements. It
// never traverses the profile or includes configuration, projects or credentials.
func (s *Store) Export(w io.Writer, version string, guest []byte, guestState string) error {
	return s.ExportWithOptions(w, version, ExportOptions{
		GuestLogs:  guest,
		GuestState: guestState,
	})
}

// ExportWithOptions exports redacted host logs plus optional guest logs and a
// redacted runtime/status.json snapshot.
func (s *Store) ExportWithOptions(w io.Writer, version string, opts ExportOptions) error {
	return s.withLock(func() error {
		if err := s.cleanLocked(0); err != nil {
			return err
		}
		archive := zip.NewWriter(w)
		add := func(name string, b []byte) error {
			f, err := archive.Create(name)
			if err != nil {
				return err
			}
			_, err = f.Write(b)
			return err
		}
		safety, safetyState := s.safetySnapshot()
		manifestMap := map[string]any{
			"format":            1,
			"created_at":        s.now().UTC().Format(time.RFC3339),
			"app_version":       version,
			"os":                runtime.GOOS,
			"arch":              runtime.GOARCH,
			"go_version":        runtime.Version(),
			"retention_days":    RetentionDays,
			"host_max_bytes":    MaxBytes,
			"guest_max_bytes":   256 << 10,
			"guest_collection":  Redact(opts.GuestState),
			"safety_collection": safetyState,
		}
		if len(opts.RuntimeStatus) > 0 {
			manifestMap["runtime_status"] = "included"
		}
		meta, _ := json.MarshalIndent(manifestMap, "", "  ")
		if err := add("manifest.json", meta); err != nil {
			return err
		}
		if err := add("README.txt", []byte("LadyBox diagnostic bundle. Logs are redacted automatically. Review before sharing. No project files, terminal sessions, configuration or browser history are collected. Guest collection is best effort; see manifest.json.\n")); err != nil {
			return err
		}
		if len(safety) > 0 {
			if err := add("safety/latest-report.json", safety); err != nil {
				return err
			}
		}
		if len(opts.RuntimeStatus) > 0 {
			if err := add("runtime/status.json", RedactJSON(opts.RuntimeStatus)); err != nil {
				return err
			}
		}
		files, err := s.files()
		if err != nil {
			return err
		}
		for _, file := range files {
			path := filepath.Join(s.dir, file.Name())
			f, err := privateFile(path, os.O_RDONLY)
			if err != nil {
				return err
			}
			target, err := archive.Create("logs/" + file.Name())
			if err != nil {
				f.Close()
				return err
			}
			scan := bufio.NewScanner(io.LimitReader(f, s.fileBytes+MaxMessage*8))
			scan.Buffer(make([]byte, 4096), MaxMessage*8)
			for scan.Scan() {
				var event Event
				if json.Unmarshal(scan.Bytes(), &event) != nil {
					continue
				}
				event.Message = Redact(event.Message)
				event.Source = Redact(event.Source)
				b, _ := json.Marshal(event)
				if _, err = target.Write(append(b, '\n')); err != nil {
					f.Close()
					return err
				}
			}
			scanErr := scan.Err()
			f.Close()
			if scanErr != nil {
				return scanErr
			}
		}
		if len(opts.GuestLogs) > 0 {
			if err := add("guest/services.log", []byte(Redact(string(opts.GuestLogs)))); err != nil {
				return err
			}
		}
		return archive.Close()
	})
}
