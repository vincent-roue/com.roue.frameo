Send photos directly from Homey Pro to your Frameo frames.

Add a frame with its friend code or scan its QR code on your phone. Manual entry is always available. Pairing sends no photo and requires no test image. Choose sending, viewing with gallery and widgets, or photo management. On the frame, open Settings → My friends, select the exact sender name chosen for Homey and allow viewing. Management and deletion also require permission to manage photos. No notification on the frame is needed.

Open Send in the app settings. Choose a frame or group and check the recipients. Select up to 24 photos per batch from your phone or computer, or use a photo URL. Add a caption if you wish. For local photos, tap the subject to keep it in focus when filling the screen. Keep the page open while the files transfer to Homey.

Each local file can be up to 8 MiB. Use JPEG or PNG. On devices that can decode HEIC or HEIF, the app converts these files locally to JPEG with a maximum long edge of 3,200 pixels before upload. If conversion fails, export a JPEG first. Video sending is unavailable.

In Groups, create, rename and delete destinations. Give each group a distinct name. A frame may belong to several groups. You can save an empty group and add frames before sending. The recipient list is fixed when sending starts.

Deferred delivery is enabled by default for manual sends and Flows. To turn it off for a manual batch, clear “Send when the frame comes back online”. Homey only retries when the connection failed before sending the photo. Check the frame before repeating a send with an uncertain result.

By default, Homey retries every 2 hours (120 minutes) per frame. In the frame’s advanced settings, set “Retry interval” to any whole number from 1 to 1,440 minutes. A detected recovery can bring the next attempt forward. Automatic frame checks follow a separate schedule.

Homey temporarily holds up to 4 waiting photos within a total limit of 16 MiB. Several destinations for the same photo share one copy. Waiting expires 48 hours after the job was created. Restarting or updating cancels unsaved requests. For manual batches you can opt into encrypted storage under “If the app restarts” where available. Check Activity for confirmation. Only deliveries known not to have started can resume. Homey deletes temporary files when processing ends.

Each Flow send card sends one JPEG or PNG from a URL or image tag to a frame or group. It waits up to 25 seconds for a receipt. Delivery can continue after that. Check Activity before sending again.

Activity shows the result for each photo and frame, the next attempt and the expiry time. “Received” confirms the frame acknowledged the photo. The frame does not confirm display. “Cancel this photo” cancels just that photo for one destination. “Retry waiting photos for the frame” applies to all photos waiting for that frame. The journal keeps up to 50 jobs and excludes photos, URLs and captions.

Mark groups as favourites in Groups to find them in Send. Check the recipient list and size before sending. If the batch exceeds the waiting space, you can send the first photos and keep the remainder selected. Removing the last photo clears the recipient and caption. Use a label in device settings for identically named frames.

In Activity, search the first eight characters of a reference. Cancellations have their own Flow trigger. Avoid triggering a retry directly from a count change. To confirm delivery, check the result for each frame in Activity, even if the pending count is zero.

Create a Flow for notifications. “The frame becomes unreachable” triggers after two failed connection checks. Use “The number of pending photos changes”, the “There are pending photos” condition and the “Retry pending photos now” action to manage each frame. “A photo batch finishes” reports the destination, number of photos and counts of successful, failed, cancelled and uncertain deliveries. One photo sent to four frames produces four delivery results.

The device page shows Photos, Videos, Total media, Included in slideshow, Hidden media and Pending photos. It also shows Latest media received, Last communication, status and frame information. “Retry now” schedules another attempt for waiting photos on that frame.

“Send photos and browse only” enables the gallery, inventory and widgets with the frame’s viewing permission. In Gallery, filter and sort media, browse previews and compare inventories. IDs belong to individual frames. Equal totals cannot establish that the frames contain identical photos. The gallery shows available captions and one still image of up to 512 KiB for each video you open.

With “Send and manage photos” and both permissions on the frame, you can hide photos from the slideshow and show them again. To delete a photo permanently, check the selected frame and the loaded preview before final confirmation. Refresh and check before repeating an uncertain change.

Open a photo thumbnail and choose “Display on frame”. For a Flow, save a name for the photo in Gallery and select that name in the “Display a saved photo” card for the same frame. The frame must grant photo management. Homey keeps the name and photo reference. The frame does not confirm display.

The counts reflect the last successful inventory. Photos and Videos count their respective types. Total media also includes greetings and unknown types. Visible and hidden items are both included in these counts. Included in slideshow and Hidden media divide all media types by their visibility. Inventory checks read only IDs, types, visibility and dates, without downloading files. They require gallery access and permission to view photos. In send-only mode or without that permission, an unavailable count does not mean zero.

Latest media received shows the newest receipt date reported by the frame for media still present in the current inventory. It is separate from the check time and can move backwards after deletion. An empty inventory shows No media. If none of the media have a usable receipt date, the field shows Not reported. Inventory information is unavailable without the required access.

Last communication shows the time of the most recent successful check, inventory or confirmed send. A failed operation does not replace this time. In Homey’s native device settings, use the status indicator setting to choose Photos, Videos, Total media, Included in slideshow or Hidden media for the device tile. This integration does not provide the frame’s used or free storage space.

Each frame is checked automatically every 30 minutes by default. In its advanced settings, disable automatic checks or choose an interval from 1 to 1,440 minutes. The “Refresh frame information” Flow action starts a check on demand. The “A new media item was detected” Flow card provides the ID, type (photo, video, greeting or unknown) and the receipt date reported by the frame, if known. It identifies new IDs between successful inventories. The first inventory establishes a baseline and triggers nothing. Detection takes place during a check. It does not identify who sent the media. The Flow “The frame is reachable again” triggers at the first successful check after two connection failures. The first successful check establishes the baseline.

The inventory check time (detected_at) is separate from the frame’s receipt date (received_at). Changing the visibility of known media does not make it new media. Media added and removed between two checks cannot be detected. Each check triggers at most 100 Flow events. The new_count field gives the full number of new IDs and events_truncated indicates whether some Flow detections were omitted. Counts still cover the entire successful inventory.

The widgets Frameo photo — Compact, Frameo photo — Square and Frameo photo — Large portrait offer three heights. Homey controls width. Add another variant to change height. Change photo picks a random preview from the slideshow. Automatic changes are off by default, initially every 5 minutes, adjustable from 1 to 1,440 minutes. They pause while hidden and after errors. The protocol does not identify the photo currently displayed on the frame.

The engine runs on Homey systems using Linux ARM64 or AMD64 (reported as x64 by Node.js), with Homey software 12.9.0 or later. Real-frame testing covers Homey Pro (2023) with a Pexar frame. Homey Pro mini, Homey Pro (2026) and Homey Self-Hosted Server remain untested with a real frame. Pairing and remote connections use Frameo’s infrastructure. No album is copied to Homey. The shared widget cache is limited to 8 MiB, with at most one preview per frame. Gallery loads at most two previews at once and retains at most 8 MiB and 8 megapixels. These are not total browser or app RAM limits. Previews are released when leaving Gallery. Ordinary sending requires no Frameo+ account login. Viewing and management use the rights granted to this Homey connection on the frame.

In Activity, generate a diagnostic report, review the preview, then download or copy it. The report separates the current error from the last successful check and shows the next scheduled check when available. It includes versions, permissions, pending counts and sampled duration and memory measurements. It excludes photos, frame names, network addresses, private keys and pairing codes. You decide whether to share it.

Independent community app, not affiliated with Frameo ApS. Includes unframeo under GPL-3.0-or-later, revision 149f60b5ac7702f2cbb0761185b0d49a7431bf3f, with corresponding source and licences.

If the friend code was accepted but the connection is still pending, keep the setup window open. Check the same frame up to twice within five minutes without a new code. Sending alone requires no viewing or management rights.

If pairing fails, open the app settings, select Activity and export the diagnostic report before restarting. You can do this even if no device was created. Review the report before sharing it privately.

A Flow action stops waiting after 25 seconds. An offline frame may still receive the photo within 48 hours. Check Activity before resending, especially if a Flow already handles errors.
