// Package input resolves a structured-payload flag value into an io.ReadCloser.
//
// stdin is never an implicit source: it is read only when the flag value names
// it explicitly. Agent shells wire an (often empty) stdin pipe to every call,
// so inferring "piped stdin = payload" guessed wrong nearly every time and
// produced a per-invocation-flaky collision error. Making the source explicit
// removes the guess.
//
// Sources, in flag-value form:
//
//	"@-"          stdin (canonical)
//	"-"           stdin (alias)
//	"@/path"      file
//	""            no input
//	anything else literal payload
package input

import (
	"io"
	"os"
	"strings"

	"github.com/michaeldwan/things/internal/thingserr"
)

// Resolve returns a reader for the given flag value, or (nil, nil) when the
// flag is absent. Callers close the reader on success.
//
// A bad file path is returned as a *thingserr.ValidationError so the CLI
// surfaces it with code:"validation" rather than code:"internal".
func Resolve(flagValue string, stdin io.Reader) (io.ReadCloser, error) {
	switch {
	case flagValue == "@-", flagValue == "-":
		return io.NopCloser(stdin), nil

	case strings.HasPrefix(flagValue, "@"):
		path := flagValue[1:]
		return OpenFile(path)

	case flagValue != "":
		return io.NopCloser(strings.NewReader(flagValue)), nil

	default:
		return nil, nil
	}
}

// OpenFile opens path for a user-supplied payload source. Bad paths return a
// ValidationError so callers surface code:"validation" instead of an internal
// error.
func OpenFile(path string) (io.ReadCloser, error) {
	if path == "" {
		return nil, &thingserr.ValidationError{Message: "file path is empty"}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, &thingserr.ValidationError{Message: "open " + path + ": " + err.Error()}
	}
	return f, nil
}

// ReadFile reads a user-supplied file path with the same validation semantics
// as Resolve's @file source.
func ReadFile(path string) (string, error) {
	f, err := OpenFile(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	b, err := io.ReadAll(f)
	if err != nil {
		return "", &thingserr.ValidationError{Message: "read " + path + ": " + err.Error()}
	}
	return string(b), nil
}
