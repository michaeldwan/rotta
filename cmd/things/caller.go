package main

import (
	"encoding/json"
	"io"
	"os"
	"sync"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
)

// caller is what a command takes from whoever invoked it rather than from its
// own arguments and flags: where its output goes, which project it works in,
// and what a new thing records about where it came from. The CLI builds one
// from the process (cliCaller); the MCP server builds one per tool call from
// the connection's project and the request's clientInfo (mcpCaller). Each
// command's exec method takes one, so both surfaces run the same code.
//
// Who a write is recorded as is not here: it travels with conn (see
// db.WithIdentity), because every write function already takes the
// connection.
type caller struct {
	conn *sqlite.Conn

	// out receives the command's JSON Lines output; notes receives advisory
	// text for a human (the CLI's stderr).
	out   io.Writer
	notes io.Writer

	// scope returns the scope ids a query defaults to when no project flag is
	// given, and the ids a new thing is stamped with when it names none.
	scope func() ([]string, error)

	// prov returns the properties a new thing records about where it was made.
	prov func() map[string]json.RawMessage

	// outsideProject is what tree's refusal says after naming a root outside
	// the scope it resolved: how to reach that root from this surface. The CLI
	// names its project flags; an MCP connection has none, so it says the
	// connection sees only its own project.
	outsideProject string

	// fileRefs reports whether a prose field's {"@file": path} ref is read
	// from disk. Only the CLI reads it: the path is relative to the caller's
	// working directory, which a server doesn't share.
	fileRefs bool

	// claimsByToken holds claims by a server-issued token instead of the
	// session, recording claimedBy as the claimant. The MCP protocol has no
	// session, so a token the model passes back is how it keeps a claim.
	claimsByToken bool
	claimedBy     string
}

// cliCaller is the caller for one CLI process: output on stdout and stderr,
// the project resolved from THINGS_PROJECT, .things.toml or the git remote,
// and provenance detected from the process's cwd and git repo. Both are
// resolved at most once and only when a command needs them, since each shells
// out to git.
func cliCaller(conn *sqlite.Conn) *caller {
	return &caller{
		conn:  conn,
		out:   os.Stdout,
		notes: os.Stderr,
		scope: sync.OnceValues(func() ([]string, error) {
			r, err := project.Resolve(project.Env{})
			if err != nil {
				return nil, err
			}
			return r.IDs(), nil
		}),
		prov:           sync.OnceValue(func() map[string]json.RawMessage { return provenance.Detect(provenance.Env{}) }),
		outsideProject: "pass --project <id> to target its project or --all-projects to ignore the boundary",
		fileRefs:       true,
	}
}

// resolveProse turns a prose field into literal text: a CLI caller reads an
// {"@file": path} ref from disk, any other refuses it.
func (c *caller) resolveProse(field string, p *db.ProseField) error {
	if !c.fileRefs && p.IsFileRef() {
		return &thingserr.ValidationError{
			Field:   field,
			Message: `{"@file": ...} is not supported here; pass the text as a string`,
		}
	}
	return db.ResolveProse(field, p)
}

// claim claims thingID for this caller. A token-holding caller presents token
// ("" mints one) and gets it back on the claim; the CLI's claim is held by its
// session.
func (c *caller) claim(thingID, token string) (db.Claim, error) {
	if c.claimsByToken {
		return db.SetClaimByToken(c.conn, thingID, token, c.claimedBy)
	}
	return db.SetClaim(c.conn, thingID)
}

// release drops the claim on thingID: only if token holds it when one is
// given, whoever holds it otherwise.
func (c *caller) release(thingID, token string) error {
	if token != "" {
		return db.ClearClaimByToken(c.conn, thingID, token)
	}
	return db.ClearClaim(c.conn, thingID)
}
