-- Per-principal forge grants on a node's own broker (`target = 'node-broker'`): one live grant per
-- (node, principal, provider, instance), held by no station. Every existing row is a station grant:
-- `target` defaults to 'station' and `node_id` stays null, so nothing already here changes.
ALTER TABLE "station_forge_api_grants" ADD COLUMN "target" text DEFAULT 'station' NOT NULL;
--> statement-breakpoint
ALTER TABLE "station_forge_api_grants" ADD COLUMN "node_id" text;
--> statement-breakpoint
ALTER TABLE "station_forge_api_grants" ADD CONSTRAINT "station_forge_api_grants_target_check" CHECK (
  ("station_forge_api_grants"."target" = 'station' AND "station_forge_api_grants"."node_id" IS NULL)
  OR ("station_forge_api_grants"."target" = 'node-broker' AND "station_forge_api_grants"."node_id" IS NOT NULL AND "station_forge_api_grants"."station_id" IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "station_forge_api_grants_node_broker_live_idx" ON "station_forge_api_grants" USING btree ("node_id","principal_id","provider","instance") WHERE "station_forge_api_grants"."target" = 'node-broker' AND "station_forge_api_grants"."state" <> 'revoked';
