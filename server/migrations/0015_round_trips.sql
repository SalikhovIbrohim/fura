-- Trips from Tashkent to Tashkent (docs/spec.md, section 17; docs/data-model.md, 5.1).
--
-- company_settings.round_trips: when on, a trip the driver closes opens the next trip of the same truck and driver
-- by itself (status 'created'), and the owner confirms a trip only once the driver's wallet is empty in every
-- currency and no advance of his waits for his confirmation (closing.ts). On for every company that exists when this
-- migration runs (the first installation is the fleet that asked for it: the column comes with that default, so no
-- row is updated and nothing is written to the audit), off for a company made later.

ALTER TABLE company_settings ADD COLUMN round_trips boolean NOT NULL DEFAULT true;
ALTER TABLE company_settings ALTER COLUMN round_trips SET DEFAULT false;
