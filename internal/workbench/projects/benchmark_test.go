package projects

import (
	"fmt"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/lima-vm/sshocker/pkg/reversesshfs"
	"github.com/pkg/sftp"
)

func createSyntheticRepo(tb testing.TB, dirs, filesPerDir int) string {
	tb.Helper()
	root := tb.TempDir()
	payload := []byte("package main\nfunc handler() string { return \"claude\" }\n")
	for d := 0; d < dirs; d++ {
		sub := filepath.Join(root, fmt.Sprintf("pkg-%02d", d), "internal")
		if err := os.MkdirAll(sub, 0o755); err != nil {
			tb.Fatal(err)
		}
		for f := 0; f < filesPerDir; f++ {
			name := filepath.Join(sub, fmt.Sprintf("file-%03d.go", f))
			if err := os.WriteFile(name, payload, 0o644); err != nil {
				tb.Fatal(err)
			}
		}
	}
	return root
}

func walkSFTPRecursive(client *sftp.Client, root string) (int, error) {
	count := 0
	walker := client.Walk(root)
	for walker.Step() {
		if err := walker.Err(); err != nil {
			return count, err
		}
		if !walker.Stat().IsDir() {
			count++
		}
	}
	return count, nil
}

// BenchmarkProjectTreeWalkKernelVsSFTP compares direct kernel-level directory
// walk & stat (representative of virtiofs local VFS traversal without FUSE/SFTP
// round-trips) against loopback confined builtin SFTP traversal.
func BenchmarkProjectTreeWalkKernelVsSFTP(b *testing.B) {
	const dirs, filesPerDir = 16, 25 // 400 source files
	root := createSyntheticRepo(b, dirs, filesPerDir)

	b.Run("DirectVFS_VirtioFSBaseline", func(b *testing.B) {
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			count := 0
			err := filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if !d.IsDir() {
					count++
				}
				return nil
			})
			if err != nil || count != dirs*filesPerDir {
				b.Fatalf("walk failed: count=%d err=%v", count, err)
			}
		}
	})

	b.Run("Loopback_ConfinedSFTP", func(b *testing.B) {
		server, conn := net.Pipe()
		done := make(chan struct{})
		go func() {
			defer close(done)
			_ = reversesshfs.ServeConfinedVirtual(server, root, false, nil)
		}()
		client, err := sftp.NewClientPipe(conn, conn)
		if err != nil {
			b.Fatal(err)
		}
		defer func() {
			_ = client.Close()
			_ = conn.Close()
			<-done
		}()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			count, err := walkSFTPRecursive(client, "/")
			if err != nil || count != dirs*filesPerDir {
				b.Fatalf("sftp walk failed: count=%d err=%v", count, err)
			}
		}
	})
}
