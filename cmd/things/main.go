package main

import (
	"fmt"

	"github.com/alecthomas/kong"
)

type CLI struct {
	Version VersionCmd `cmd:"" help:"Print version information."`
}

type VersionCmd struct{}

func (v *VersionCmd) Run() error {
	fmt.Println("things dev")
	return nil
}

func main() {
	cli := CLI{}
	ctx := kong.Parse(&cli,
		kong.Name("things"),
		kong.Description("A structured, queryable, syncable task system."),
	)
	err := ctx.Run()
	ctx.FatalIfErrorf(err)
}
