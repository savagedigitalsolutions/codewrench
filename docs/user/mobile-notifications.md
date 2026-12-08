# Mobile Notifications

Open **Home → Notifications** to review thread updates, Director decisions and agent approval requests across your connected environments. Tap a notification to open the work, or choose **Mark Read**. Servers that support the shared inbox sync read status with your other devices.

Sign in to CodeWrench Connect, link your environments, and enable **Device Notifications** in **Settings → Notifications** to receive alerts when an agent finishes, fails, needs approval, or asks for input. Tap a notification to open its thread. Your environment must have agent activity publishing enabled.

Enable **Ongoing Agent Activity** on Android or **Live Activity Updates** on iOS to follow work without opening the app. Finished results remain visible for up to 15 minutes. You can dismiss an Android activity card without disabling alerts; turn off ongoing activity in Settings to stop future cards.

While the phone is connected, new requests and thread updates can appear as in-app banners. The thread you are already viewing stays quiet. Viewing a thread on another device does not silence your phone's alerts.

Android notifications require Android 7.0 or newer and Google Play services. Android 16 and newer can promote ongoing activity to a Live Update, subject to system settings and device support. Other devices show a regular ongoing notification. Android 7's battery-saving modes can delay removal of expired cards.

Notification permission and Android notification channels are controlled in system Settings. For background delivery, use CodeWrench Connect or, on an iPhone build without Connect, pair with a server configured to send Apple push notifications. The mobile app does not need to maintain a connection to your environment. Force-stopping the Android app in system Settings prevents push delivery until you open it again.

## Quiet Hours

Turn on **Quiet hours** in **Settings → Notifications** to keep finished threads silent overnight
(10 PM to 7 AM unless you change the times). Questions, approvals and failures still come through.
The times follow your phone's clock, including when you travel; open the app once in the new time
zone to update it. Quiet hours need a server and CodeWrench Connect relay that know about them;
older ones ignore the setting.

## Muting One Thread

Long-press a thread on Home and choose **Mute Notifications** to stop every alert from that
thread on this phone, questions included. A muted thread shows a crossed-out bell; choose
**Unmute Notifications** to hear from it again. Muting is per phone and needs an updated server
and CodeWrench Connect relay.

## The Number on the App Icon

The app icon shows how many things need you: the same count as **Needs you** at the top of Home
(approvals, questions, failures, sign-ins and the rest), across every connected server. Each alert
sets it, and it drops as you answer things while the app is running. Things you put off with
"Not now" on one phone still count, because the server cannot see that choice. On Android the
number appears only where the launcher shows numbers.
