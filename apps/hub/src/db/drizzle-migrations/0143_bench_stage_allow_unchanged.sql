-- Per stage: its printed SuperPipeline policy says `allowUnchanged`, so a stage whose work makes no
-- commit (reproduce a bug, verify a commit) settles rather than being refused `unchanged`. Off (the
-- default) is what every printed policy said before.
ALTER TABLE bench_stages ADD COLUMN allow_unchanged boolean NOT NULL DEFAULT false;
