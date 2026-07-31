package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

func main() {
	if err := createReleaseTag(context.Background(), ".", time.Now, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func createReleaseTag(ctx context.Context, dir string, now func() time.Time, stdout io.Writer) error {
	if _, err := git(ctx, dir, "fetch", "origin", "+main:refs/remotes/origin/main", "--tags"); err != nil {
		return err
	}

	branch, err := git(ctx, dir, "branch", "--show-current")
	if err != nil {
		return err
	}
	if branch != "main" {
		return fmt.Errorf("refusing to tag branch %q: check out main", branch)
	}

	status, err := git(ctx, dir, "status", "--porcelain")
	if err != nil {
		return err
	}
	if status != "" {
		return errors.New("refusing to tag a dirty checkout")
	}

	head, err := git(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return err
	}
	originMain, err := git(ctx, dir, "rev-parse", "refs/remotes/origin/main")
	if err != nil {
		return err
	}
	if head != originMain {
		return errors.New("refusing to tag: HEAD does not match fetched origin/main")
	}

	tags, err := git(ctx, dir, "tag", "--list")
	if err != nil {
		return err
	}
	prefix := "v" + now().UTC().Format("2006.01") + "."
	sequence, err := nextSequence(prefix, strings.Fields(tags))
	if err != nil {
		return err
	}
	tag := prefix + fmt.Sprintf("%02d", sequence)
	if _, err := git(ctx, dir, "tag", "-a", tag, "-m", "things "+tag); err != nil {
		return err
	}
	_, err = fmt.Fprintf(stdout, "created %s\npush when ready:\n  git push origin %s\n", tag, tag)
	return err
}

func nextSequence(prefix string, tags []string) (int, error) {
	pattern := regexp.MustCompile(`^` + regexp.QuoteMeta(prefix) + `([0-9]{2})$`)
	maxSequence := 0
	for _, tag := range tags {
		match := pattern.FindStringSubmatch(tag)
		if match == nil {
			continue
		}
		sequence, err := strconv.Atoi(match[1])
		if err != nil {
			return 0, fmt.Errorf("parse release sequence from %q: %w", tag, err)
		}
		maxSequence = max(maxSequence, sequence)
	}
	if maxSequence >= 99 {
		return 0, fmt.Errorf("release sequence exhausted for %sXX: 99 already exists", prefix)
	}
	return maxSequence + 1, nil
}

func git(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", strings.Join(args, " "), detail)
	}
	return strings.TrimSpace(stdout.String()), nil
}
