package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// parentName is the name of the program that runs gripi.
func parentName() (string, error) {
	process, err := unix.SysctlKinfoProc("kern.proc.pid", os.Getppid())
	if err != nil {
		return "", err
	}
	return unix.ByteSliceToString(process.Proc.P_comm[:]), nil
}
