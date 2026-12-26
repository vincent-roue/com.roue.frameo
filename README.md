# Frameo for Homey Pro 0.17.0

This independent community app sends photos to Frameo frames from Homey Pro. It also provides a frame gallery, photo widgets, and media inventory for users who grant viewing permission on their frames.

The engine supports Homey systems running Linux ARM64 or AMD64 with Homey software 12.9.0 or later. Node.js reports AMD64 as x64. The app selects the matching packaged engine from the runtime architecture. Previous real-frame tests used a Homey Pro (2023) with a Pexar Frameo frame. Homey Pro mini, Homey Pro (2026) and Homey Self-Hosted Server remain untested with a real frame.

## Setup guides

[English](docs/guides/README.txt) · [Français](docs/guides/README.fr.txt) · [Nederlands](docs/guides/README.nl.txt) · [Deutsch](docs/guides/README.de.txt)

## Pairing and recovery

For sending a doorbell snapshot, choose **Send photos**. No additional frame permissions are needed. If the code was accepted but the frame could not confirm its details, keep the pairing window open and check again. Two manual checks are available for five minutes. They target the same frame and never submit the code again. A lost reply from Homey can be checked in the same window before retrying creation.

If the problem continues, export a report in **Activity** before restarting the app. You can do this with zero devices. Check whether both devices are online and if a guest network or separate VLAN could block local discovery. An unnamed friend is insufficient evidence of a complete pairing. Removing a Homey device leaves its friendship on the frame. The unused links tool in the pairing view can clear an unused local record. Verify the friend separately on the frame before removing it.

### Updating

Existing public device and Flow identifiers are retained. Before updating, check Activity for unsaved transfers. A Flow can stop waiting after 25 seconds while a pending delivery can still complete for up to 48 hours. Review existing automatic resends on error to avoid duplicates. Users of the experimental external queue in the 0.15.0 Test build should disconnect it and replace its monitoring cards before updating. This release manages only directly paired frames.

## Send photos

1. In Homey, add a Frameo device for each frame. Pair using the friend code on the frame.
2. Open the app settings. In **Groups**, combine frames you often send to together. A frame can belong to several groups. Use distinct names. If older groups have the same name, check their members and rename one.
3. In **Send**, choose a frame or group and check the recipient list. Add up to 24 photos per batch. For local files, use JPEG or PNG up to 8 MiB each. On devices that can decode HEIC or HEIF, the settings page converts these files locally to JPEG with a maximum long edge of 3,200 pixels. If conversion fails, export a JPEG first. For a photo URL or Flow image tag, use JPEG or PNG. Video sending is unavailable.
4. Review the photos, captions, framing and delivery option before sending. If the recipient list changes, review it again. In **Activity**, filter the history and check the result for each frame.

## If a frame is offline

**Deferred delivery is enabled by default for manual sends and Flow actions.** For a manual batch, clear **Send when the frame comes back online** to disable it. Only a connection failure known to have occurred before sending qualifies. A confirmed delivery is complete. An uncertain result requires a check on the frame before you send the photo again.

- Homey retries each waiting destination every **2 hours** by default. Change **Retry interval** in that device’s advanced settings to any whole number from 1 to 1,440 minutes. A detected recovery can bring the next attempt forward. Automatic frame checks have their own schedule.
- **Activity** shows the next attempt, expiry and space in use. Choose **Retry pending photos for this frame** to schedule all waiting photos for that frame, or cancel one photo for that destination. A cancellation leaves the other recipients unchanged. The device also has a **Pending photos** counter and a **Retry now** button.
- Up to **4 photos and 16 MiB total** can wait across all frames. Several destinations for one photo share a single copy. When a photo cannot be retained, check Activity for the failure. Waiting ends at most **48 hours after the job was created**. Restarting or updating cancels unsaved requests. For manual batches you can opt into encrypted storage under “If the app restarts” where available. Check Activity for confirmation. Only deliveries known not to have started can resume. Check Activity before resending.

Mark groups as favourites in Groups to find them in Send. Check the recipient list and size before sending. If the batch exceeds the waiting space, you can send the first photos and keep the remainder selected. Removing the last photo clears the recipient and caption. Use a label in device settings for identically named frames.

In Activity, search the first eight characters of a reference. Cancellations have their own Flow trigger. Avoid triggering a retry directly from a count change. To confirm delivery, check the result for each frame in Activity, even if the pending count is zero.

## Gallery and widgets

Choose **Use this frame for** in the device settings. **Send photos** is the default. **Send photos and browse only** enables the gallery, inventory and widgets with the frame’s viewing permission. It keeps management actions disabled even if the frame grants broader access. **Send and manage photos** also allows display requests, saving photo references for Flows, visibility changes and deletion when the frame grants both permissions. Check **Settings → My friends** on the frame.

In **Gallery**, filter and sort media, navigate between pages or individual previews and compare the latest inventories. Compare counts and timestamps carefully. Media IDs belong to individual frames, so matching totals cannot establish that two frames contain identical photos. Videos have read-only still previews. For a deletion, check the selected frame and preview before the final confirmation.

The compact, square and portrait dashboard widgets support manual changes and optional rotation. Hidden widgets release their preview and recheck when visible. Gallery notifications allow an open widget to discard a hidden or deleted photo or clear the preview when access is revoked.

## Flow and diagnostics

Use **The frame becomes unreachable** and **The frame is reachable again** to follow connection changes. A successful check establishes the baseline. Two failed connection checks mark the frame offline. The next successful check signals recovery.

The new **The number of pending photos changes** trigger, **There are pending photos** condition and **Retry pending photos now** action work per device. **A photo batch finishes** reports the batch reference, destination, status, number of photos and counts of successful, failed, cancelled and uncertain deliveries. One photo sent to four frames can produce four delivery results. A send action waits up to 25 seconds. If that wait expires, delivery can continue. Check Activity before starting another send.

In **Activity**, generate a diagnostic report to see the current error separately from the last successful connection, pending count, retry interval and next scheduled check when available. Review the report before sharing. See the [privacy notes](docs/PRIVACY.md).

## Engine changes

The native adapter accepts incoming Frameo message prefixes 18 and 20 and keeps prefix 18 for outgoing messages. It can reassemble fragmented media lists during visibility changes. Both packaged Linux architectures use the same source. The upstream revision and local changes are recorded in [UPSTREAM.json](engine/UPSTREAM.json).

## Build

Use Node.js 22 to test the Homey runtime with `npm test`. Use Node.js 24 to build the package with the Homey CLI. Run `npm install --ignore-scripts` followed by `npm run build`. The build validates the Homey package at publish level, assembles its manifest and settings screens, and writes a local archive with its SHA-256.

Both Linux engines are built from the same source in `vendor/unframeo`, with CGO disabled. Use Go 1.27.3, run the package tests from that directory and rebuild both architectures with the parameters below.

```sh
cd vendor/unframeo
go test ./cmd/homey-frameo ./internal/config ./internal/frameo ./internal/mdns ./internal/sdg
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -buildvcs=false -ldflags='-s -w' -o ../../app/bin/homey-frameo-linux-arm64 ./cmd/homey-frameo
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -ldflags='-s -w' -o ../../app/bin/homey-frameo-linux-amd64 ./cmd/homey-frameo
```

See the [adapter protocol](engine/PROTOCOL.md), [GPL license](app/LICENSE), [upstream credits](app/NOTICE) and [asset notices](app/ASSET-NOTICES.txt).
