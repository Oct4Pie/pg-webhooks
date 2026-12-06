CREATE SCHEMA webhooks;
REVOKE ALL ON SCHEMA webhooks FROM PUBLIC;

CREATE TABLE webhooks.endpoints (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    url text NOT NULL,
    secret jsonb NOT NULL,
    previous_secret jsonb,
    previous_until timestamptz,
    enabled boolean NOT NULL DEFAULT true,
    concurrency integer NOT NULL DEFAULT 4 CHECK (concurrency BETWEEN 1 AND 16),
    rate_per_second integer NOT NULL DEFAULT 20 CHECK (rate_per_second BETWEEN 1 AND 1000),
    max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 20),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((previous_secret IS NULL) = (previous_until IS NULL))
);

CREATE TABLE webhooks.subscriptions (
    endpoint_id uuid NOT NULL REFERENCES webhooks.endpoints,
    event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
    PRIMARY KEY (event_type, endpoint_id)
);

CREATE TABLE webhooks.events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type text NOT NULL,
    idempotency_key text,
    body text,
    object_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (event_type, idempotency_key),
    CHECK (body IS NOT NULL OR object_key IS NOT NULL)
);

CREATE TABLE webhooks.outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES webhooks.events,
    endpoint_id uuid NOT NULL REFERENCES webhooks.endpoints,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'delivered', 'dead')),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_token uuid,
    attempt_count integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    replay_of uuid,
    replay_request uuid,
    UNIQUE (replay_of, replay_request),
    CHECK ((state = 'leased') = (lease_token IS NOT NULL)),
    CHECK ((state IN ('delivered', 'dead')) = (finished_at IS NOT NULL))
);
CREATE INDEX outbox_due ON webhooks.outbox (available_at, endpoint_id) WHERE state IN ('pending', 'leased');
CREATE INDEX outbox_endpoint_due ON webhooks.outbox (endpoint_id, available_at, id) WHERE state IN ('pending', 'leased');
CREATE INDEX outbox_event ON webhooks.outbox (event_id);
CREATE INDEX outbox_history ON webhooks.outbox (created_at DESC, id DESC);
CREATE INDEX outbox_retention ON webhooks.outbox (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX events_retention ON webhooks.events (created_at);

CREATE TABLE webhooks.attempts (
    delivery_id uuid NOT NULL REFERENCES webhooks.outbox ON DELETE CASCADE,
    number integer NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    outcome text CHECK (outcome IN ('delivered', 'retry', 'dead', 'expired')),
    http_status integer,
    error text,
    PRIMARY KEY (delivery_id, number)
);

CREATE TABLE webhooks.dead_letters (
    delivery_id uuid PRIMARY KEY REFERENCES webhooks.outbox ON DELETE CASCADE,
    failed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL
);

CREATE TABLE webhooks.object_gc (
    object_key text PRIMARY KEY
);

CREATE FUNCTION webhooks.enqueue(event_type text, payload jsonb, idempotency_key text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    event_id uuid;
    event_body text;
BEGIN
    IF $1 IS NULL OR length($1) NOT BETWEEN 1 AND 200 OR $2 IS NULL
       OR ($3 IS NOT NULL AND length($3) NOT BETWEEN 1 AND 256) THEN
        RAISE EXCEPTION 'invalid event type, payload or idempotency key' USING ERRCODE = '22023';
    END IF;
    event_body := jsonb_build_object('type', $1, 'data', $2)::text;
    IF octet_length(event_body) > 1048576 THEN
        RAISE EXCEPTION 'event body exceeds 1 MiB' USING ERRCODE = '22023';
    END IF;

    INSERT INTO webhooks.events AS e (event_type, idempotency_key, body)
    VALUES ($1, $3, event_body)
    ON CONFLICT ON CONSTRAINT events_event_type_idempotency_key_key DO NOTHING
    RETURNING e.id INTO event_id;

    IF event_id IS NULL THEN
        SELECT e.id INTO STRICT event_id FROM webhooks.events e
        WHERE e.event_type = $1 AND e.idempotency_key = $3;
        RETURN event_id;
    END IF;

    INSERT INTO webhooks.outbox (event_id, endpoint_id, max_attempts)
    SELECT event_id, p.id, p.max_attempts FROM webhooks.subscriptions s
    JOIN webhooks.endpoints p ON p.id = s.endpoint_id
    WHERE s.event_type = $1;
    RETURN event_id;
END;
$$;

CREATE FUNCTION webhooks.enqueue_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    payload jsonb := to_jsonb(NEW);
    event_key text;
BEGIN
    IF TG_OP <> 'INSERT' OR TG_NARGS NOT BETWEEN 1 AND 2 THEN
        RAISE EXCEPTION 'enqueue_insert requires an insert trigger with an event type and optional key column';
    END IF;
    IF TG_NARGS = 2 THEN
        event_key := payload ->> TG_ARGV[1];
        IF event_key IS NULL THEN
            RAISE EXCEPTION 'enqueue_insert key column is missing or null';
        END IF;
    END IF;
    PERFORM webhooks.enqueue(TG_ARGV[0], payload, event_key);
    RETURN NEW;
END;
$$;

CREATE FUNCTION webhooks.claim(target_endpoint uuid, batch_size integer, lease_seconds integer)
RETURNS SETOF webhooks.outbox
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    job webhooks.outbox;
    claimed webhooks.outbox;
    claim_time timestamptz := clock_timestamp();
    expiry_reason constant text := 'lease expired before finalization';
BEGIN
    FOR job IN
        SELECT o.* FROM webhooks.outbox o
        WHERE o.endpoint_id = target_endpoint AND o.state IN ('pending', 'leased')
          AND o.available_at <= claim_time
          AND EXISTS (SELECT 1 FROM webhooks.endpoints p WHERE p.id = target_endpoint AND p.enabled)
        ORDER BY o.available_at, o.id
        LIMIT batch_size
        FOR UPDATE SKIP LOCKED
    LOOP
        IF job.state = 'leased' THEN
            UPDATE webhooks.attempts SET finished_at = claim_time, outcome = 'expired', error = expiry_reason
            WHERE delivery_id = job.id AND number = job.attempt_count;
        END IF;
        IF job.attempt_count >= job.max_attempts THEN
            UPDATE webhooks.outbox SET state = 'dead', finished_at = claim_time, lease_token = NULL
            WHERE id = job.id;
            INSERT INTO webhooks.dead_letters (delivery_id, reason) VALUES (job.id, expiry_reason);
            CONTINUE;
        END IF;
        UPDATE webhooks.outbox
        SET state = 'leased', lease_token = gen_random_uuid(),
            available_at = claim_time + make_interval(secs => lease_seconds),
            attempt_count = attempt_count + 1
        WHERE id = job.id RETURNING * INTO claimed;
        INSERT INTO webhooks.attempts (delivery_id, number, started_at)
        VALUES (claimed.id, claimed.attempt_count, claim_time);
        RETURN NEXT claimed;
    END LOOP;
END;
$$;

CREATE FUNCTION webhooks.finish(delivery uuid, token uuid, status integer, failure text, retry_ms bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    job webhooks.outbox;
    final_state text;
    finished timestamptz := clock_timestamp();
BEGIN
    SELECT * INTO job FROM webhooks.outbox
    WHERE id = delivery AND state = 'leased' AND lease_token = token FOR UPDATE;
    IF NOT FOUND OR job.available_at <= clock_timestamp() THEN
        RETURN false;
    END IF;
    final_state := CASE WHEN status BETWEEN 200 AND 299 THEN 'delivered'
        WHEN retry_ms IS NULL OR job.attempt_count >= job.max_attempts THEN 'dead' ELSE 'pending' END;
    UPDATE webhooks.outbox SET state = final_state, lease_token = NULL,
        available_at = finished + coalesce(retry_ms, 0) * interval '1 millisecond',
        finished_at = CASE WHEN final_state <> 'pending' THEN finished END WHERE id = delivery;
    UPDATE webhooks.attempts SET finished_at = finished, http_status = status, error = failure,
        outcome = CASE WHEN final_state = 'pending' THEN 'retry' ELSE final_state END
    WHERE delivery_id = delivery AND number = job.attempt_count;
    IF final_state = 'dead' THEN
        INSERT INTO webhooks.dead_letters (delivery_id, reason) VALUES (delivery, failure);
    END IF;
    RETURN true;
END;
$$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA webhooks FROM PUBLIC;
