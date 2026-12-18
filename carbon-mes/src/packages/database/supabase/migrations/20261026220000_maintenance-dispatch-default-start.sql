-- Shop (/shop) and the chat-AI bot complete maintenance dispatches without a
-- Start step, so actualStartTime stayed NULL and the generated `duration`
-- was always 0 on the Resources → Maintenance list. When a dispatch is
-- completed without a start, treat the report time as the start: duration then
-- reads "reported → completed". An explicit Start still wins.

CREATE OR REPLACE FUNCTION public.maintenance_dispatch_default_start_time()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'Completed' AND NEW."actualStartTime" IS NULL THEN
    NEW."actualEndTime" := COALESCE(NEW."actualEndTime", NEW."completedAt", now());
    -- A future plannedStartTime (preventive work) must not land after the end.
    NEW."actualStartTime" := LEAST(
      COALESCE(NEW."plannedStartTime", NEW."createdAt"),
      NEW."createdAt",
      NEW."actualEndTime"
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS maintenance_dispatch_default_start_time ON public."maintenanceDispatch";
CREATE TRIGGER maintenance_dispatch_default_start_time
  BEFORE INSERT OR UPDATE OF status, "actualStartTime", "actualEndTime", "completedAt"
  ON public."maintenanceDispatch"
  FOR EACH ROW
  EXECUTE FUNCTION public.maintenance_dispatch_default_start_time();

-- Backfill dispatches completed before this trigger existed.
UPDATE public."maintenanceDispatch"
SET "actualStartTime" = LEAST(
  COALESCE("plannedStartTime", "createdAt"),
  "createdAt",
  COALESCE("actualEndTime", "completedAt", "updatedAt", "createdAt")
)
WHERE status = 'Completed' AND "actualStartTime" IS NULL;
