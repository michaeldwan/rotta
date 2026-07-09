package db

import (
	"fmt"
	"testing"
	"testing/fstest"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func migrationTestFS(names ...string) fstest.MapFS {
	files := fstest.MapFS{}
	for _, name := range names {
		files["migrations/"+name] = &fstest.MapFile{Data: []byte(fmt.Sprintf("-- %s\nSELECT 1;\n", name))}
	}
	return files
}

func TestInvalidMigrationFilenamesFail(t *testing.T) {
	for _, name := range []string{
		"001.sql",
		"01_init.sql",
		"001-.sql",
		"000_empty.sql",
		"abc_init.sql",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := loadMigrationSetFromFS(migrationTestFS("001_init.sql", name))
			require.Error(t, err)
			assert.Contains(t, err.Error(), "invalid migration filename")
		})
	}
}

func TestDuplicateMigrationVersionsFail(t *testing.T) {
	_, err := loadMigrationSetFromFS(migrationTestFS("001_init.sql", "001_other.sql"))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "duplicate migration version 001")
}

func TestGappedMigrationVersionsAreAccepted(t *testing.T) {
	set, err := loadMigrationSetFromFS(migrationTestFS("001_init.sql", "003_after_gap.sql", "010_later.sql"))
	require.NoError(t, err)
	require.Len(t, set.files, 3)

	assert.Equal(t, []int{1, 3, 10}, []int{set.files[0].version, set.files[1].version, set.files[2].version})
	assert.True(t, set.supportedVersion(1))
	assert.False(t, set.supportedVersion(2), "gaps are not supported schema versions")
	assert.True(t, set.supportedVersion(3))
}

func TestMigrationSetTargetVersionUsesHighestFilenameVersion(t *testing.T) {
	set, err := loadMigrationSetFromFS(migrationTestFS("001_init.sql", "003_after_gap.sql"))
	require.NoError(t, err)

	assert.Len(t, set.files, 2)
	assert.Equal(t, 3, set.targetVersion(), "target version is the highest parsed filename version, not the file count")
}

func TestSupportedSchemaVersionUsesEmbeddedMigrationVersions(t *testing.T) {
	set, err := loadMigrationSet()
	require.NoError(t, err)
	require.NotEmpty(t, set.files)

	assert.True(t, SupportedSchemaVersion(0), "version 0 is reserved for an empty DB")
	for _, f := range set.files {
		assert.True(t, SupportedSchemaVersion(f.version), "embedded migration version %d should be supported", f.version)
	}
	assert.False(t, SupportedSchemaVersion(-1))
	assert.False(t, SupportedSchemaVersion(TargetSchemaVersion()+1))
}

func TestTargetSchemaVersionUsesEmbeddedMigrationFilenameVersions(t *testing.T) {
	set, err := loadMigrationSet()
	require.NoError(t, err)

	assert.Equal(t, set.targetVersion(), TargetSchemaVersion())
	assert.Equal(t, 17, TargetSchemaVersion(), "current embedded migrations intentionally target schema version 17")
}
