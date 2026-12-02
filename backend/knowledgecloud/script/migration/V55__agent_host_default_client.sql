-- Client-hosted is the only execution model: new runs must default to host=client.
-- Existing rows keep their stored value (legacy server-hosted runs are still read
-- for usage accounting), so this only changes the column default.
ALTER TABLE `agent_run` ALTER COLUMN `host` SET DEFAULT 'client';
