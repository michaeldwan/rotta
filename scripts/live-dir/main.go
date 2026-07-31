// Command live-dir prints the directory a release binary resolves the live
// store to. It exists so scripts/web-live can find the live store's web
// lockfile without re-deriving the precedence in shell: THINGS_DIR wins,
// XDG_CONFIG_HOME/things is next, ~/.config/things is the default, and
// THINGS_DB is a hard error rather than a silent fall-through to the default.
// That last case is the one a shell reimplementation gets wrong, and getting it
// wrong means reading one store's lock while pointing a browser at another.
//
// It resolves a path and opens nothing, so it is safe as a from-source build —
// the isolation guard that keeps branch code off the live store is about
// connecting to a database, and this never does.
package main

import (
	"fmt"
	"os"

	"github.com/michaeldwan/things/internal/storage"
)

func main() {
	dir, err := storage.LiveDefaultDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "live-dir:", err)
		os.Exit(1)
	}
	fmt.Println(dir)
}
