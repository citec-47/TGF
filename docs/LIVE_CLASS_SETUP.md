# Live Class Setup

Live classes use browser-to-browser WebRTC for real-time video and audio.
Authenticated API endpoints exchange WebRTC signaling through the application's
database. The tutor's browser automatically records the composed class media,
stores five-second chunks in IndexedDB, and uploads the completed recording to
Cloudinary after the class ends. Uploads resume from the last confirmed byte.

## Local setup

```sh
npm ci
npm run db:migrate
npm run dev
```

Apply database migrations before opening classes. Use current Chrome or Edge
over HTTPS (localhost is normally a secure context). Participants must allow
camera and microphone access. Cameras start on by default, and each participant
can stop or restart their video independently of audio. Students start muted and
the tutor can control individual microphones or mute/unmute the class. Only the
tutor can share a screen. Peer-to-peer media sends streams to connected
participants, so network and device load increase with class size.

Set `STUN_URL` to a public STUN service to help peers discover reachable
addresses. For mobile, cellular, and restrictive networks, configure a TURN
provider in the server environment:

```text
TURN_URLS=turn:relay.example:3478?transport=udp,turn:relay.example:3478?transport=tcp,turns:relay.example:443?transport=tcp
TURN_USERNAME=<provider-username>
TURN_CREDENTIAL=<provider-credential>
```

`TURN_URLS` is a comma-separated list; include the provider's UDP, TCP, and
TLS-on-443 endpoints when available. The server sends these ICE settings only
to authenticated live-class participants. Keep credentials server-side and
never use a `NEXT_PUBLIC_` prefix. If TURN is not configured, the application
uses STUN only, logs a warning, and shows the message "Connection may fail on
some networks"; direct connections can still work on the same local network, but
STUN alone cannot guarantee connections through strict NATs or firewalls.
Legacy `TURN_URL` is still accepted, but new deployments should use
`TURN_URLS`.

The room uses a direct peer connection per participant pair (full mesh).
Practical quality is usually limited to a small group (roughly 4-6 people
total), depending on upload bandwidth and device CPU; this media path does not
enforce that limit. A teacher-only peer topology would reduce student upload
load, but is not part of this fix. No SFU or other media service is introduced.

## Browser recording

Recording starts automatically when the tutor starts the class; it does not
open a screen-sharing picker. The recording includes participant video tiles
and available microphone/remote audio. Five-second chunks are written to
IndexedDB as they are recorded. Ending or cancelling the class uses the same
finalization flow; local data is deleted only after Cloudinary and the
application server confirm success. Online events and a periodic page retry
cover browsers without Background Sync; supported browsers can continue queued
uploads through the service worker after the tab closes. Pending recordings
resume on the next classroom load in the same browser profile.

Configure the recording-storage credentials in the server environment:

```text
CLOUDINARY_CLOUD_NAME=<account-name>
CLOUDINARY_API_KEY=<api-key>
CLOUDINARY_API_SECRET=<api-secret>
```

Do not expose these values with `NEXT_PUBLIC_` prefixes. Recording requires a
secure context, camera/microphone permission, and browser support for
`MediaRecorder`, canvas capture, and Web Audio. Offline recording data uses
browser-managed IndexedDB quota, so long classes need sufficient local storage.
Background Sync support varies by browser; the page retry remains the fallback.

Set `NEXT_PUBLIC_LIVE_CLASS_DEBUG=true` only while diagnosing browser recording
and class-status issues; leave it `false` during normal operation.
