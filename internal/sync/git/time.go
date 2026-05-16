package git

import "time"

// timeParseISOms parses the canonical ISO ms wire format.
func timeParseISOms(s string) (int64, error) {
	t, err := time.Parse("2006-01-02T15:04:05.000Z", s)
	if err != nil {
		return 0, err
	}
	return t.UnixMilli(), nil
}
