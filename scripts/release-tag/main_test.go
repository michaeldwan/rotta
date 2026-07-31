package main

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var releaseMonth = func() time.Time {
	return time.Date(2026, time.August, 1, 1, 0, 0, 0, time.FixedZone("test", 2*60*60))
}

func TestNextSequence(t *testing.T) {
	tests := []struct {
		name    string
		tags    []string
		want    int
		wantErr string
	}{
		{name: "first release", want: 1},
		{name: "next exact match", tags: []string{"v2026.07.01", "v2026.07.07", "v2026.7.98", "v2026.07.100", "other"}, want: 8},
		{name: "sequence exhausted", tags: []string{"v2026.07.99"}, wantErr: "99 already exists"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := nextSequence("v2026.07.", tt.tags)
			if tt.wantErr != "" {
				assert.ErrorContains(t, err, tt.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestCreateReleaseTag(t *testing.T) {
	isolateGit(t)

	t.Run("first release creates annotated local tag without pushing", func(t *testing.T) {
		repo, remote := newRepository(t)
		var stdout bytes.Buffer

		err := createReleaseTag(context.Background(), repo, releaseMonth, &stdout)

		require.NoError(t, err)
		assert.Equal(t, "created v2026.07.01\npush when ready:\n  git push origin v2026.07.01\n", stdout.String())
		assert.Equal(t, "tag", gitOutput(t, repo, "cat-file", "-t", "v2026.07.01"))
		assert.Equal(t, "things v2026.07.01", gitOutput(t, repo, "for-each-ref", "--format=%(contents:subject)", "refs/tags/v2026.07.01"))
		assert.Empty(t, gitOutput(t, remote, "tag", "--list"))
	})

	t.Run("uses fetched and local exact tags", func(t *testing.T) {
		repo, remote := newRepository(t)
		gitRun(t, repo, "tag", "v2026.07.03")
		gitRun(t, repo, "push", "origin", "v2026.07.03")
		gitRun(t, repo, "tag", "-d", "v2026.07.03")
		gitRun(t, repo, "tag", "v2026.07.05")
		gitRun(t, repo, "tag", "v2026.7.98")
		var stdout bytes.Buffer

		err := createReleaseTag(context.Background(), repo, releaseMonth, &stdout)

		require.NoError(t, err)
		assert.Equal(t, "created v2026.07.06\npush when ready:\n  git push origin v2026.07.06\n", stdout.String())
		assert.Equal(t, "v2026.07.03", gitOutput(t, remote, "tag", "--list"))
	})
}

func TestCreateReleaseTagRefusals(t *testing.T) {
	isolateGit(t)

	tests := []struct {
		name    string
		prepare func(t *testing.T, repo, remote string)
		wantErr string
	}{
		{
			name: "sequence 99",
			prepare: func(t *testing.T, repo, _ string) {
				gitRun(t, repo, "tag", "v2026.07.99")
			},
			wantErr: "99 already exists",
		},
		{
			name: "dirty checkout",
			prepare: func(t *testing.T, repo, _ string) {
				require.NoError(t, os.WriteFile(filepath.Join(repo, "dirty"), []byte("dirty"), 0o600))
			},
			wantErr: "dirty checkout",
		},
		{
			name: "non-main branch",
			prepare: func(t *testing.T, repo, _ string) {
				gitRun(t, repo, "switch", "-c", "release-test")
			},
			wantErr: "check out main",
		},
		{
			name: "out-of-date main",
			prepare: func(t *testing.T, repo, remote string) {
				other := filepath.Join(t.TempDir(), "other")
				gitRun(t, "", "clone", remote, other)
				configureGit(t, other)
				require.NoError(t, os.WriteFile(filepath.Join(other, "later"), []byte("later"), 0o600))
				gitRun(t, other, "add", "later")
				gitRun(t, other, "commit", "-m", "later")
				gitRun(t, other, "push", "origin", "main")
			},
			wantErr: "does not match fetched origin/main",
		},
		{
			name: "local main ahead",
			prepare: func(t *testing.T, repo, _ string) {
				require.NoError(t, os.WriteFile(filepath.Join(repo, "local"), []byte("local"), 0o600))
				gitRun(t, repo, "add", "local")
				gitRun(t, repo, "commit", "-m", "local")
			},
			wantErr: "does not match fetched origin/main",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo, remote := newRepository(t)
			tt.prepare(t, repo, remote)
			var stdout bytes.Buffer

			err := createReleaseTag(context.Background(), repo, releaseMonth, &stdout)

			assert.ErrorContains(t, err, tt.wantErr)
			assert.Empty(t, stdout.String())
			assert.Empty(t, gitOutput(t, repo, "tag", "--list", "v2026.07.01"))
		})
	}
}

func newRepository(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	remote := filepath.Join(root, "remote.git")
	repo := filepath.Join(root, "repo")
	gitRun(t, "", "init", "--bare", "--initial-branch=main", remote)
	gitRun(t, "", "clone", remote, repo)
	configureGit(t, repo)
	require.NoError(t, os.WriteFile(filepath.Join(repo, "README"), []byte("initial"), 0o600))
	gitRun(t, repo, "add", "README")
	gitRun(t, repo, "commit", "-m", "initial")
	gitRun(t, repo, "push", "-u", "origin", "main")
	return repo, remote
}

func isolateGit(t *testing.T) {
	t.Helper()
	gitConfig, hadGitConfig := os.LookupEnv("GIT_CONFIG")
	require.NoError(t, os.Unsetenv("GIT_CONFIG"))
	t.Cleanup(func() {
		if hadGitConfig {
			require.NoError(t, os.Setenv("GIT_CONFIG", gitConfig))
			return
		}
		require.NoError(t, os.Unsetenv("GIT_CONFIG"))
	})
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_COUNT", "0")
	t.Setenv("GIT_CONFIG_PARAMETERS", "")
	t.Setenv("GIT_TEMPLATE_DIR", t.TempDir())
}

func configureGit(t *testing.T, repo string) {
	t.Helper()
	hooks := filepath.Join(repo, ".git", "test-hooks")
	require.NoError(t, os.MkdirAll(hooks, 0o700))
	gitRun(t, repo, "config", "--local", "user.name", "Release Test")
	gitRun(t, repo, "config", "--local", "user.email", "release@example.com")
	gitRun(t, repo, "config", "--local", "commit.gpgSign", "false")
	gitRun(t, repo, "config", "--local", "tag.gpgSign", "false")
	gitRun(t, repo, "config", "--local", "core.hooksPath", hooks)
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	_ = gitOutput(t, dir, args...)
}

func gitOutput(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	output, err := cmd.CombinedOutput()
	require.NoError(t, err, "git %v: %s", args, output)
	return string(bytes.TrimSpace(output))
}
