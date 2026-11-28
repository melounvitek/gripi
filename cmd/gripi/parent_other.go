//go:build !darwin

package main

import (
	"fmt"
	"os"
	"strings"
)

// parentName is the name of the program that runs gripi.
func parentName() (string, error) {
	name, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", os.Getppid()))
	return strings.TrimSuffix(string(name), "\n"), err
}
