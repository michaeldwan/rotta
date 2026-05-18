// Package input resolves a structured-payload flag value into an io.ReadCloser.
//
// Sources, in flag-value form:
//
//	"@/path"      file
//	"-"           explicit stdin
//	""            implicit stdin if non-TTY, otherwise no input
//	anything else literal payload
package input

import (
	"io"
	"os"
	"strings"

	"github.com/michaeldwan/things/internal/thingserr"
)

// Resolve returns a reader for the given flag value, or (nil, nil) when no
// input is available (flag absent and stdin is a TTY). Callers close the
// reader on success.
//
// User-facing errors (bad file path, "literal + piped stdin" collision)
// are returned as *thingserr.ValidationError so the CLI surfaces them
// with code:"validation" rather than code:"internal".
func Resolve(flagValue string, stdin io.Reader, stdinIsTTY bool) (io.ReadCloser, error) {
	switch {
	case strings.HasPrefix(flagValue, "@"):
		path := flagValue[1:]
		if path == "" {
			return nil, &thingserr.ValidationError{Message: "@: file path is empty"}
		}
		f, err := os.Open(path)
		if err != nil {
			return nil, &thingserr.ValidationError{Message: "open " + path + ": " + err.Error()}
		}
		return f, nil

	case flagValue == "-":
		return io.NopCloser(stdin), nil

	case flagValue != "":
		if !stdinIsTTY {
			return nil, &thingserr.ValidationError{
				Message: "payload flag has a literal value and stdin is piped: pick one source",
			}
		}
		return io.NopCloser(strings.NewReader(flagValue)), nil

	default:
		if stdinIsTTY {
			return nil, nil
		}
		return io.NopCloser(stdin), nil
	}
}

// IsTerminal reports whether f refers to a terminal.
func IsTerminal(f *os.File) bool {
	fi, err := f.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}
