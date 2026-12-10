# MP3 Review

Quick keep/delete review of bought music files.

- `mac/` – Mac app (Electron). Build: `cd mac && npm i && npx electron-builder --mac zip --arm64 --publish never`.
- `android-app/` – Android app (Capacitor). The web UI is in `android-app/www/`, the native parts (folder listing, tags, Android bin, keep-playing service) are in `android-app/android/app/src/main/java/com/haer/mp3review/`. GitHub Actions builds the APK on every push (see the Actions tab, artifact `mp3-review-apk`).

## Android: how it works
- Needs "All files access" (asked on first start) to list `Internal storage/Music` and move files to the bin.
- Pick a folder; the app lists only that folder. Subfolders such as CD1/CD2 show as separate discs, played one after the other.
- After the last track it opens the next folder A–Z after 3 seconds (tap Stop to cancel).
- Marks and the bin queue are saved on the phone, across folders and restarts. "Move N to bin" sends them to Android's bin (Android asks to confirm; files stay there about 30 days).
