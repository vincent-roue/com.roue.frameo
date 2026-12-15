# Privacy in Frameo for Homey 0.15.0

Frameo for Homey is an independent integration that runs on Homey Pro. It uses your paired frames, selected images and authorised media information to send photos, show previews and maintain frame counts. In standard use, the app’s network requests serve frame pairing, frame communication and the image downloads you request.

## Data kept on Homey

Homey app and device storage keep the pairing identity, frame identifiers and settings, sender and group names, group membership and the latest reported frame information. The inventory keeps a bounded list of media IDs, counts and dates to recognise additions. Activity retains up to 50 transfer jobs within a 512 KiB limit, including destinations, identifiers, times, attempts and outcomes. You can clear completed transfers in Activity. Clearing history leaves waiting deliveries and photos already on the frames unchanged.

When the settings page can decode a selected HEIC or HEIF file, it converts it to JPEG on your device before upload. Only the converted photo is uploaded to Homey. For JPEG and PNG, assume the selected file may contain embedded metadata. Remove any sensitive metadata before sending.

Homey uses temporary files to prepare photos for transfer. The app removes them after use and checks for eligible leftovers from interrupted work on startup. Gallery and widget views fetch previews as needed and use bounded temporary caches. A gallery preview can include the caption. A video preview is a still image. Inventory checks and the comparison of counts use metadata and leave the media files on the frame.

If you save a gallery photo for use in Flows, Homey keeps its label and references to the photo and frame. The saved choice does not contain the photo or its thumbnail.

## Photos waiting for delivery

**Deferred delivery is on by default for manual sends and Flow actions.** You can switch it off for a manual batch before sending. If a connection fails before sending, Homey can retain the prepared photo in a private temporary file and keep its caption in memory. All waiting destinations for that photo share the file. The app can retain up to four photos within a combined 16 MiB limit. It does not automatically retry uncertain deliveries.

The default retry interval is two hours per frame. You can set it to 1–1,440 minutes in the device settings. A detected recovery or manual retry can bring the next attempt forward. **Activity** lets you cancel one waiting delivery for one frame. Removing a frame cancels its pending deliveries. Changes to group membership apply to future sends. Check Activity to cancel a delivery that was already waiting.

Waiting ends after 48 hours from job creation at the latest. Restarting or updating the app cancels pending deliveries. When the job ends, the app releases its temporary photo and caption. If cleanup fails, the app checks for eligible leftovers on startup. Transfer outcomes can remain in Activity after the file is removed.

## Connections and access

Pairing sends the friend code to Frameo’s pairing service. The app can connect to a frame directly on the local network or use Frameo’s relay. Your selected frames receive the photo and any caption you supply. For a photo sent from a URL, Homey contacts the source server, which receives the request and the requesting network address. Homey and Frameo provide their respective platform and connection services. [Homey security and privacy](https://support.homey.app/hc/en-us/articles/360015685913-Security-and-privacy-in-Homey) · [Frameo privacy policy](https://privacy.frameo.com/)

The frame controls viewing and management rights for the Homey sender. Change those rights or remove the Homey friend in **Settings → My friends** on the frame. Homey’s **Send photos** mode limits access to sending and frame information. **Send photos and browse only** permits the gallery, widgets and inventory when the frame grants viewing rights. **Send and manage photos** also allows display and management operations when both rights are granted. A local mode change does not change the permissions stored on the frame. Homey’s device settings let you change or disable periodic checks independently of delivery retries.

Widgets can receive internal events that identify a frame and an affected media item so they can clear outdated previews. Flow triggers can expose frame activity, media IDs and dates, pending counts and delivery summaries, including the batch reference and destination name. Review the actions in your Flows before forwarding these values to another service.

## Optional external queue

Standard use requires no NAS or companion service. The **External queue** driver is disabled by default. If the administrator configures it, the external service provides Homey with queue status and a pending count. Homey can ask that service to retry a delivery or change the retry interval to a value from 1 to 1,440 minutes. These requests apply to deliveries the service knows have yet to be sent. The waiting limits and cleanup rules above apply to Homey’s own queue. Check the external service’s settings and retention policy for the deliveries it handles.

## Diagnostic export

Activity generates a diagnostic report on request from information already available to the app. It includes versions, counters, permissions, the current availability and error code, the last successful connection type and time, pending counts, retry intervals and scheduled checks when available. Frame entries use temporary numbers that change between reports. Photos, captions, names, pairing codes, keys, URLs, network addresses and frame or transfer identifiers are excluded. You can preview the report, then download or copy it. Sharing the exported report is your choice.

### Optional local transport

The external queue uses two private-network MQTT topics with non-retained messages. The relay and Homey share a dedicated random key. Each direction uses authenticated encryption (AES-256-GCM). The broker can see opaque topic names, packet sizes, and timing. Encrypted payloads contain queue labels and pseudonymous IDs, service readiness, counts, retry settings and short-lived commands with acknowledgements. No photos, captions, Homey administrator token or messaging credentials are sent through MQTT. No public Homey Web API routes are enabled.
