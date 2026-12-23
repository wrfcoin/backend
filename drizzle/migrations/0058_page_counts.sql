-- How often each public page is opened per UTC day. Nothing about who opened it: no address, browser, account or time.
--
-- Down (reversible): DROP TABLE page_counts;
CREATE TABLE page_counts (
  day date NOT NULL,
  page text NOT NULL CHECK (page ~ '^[a-z][a-z-]{1,31}$'),
  opens integer NOT NULL DEFAULT 1 CHECK (opens > 0),
  PRIMARY KEY (day, page)
);
