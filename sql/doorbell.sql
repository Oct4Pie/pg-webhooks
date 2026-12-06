-- Optional. Run as the schema owner after enabling pg_net.
CREATE TABLE IF NOT EXISTS webhooks.doorbell (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    url text NOT NULL,
    token text NOT NULL
);
REVOKE ALL ON webhooks.doorbell FROM PUBLIC;

CREATE OR REPLACE FUNCTION webhooks.ring() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF current_setting('commitrelay.rang', true) = 'yes' THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('commitrelay.rang', 'yes', true);
    PERFORM net.http_post(
        url := d.url,
        body := '{}'::jsonb,
        headers := jsonb_build_object('content-type', 'application/json', 'authorization', 'Bearer ' || d.token),
        timeout_milliseconds := 2000
    ) FROM webhooks.doorbell d;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    -- The durable outbox already exists. The next regular sweep will find it.
    RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION webhooks.ring() FROM PUBLIC;

CREATE OR REPLACE TRIGGER commitrelay_doorbell AFTER INSERT ON webhooks.events
FOR EACH ROW EXECUTE FUNCTION webhooks.ring();
