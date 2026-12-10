-- The Private repositories switch (includePrivate, PRIVATE_REPOSITORIES) and
-- includePublic (PUBLIC_REPOSITORIES) were stored but nothing read them, so
-- private and public repositories were always imported, while most saved
-- configs said includePrivate false. Imports now follow both, defaulting to
-- true: keep importing everything. INCLUDE_PRIVATE=false or
-- INCLUDE_PUBLIC=false, when set, is written again on the next start.
UPDATE `configs` SET `github_config` = json_set(`github_config`, '$.includePrivate', json('true'), '$.includePublic', json('true')) WHERE json_valid(`github_config`);
