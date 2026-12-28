-- Keep MCP dispatch uncertainty in the existing run-step ledger. Only hashes
-- are stored; raw arguments, server credentials and responses are not copied.
ALTER TABLE task_run_steps ADD COLUMN mcp_dispatch_key TEXT;
ALTER TABLE task_run_steps ADD COLUMN mcp_dispatch_state TEXT
  CHECK (mcp_dispatch_state IS NULL OR mcp_dispatch_state IN ('dispatched', 'completed', 'unknown'));

CREATE UNIQUE INDEX idx_task_run_steps_mcp_unsettled
  ON task_run_steps (mcp_dispatch_key)
  WHERE mcp_dispatch_state IN ('dispatched', 'unknown');
