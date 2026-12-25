CREATE TABLE bridge_usage_daily (
  day TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  install_id TEXT NOT NULL CHECK (length(install_id) = 36 AND install_id = lower(install_id)),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 64),
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos', 'linux')),
  slot INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 10000),
  PRIMARY KEY (day, install_id),
  UNIQUE (day, slot)
) STRICT, WITHOUT ROWID;
