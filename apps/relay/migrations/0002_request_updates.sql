-- request_updates: interim updates the Bot posts while a request is still being worked on
-- (for example while it waits for another bot). Append-only; the latest row is what clients see.
-- Each row is a full snapshot: `message` is the current status line, `partial_answer` the answer so far
-- (carried forward from the previous row when a post leaves it out). The final answer never goes here:
-- it is stored in requests.answer.
CREATE TABLE IF NOT EXISTS request_updates (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests (id),
  seq INTEGER NOT NULL,                 -- 1, 2, 3 ... per request, in arrival order
  message TEXT NOT NULL,
  partial_answer TEXT,
  created_at TEXT NOT NULL,             -- when the relay accepted it
  UNIQUE (request_id, seq)
);
