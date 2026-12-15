# External photo queues

The Frameo driver connects directly to frames. This separate driver is for administrators who already operate a compatible delivery service. It never imports frame credentials or claims control of a frame.

## Setup

Use a trusted private network with an MQTT 3.1.1 broker that allows the two clients to use their dedicated topics. This version supports private IPv4 addresses on TCP port 1883 and does not send a broker login. Keep broker access private. If your broker requires a login, leave the feature disabled. Do not relax your broker policy.

Generate a separate 32-byte cryptographically random key for this installation. Install it privately at the service and in Homey. The administrator calls the authenticated app API with POST /relay/configure and a JSON object containing host (the private IPv4 address) and key (64 lowercase hexadecimal characters). Keep credentials out of logs, URLs and version control. GET /relay/list returns the current queues. Add the desired devices in Homey under Frameo → External queue. A service and a single native frame can have similar names. Give the queue a distinct display name.

To disable, send the same authenticated configuration request with key set to null and stop the corresponding integration at the other end. This does not cancel external jobs. Rotate after disabling. Rotation changes the opaque target IDs, so the queue devices must be paired again. Do not reset the frame pairing.

## Transport

The shared implementation lives in app/lib/relay-wire.js and app/lib/relay-mqtt.js. The topic prefix is frameo/v1/ followed by the first 32 lowercase hex characters of HMAC-SHA256 with the dedicated hex string as UTF-8 key and the text transport as message. Use /poll for the service and /reply for Homey. Publish at QoS 0 without retention. Both clients use clean sessions.

Each envelope has one box property. It contains base64 of the 12-byte random nonce, AES-256-GCM ciphertext and 16-byte tag. Use the hex-decoded 32-byte key and authenticated data frameo-relay:1:poll or frameo-relay:1:reply. The plaintext is UTF-8 JSON. Both systems need accurate clocks.

The service submits a fresh UUID ref, integer at (epoch milliseconds), boolean ready and an array targets with each id (64 lowercase hex characters), name, waiting count and intervalMinutes. An isolated ID can be derived with the same HMAC key and target/ followed by a stable service key. Up to 64 targets fit subject to the 16 KiB plaintext limit. The installation tested sends a snapshot approximately every two seconds. A missing heartbeat marks the relay unavailable after 20 seconds. A disconnected delivery source can still have a reachable queue.

Homey echoes ref and supplies command or null. A retry or interval command includes its own ref, id, kind, expiry until in epoch milliseconds and, for interval, minutes. Accept only the matching outstanding poll and a current command for an approved target. Acknowledge via done in the next poll with the command ref, boolean ok and integer scheduled. Commands expire and are offered once. Verify state after a failed acknowledgement. The relay must never reactivate expired, blocked, already acknowledged or uncertain deliveries.

The service is responsible for durable storage and delivery. A disconnect or removal of a Homey tracking device does not stop that service.
