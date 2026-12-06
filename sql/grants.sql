-- Pass the pre-created login/producer roles as psql variables.
GRANT USAGE ON SCHEMA webhooks TO :"runtime_role", :"producer_role";
GRANT SELECT, INSERT, UPDATE ON webhooks.endpoints TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON webhooks.subscriptions TO :"runtime_role";
GRANT SELECT, UPDATE, DELETE ON webhooks.events TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON webhooks.outbox TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON webhooks.attempts TO :"runtime_role";
GRANT SELECT, INSERT ON webhooks.dead_letters TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON webhooks.object_gc TO :"runtime_role";
GRANT EXECUTE ON FUNCTION webhooks.claim(uuid, integer, integer),
    webhooks.finish(uuid, uuid, integer, text, bigint) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION webhooks.enqueue(text, jsonb, text),
    webhooks.enqueue_insert() TO :"producer_role";
