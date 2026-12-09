-- Per stage: the stage only checks the work (`--checks-only`). Its agent works in its own copy of the
-- card's bench, recovered from the writer's last confirmed checkpoint on the same bench host, and the
-- stage settles the writer's checkpoint unchanged. Only a remote stage can; off for every stage before.
ALTER TABLE bench_stages ADD COLUMN checks_only boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE bench_stages ADD CONSTRAINT bench_stages_checks_only_remote CHECK (NOT checks_only OR execution = 'remote');
