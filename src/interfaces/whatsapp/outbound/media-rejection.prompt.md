# media-rejection.ts — which media did WhatsApp refuse?

WhatsApp accepts a media send (200 + reply wamid) and only later sends a
`failed` status webhook (e.g. 131053 "Media upload error") naming just the
reply wamid. This module links the two.

- `recordSentMedia({wamid, user_id, item})` — called by outbound.service for
  every sent item (sendMessage and sendNotification). Media items only
  (image/video/audio/sticker). Logs `Sent media wamid=… type=… mmid=… stid=…
  wa_media=… user=<toLogId>` and stores `{type, wa_media, mmid?, stid?, mime?,
  user}` at `{wabot:<env>}:sent-media:<wamid>` for 14 d. Never throws.
- `handleMediaRejection({wamid, errors})` — called by status.processor for
  every `failed` status with errors. Acts on codes 131051/131052/131053 only.
  Always: counter `wabot.outbound.media_rejected{code, media_type}` and ERROR
  `Media rejected code=… type=… mmid=… stid=… wa_media=… user=… wamid=…
  details="…"` (unknown fields → `unknown`). If the wamid maps to an mmid:
  SADD user + INCR count (7 d window); when users ≥ 2 AND failures ≥ 3, take a
  24 h NX "reported" lock and call pp `reportDeliveryRejected` (POST
  /media-meta-data/:id/delivery-rejected); on non-2xx drop the lock so the
  next failure retries. Never throws.

`media_metadata_id` / `state_transition_id` arrive as optional fields on
OutboundMediaItemDto (pp-sketch sends them; older callers omit them).
