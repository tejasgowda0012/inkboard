-- Who is on a board and who changed it last, for the board list. Rooms write
-- these; `live` is a JSON array of names, `live_at` when it was last written.
ALTER TABLE boards ADD COLUMN edited_by TEXT NOT NULL DEFAULT '';
ALTER TABLE boards ADD COLUMN live TEXT NOT NULL DEFAULT '[]';
ALTER TABLE boards ADD COLUMN live_at INTEGER NOT NULL DEFAULT 0;

-- Agent keys are sessions that only open the MCP endpoint (/mcp). `label`
-- names the agent on boards, e.g. "Claude".
ALTER TABLE sessions ADD COLUMN agent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT '';
