CREATE TABLE IF NOT EXISTS tmdb_imdb_cache (
  media_type text NOT NULL CHECK (media_type IN ('movie', 'series')),
  tmdb_id integer NOT NULL,
  imdb_id text NOT NULL CHECK (imdb_id ~ '^tt[0-9]+$'),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (media_type, tmdb_id)
);
