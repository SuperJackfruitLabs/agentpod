-- Per stage: how long one card's task may run (`--task-timeout`), the task's `timeout_seconds` and a
-- remote stage's turn bound. 1800 (30 minutes) is what every stage had before; 3600 is the bench
-- task's own ceiling, which the node also enforces.
ALTER TABLE bench_stages ADD COLUMN task_timeout_seconds integer NOT NULL DEFAULT 1800;
--> statement-breakpoint
ALTER TABLE bench_stages ADD CONSTRAINT bench_stages_task_timeout CHECK (task_timeout_seconds BETWEEN 300 AND 3600);
