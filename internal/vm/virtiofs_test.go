package vm

import "testing"

func TestSupportsVirtioFS(t *testing.T) {
	cases := []struct {
		name        string
		goos        string
		allWritable bool
		virtiofsd   bool
		want        bool
	}{
		{name: "darwin-writable", goos: "darwin", allWritable: true, want: true},
		{name: "darwin-readonly", goos: "darwin", allWritable: false, want: true},
		{name: "linux-with-virtiofsd-writable", goos: "linux", allWritable: true, virtiofsd: true, want: true},
		{name: "linux-with-virtiofsd-readonly", goos: "linux", allWritable: false, virtiofsd: true, want: false},
		{name: "linux-without-virtiofsd", goos: "linux", allWritable: true, virtiofsd: false, want: false},
		{name: "windows-unsupported", goos: "windows", allWritable: true, virtiofsd: true, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := supportsVirtioFS(tc.goos, tc.allWritable, func() bool { return tc.virtiofsd })
			if got != tc.want {
				t.Fatalf("supportsVirtioFS(%s, %v, %v) = %v, want %v", tc.goos, tc.allWritable, tc.virtiofsd, got, tc.want)
			}
		})
	}
}
