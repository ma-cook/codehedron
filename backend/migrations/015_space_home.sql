-- "Home" space: the single space showcased on the pre-login landing page.
-- The partial unique index makes "only one Home at a time" a database-level
-- guarantee — a second INSERT/UPDATE to is_home = true cannot succeed while
-- another row holds the flag.

ALTER TABLE spaces ADD COLUMN is_home BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_single_home
  ON spaces(is_home)
  WHERE is_home;
