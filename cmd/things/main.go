package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/alecthomas/kong"

	"github.com/michaeldwan/things/internal/db"
)

type CLI struct {
	DB string `help:"Path to database file." default:"${db_path}" env:"THINGS_DB"`

	New     NewCmd     `cmd:"" help:"Create a new thing."`
	Show    ShowCmd    `cmd:"" help:"Show a thing by ID or prefix."`
	List    ListCmd    `cmd:"" help:"List things."`
	Update  UpdateCmd  `cmd:"" help:"Update a thing."`
	Link    LinkCmd    `cmd:"" help:"Create a typed edge between two things."`
	Unlink  UnlinkCmd  `cmd:"" help:"Remove a typed edge between two things."`
	Tree    TreeCmd    `cmd:"" help:"Show the child_of hierarchy rooted at a thing."`
	Next    NextCmd    `cmd:"" help:"Show the next actionable thing."`
	Prime   PrimeCmd   `cmd:"" help:"Print session-stable context for an agent."`
	Version VersionCmd `cmd:"" help:"Print version information."`
}

type VersionCmd struct{}

func (v *VersionCmd) Run() error {
	fmt.Println("things dev")
	return nil
}

func defaultDBPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = filepath.Join(os.Getenv("HOME"), ".config")
	}
	return filepath.Join(dir, "things", "things.db")
}

func main() {
	cli := CLI{}
	kctx := kong.Parse(&cli,
		kong.Name("things"),
		kong.Description("A structured, queryable, syncable task system."),
		kong.Vars{"db_path": defaultDBPath()},
	)

	// Version doesn't need the database.
	if kctx.Command() == "version" {
		err := kctx.Run()
		kctx.FatalIfErrorf(err)
		return
	}

	database, err := db.Open(cli.DB)
	if err != nil {
		exitWithError(err)
	}
	defer database.Close()

	conn, err := database.Conn(context.Background())
	if err != nil {
		exitWithError(err)
	}
	defer database.Put(conn)

	err = kctx.Run(conn)
	if err != nil {
		exitWithError(err)
	}
}

func exitWithError(err error) {
	if encErr := json.NewEncoder(os.Stderr).Encode(map[string]string{"error": err.Error()}); encErr != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err)
	}
	os.Exit(1)
}
