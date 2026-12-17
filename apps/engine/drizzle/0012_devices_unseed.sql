-- 0012: unseed the devices registry.
--
-- the devices page is the live tailnet list now (2026-12-07, user's
-- order): no registry, no seed, nothing is a device until it is on
-- the tailnet. the three rows migration 0010 inserted are deleted
-- here; the devices table itself stays, empty and unused by the api.
-- idempotent: a re-run deletes nothing.
delete from devices
where id in ('laptop-main', 'desktop-main', 'lab-pc');
