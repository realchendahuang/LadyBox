package guestd

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func readMemAndBalloonFromProc(procRoot string, pageSize int) (memTotal, memAvail, swapTotal, swapFree, oomKills, balloonBytes uint64, seenOOM bool, rawLines []string, err error) {
	if pageSize <= 0 {
		pageSize = os.Getpagesize()
	}

	memRaw, err := os.ReadFile(filepath.Join(procRoot, "meminfo"))
	if err != nil {
		return 0, 0, 0, 0, 0, 0, false, nil, fmt.Errorf("read meminfo: %w", err)
	}
	var seenTotal, seenAvail bool
	for _, line := range strings.Split(string(memRaw), "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "MemTotal:", "MemAvailable:", "SwapTotal:", "SwapFree:":
			n, perr := strconv.ParseUint(f[1], 10, 64)
			if perr != nil {
				return 0, 0, 0, 0, 0, 0, false, nil, fmt.Errorf("parse meminfo %s: %w", f[0], perr)
			}
			rawLines = append(rawLines, f[0]+" "+f[1])
			switch f[0] {
			case "MemTotal:":
				memTotal = n << 10
				seenTotal = true
			case "MemAvailable:":
				memAvail = n << 10
				seenAvail = true
			case "SwapTotal:":
				swapTotal = n << 10
			case "SwapFree:":
				swapFree = n << 10
			}
		}
	}
	if !seenTotal || !seenAvail {
		return 0, 0, 0, 0, 0, 0, false, nil, errors.New("incomplete /proc/meminfo")
	}

	var inflated, deflated uint64
	if vmRaw, vmErr := os.ReadFile(filepath.Join(procRoot, "vmstat")); vmErr == nil {
		for _, line := range strings.Split(string(vmRaw), "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			switch f[0] {
			case "oom_kill", "balloon_inflate", "balloon_deflate":
				n, perr := strconv.ParseUint(f[1], 10, 64)
				if perr != nil {
					return 0, 0, 0, 0, 0, 0, false, nil, fmt.Errorf("parse vmstat %s: %w", f[0], perr)
				}
				rawLines = append(rawLines, f[0]+" "+f[1])
				switch f[0] {
				case "oom_kill":
					oomKills = n
					seenOOM = true
				case "balloon_inflate":
					inflated = n
				case "balloon_deflate":
					deflated = n
				}
			}
		}
	} else {
		return 0, 0, 0, 0, 0, 0, false, nil, fmt.Errorf("read vmstat: %w", vmErr)
	}

	if inflated != 0 || deflated != 0 {
		if inflated < deflated {
			return 0, 0, 0, 0, 0, 0, false, nil, errors.New("invalid balloon counters")
		}
		balloonBytes = (inflated - deflated) * uint64(pageSize)
	}
	return memTotal, memAvail, swapTotal, swapFree, oomKills, balloonBytes, seenOOM, rawLines, nil
}

// sampleResourcesFromProc collects guest memory, swap, balloon, PSI pressure,
// CPU jiffies, and boot_id directly from procfs without spawning any subprocesses.
// The Raw field matches internal/cage/resources.go's ParseResources format verbatim.
func sampleResourcesFromProc(procRoot string, pageSize int) (ResourcesSampleResult, error) {
	if pageSize <= 0 {
		pageSize = os.Getpagesize()
	}

	memTotal, memAvail, swapTotal, swapFree, oomKills, balloonBytes, seenOOM, rawLines, err := readMemAndBalloonFromProc(procRoot, pageSize)
	if err != nil {
		return ResourcesSampleResult{}, err
	}
	if !seenOOM {
		return ResourcesSampleResult{}, errors.New("incomplete /proc/vmstat: missing oom_kill")
	}

	res := ResourcesSampleResult{
		MemTotalBytes:     memTotal,
		MemAvailableBytes: memAvail,
		SwapTotalBytes:    swapTotal,
		SwapFreeBytes:     swapFree,
		OOMKills:          oomKills,
		BalloonBytes:      balloonBytes,
	}

	// Optional PSI memory pressure (gracefully skipped if kernel lacks CONFIG_PSI).
	if psiRaw, psiErr := os.ReadFile(filepath.Join(procRoot, "pressure", "memory")); psiErr == nil {
		for _, line := range strings.Split(string(psiRaw), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				continue
			}
			rawLines = append(rawLines, trimmed)
			f := strings.Fields(trimmed)
			if len(f) >= 2 && f[0] == "some" {
				for _, val := range f[1:] {
					if strings.HasPrefix(val, "avg10=") {
						stall, perr := strconv.ParseFloat(strings.TrimPrefix(val, "avg10="), 64)
						if perr == nil && !math.IsNaN(stall) && !math.IsInf(stall, 0) && stall >= 0 && stall <= 100 {
							res.MemoryStallPercent = stall
						}
					}
				}
			}
		}
	}

	// Read only the first line of /proc/stat ("cpu ...").
	statFile, err := os.Open(filepath.Join(procRoot, "stat"))
	if err != nil {
		return ResourcesSampleResult{}, fmt.Errorf("read stat: %w", err)
	}
	statLine, readErr := bufio.NewReaderSize(statFile, 4096).ReadString('\n')
	_ = statFile.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return ResourcesSampleResult{}, fmt.Errorf("read stat line: %w", readErr)
	}
	statLine = strings.TrimSpace(statLine)
	if statLine != "" {
		rawLines = append(rawLines, statLine)
		f := strings.Fields(statLine)
		if len(f) >= 2 && f[0] == "cpu" {
			// guest/guest_nice are already included in user/nice (matches cage.ParseResources).
			for i := 1; i < len(f) && i <= 8; i++ {
				v, perr := strconv.ParseUint(f[i], 10, 64)
				if perr != nil {
					return ResourcesSampleResult{}, fmt.Errorf("parse /proc/stat cpu: %w", perr)
				}
				res.CPUTotal += v
				if i == 4 || i == 5 {
					res.CPUIdle += v
				}
			}
		}
	}

	// Read kernel boot_id UUID.
	bootRaw, err := os.ReadFile(filepath.Join(procRoot, "sys", "kernel", "random", "boot_id"))
	if err != nil {
		return ResourcesSampleResult{}, fmt.Errorf("read boot_id: %w", err)
	}
	bootFields := strings.Fields(string(bootRaw))
	if len(bootFields) == 0 || len(bootFields[0]) != 36 {
		return ResourcesSampleResult{}, errors.New("invalid boot_id")
	}
	res.BootID = bootFields[0]
	rawLines = append(rawLines, "boot "+res.BootID)
	rawLines = append(rawLines, fmt.Sprintf("page_size %d", pageSize))

	res.Raw = strings.Join(rawLines, "\n") + "\n"
	return res, nil
}
