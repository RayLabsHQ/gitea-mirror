-- INCLUDE_ARCHIVED was stored but nothing read it, so archived repositories
-- were always imported, while every saved config said false. Now that imports
-- follow it, its default is true: keep importing them for everyone. A set
-- INCLUDE_ARCHIVED=false is written again on the next start.
UPDATE `configs` SET `github_config` = json_set(`github_config`, '$.includeArchived', json('true')) WHERE json_valid(`github_config`);
