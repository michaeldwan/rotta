package main

import (
	"context"
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type TreeCmd struct {
	ID    string `arg:"" help:"Root thing ID or prefix."`
	Depth int    `help:"Max depth to walk (0 = unlimited)." default:"0"`
}

type treeNode struct {
	ID       string     `json:"id"`
	Title    string     `json:"title"`
	Status   string     `json:"status"`
	Children []treeNode `json:"children"`
}

func (c *TreeCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	root, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}
	node, err := buildTree(conn, root, 1, c.Depth)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(node)
}

// buildTree walks `child_of` downward from t. maxDepth=0 means unlimited;
// otherwise depth=1 is the root, depth=maxDepth includes children but stops there.
func buildTree(conn *sqlite.Conn, t db.Thing, depth, maxDepth int) (treeNode, error) {
	node := treeNode{
		ID:       t.ID,
		Title:    t.Title,
		Status:   t.Status,
		Children: []treeNode{},
	}
	if maxDepth > 0 && depth >= maxDepth {
		return node, nil
	}
	children, err := db.GetChildren(conn, t.ID)
	if err != nil {
		return node, err
	}
	for _, child := range children {
		sub, err := buildTree(conn, child, depth+1, maxDepth)
		if err != nil {
			return node, err
		}
		node.Children = append(node.Children, sub)
	}
	return node, nil
}
