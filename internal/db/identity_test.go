package db

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A server records each request's caller, not the process it runs in: writes
// under WithIdentity carry the attached actor and session (here none), and the
// connection goes back to the process's identity once fn returns.
func TestWithIdentityRecordsTheAttachedCaller(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "process-actor")
	t.Setenv("THINGS_SESSION", "procsess")
	database := openTestDB(t)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	defer database.Put(conn)

	var thing Thing
	var comment Comment
	err = WithIdentity(conn, Identity{Actor: "claude-code/2.1.284"}, func() error {
		var err error
		thing, err = CreateThing(conn, CreateParams{Title: "from a client"})
		if err != nil {
			return err
		}
		comment, err = CreateComment(conn, CreateCommentParams{Body: "hi"}, []string{thing.ID})
		return err
	})
	require.NoError(t, err)

	assert.Equal(t, "claude-code/2.1.284", thing.CreatedBy)
	assert.Empty(t, thing.CreatedSession, "an identity with no session records none, whatever the process has")
	assert.Equal(t, "claude-code/2.1.284", comment.CreatedBy)
	assert.Empty(t, comment.Session)

	after, err := CreateThing(conn, CreateParams{Title: "from the process"})
	require.NoError(t, err)
	assert.Equal(t, "process-actor", after.CreatedBy, "the identity is detached when fn returns")
	assert.Equal(t, "procsess", after.CreatedSession)
}
