# Roadmap

- Smoke-test pinned TLS on a staging Worker, including Cloudflare-fronted receivers. Look for an egress option that preserves SNI and limits connections to public IPs.
- Measure oldest pending delivery, dead-letter rate, and lease recovery. Use deployment data to decide whether to shard sweeps and where to cut storage or query costs.
- Add versioned wrapping keys so the Worker can rewrap existing signing keys.
