-- Retype stored observations as notes. Deleted rows are retyped too; timestamps
-- stay unchanged so migration alone doesn't make rows look freshly edited or hide
-- them from stale filtering. Older migrations retain their historical
-- `observation` literals.
UPDATE things SET type = 'note' WHERE type = 'observation';
