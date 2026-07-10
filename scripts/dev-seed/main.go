// Command dev-seed seeds a dev store from the live store by calling
// devhelpers.Seed. It is invoked by bin/things-dev (guarded, only when the
// target store doesn't already exist) and by the mise data:seed/data:reset
// tasks. It is never built into a release binary — only `go build -tags
// release ./cmd/things` ships.
package main

import (
	"fmt"
	"os"

	"github.com/michaeldwan/things/internal/devhelpers"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: dev-seed <target-dir>")
		os.Exit(1)
	}
	if err := devhelpers.Seed(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, "dev-seed:", err)
		os.Exit(1)
	}
}
