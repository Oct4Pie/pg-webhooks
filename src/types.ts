export interface Env {
  DATABASE: Hyperdrive;
  PAYLOADS: R2Bucket;
  SWEEPER: DurableObjectNamespace;
  ENDPOINTS: DurableObjectNamespace;
  API_KEY: string;
  KEK: string;
  DOORBELL_KEY?: string;
  RETENTION_DAYS: string;
  LOCAL_RECEIVER?: Fetcher;
}

export interface Envelope {
  wrapped: string;
  body: string;
}

export interface Endpoint {
  id: string;
  name: string;
  url: string;
  secret: Envelope;
  previous_secret: Envelope | null;
  previous_until: Date | null;
  enabled: boolean;
  concurrency: number;
  rate_per_second: number;
  max_attempts: number;
}

export interface Job {
  id: string;
  event_id: string;
  lease_token: string;
  attempt_count: number;
}
