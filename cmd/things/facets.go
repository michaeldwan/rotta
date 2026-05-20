package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

type FacetsCmd struct {
	Key string `arg:"" optional:"" help:"Declared facet key. Omit to list all declared facets."`
}

// facetListRow is the no-arg output shape: one declared facet per line.
type facetListRow struct {
	Key           string `json:"key"`
	MultiValue    bool   `json:"multi_value"`
	DeclaredCount int    `json:"declared_count"`
}

func (c *FacetsCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	enc := json.NewEncoder(os.Stdout)

	if c.Key == "" {
		facets, err := db.ListFacets(conn)
		if err != nil {
			return err
		}
		for _, f := range facets {
			buckets, _, err := db.FacetDistribution(conn, f.Key)
			if err != nil {
				return err
			}
			if err := enc.Encode(facetListRow{
				Key:           f.Key,
				MultiValue:    f.MultiValue,
				DeclaredCount: len(buckets),
			}); err != nil {
				return err
			}
		}
		return nil
	}

	buckets, unset, err := db.FacetDistribution(conn, c.Key)
	if err != nil {
		return err
	}
	for _, b := range buckets {
		if err := enc.Encode(b); err != nil {
			return err
		}
	}
	// Unset bucket always last, regardless of count. JSON null value is the marker.
	if err := enc.Encode(db.FacetBucket{Value: json.RawMessage("null"), Count: unset}); err != nil {
		return err
	}
	return nil
}
