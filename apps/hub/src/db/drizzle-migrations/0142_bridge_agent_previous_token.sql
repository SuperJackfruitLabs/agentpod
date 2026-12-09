-- A roster row switched from its claim token to station-plane sign-in keeps the token it had,
-- encrypted exactly as `token_encrypted` was, until its first claim on the new source succeeds.
-- Until then `fleet bridge restore-token KEY` (or `fleet bench stage rm NAME --restore-token`)
-- returns the row to that token without minting a new one. Never returned by any route.
ALTER TABLE bridge_agents ADD COLUMN previous_token_encrypted text;
