# Drive Importer for umbrelOS

A home-screen app that finds apps on external drives and connects them in place, without copying their data. It can also move an installed app between the external and internal drives.

This is an unofficial community app. It is not made or reviewed by Umbrel.

## Install

1. In Umbrel, open the App Store, then the menu at the top right, and choose **Community App Stores**.
2. Add `https://github.com/connecttasleem-bit/umbrel-drive-importer.git`
3. Open the Drive Importer store and install Drive Importer.

## Use

1. Open Drive Importer and sign in with your Umbrel password. It is kept only long enough to sign in. The session lives in memory and ends after 30 idle minutes.
2. Check the list. Genuine-looking apps are already ticked.
3. Select **Connect**.

Umbrel downloads each app's program to its internal disk. The app's data stays on the drive.

## Move an app

Under **Move apps between drives**, choose where the app should go. The app stops, its data moves, and it starts again.

umbrelOS does the move. It copies the data, switches the app over, and only then removes the old copy, so the data exists in one place afterwards. A move is not a backup. Keep Umbrel on and the drive plugged in until it finishes.

umbrelOS refuses to move an app onto the empty data folder left on the internal drive by an install. The importer puts that unused folder in the Trash first.

## How it works

Before installing an app, it writes `/Apps/<id>/settings.yml` with the app's folder on the drive. umbrelOS 2.0.1 keeps that file during install, so the app starts on the existing data. This is not a documented umbrelOS feature, so test it again after major umbrelOS updates.

## Limits

- **Uninstalling a connected app deletes its data on the drive.** umbrelOS does this, not the importer.
- A move to the internal drive needs room for the app plus 5 GB. Free space on external drives cannot be checked in advance. If one fills up, umbrelOS cancels the move and keeps the original.
- Only ext4 drives, and only apps umbrelOS can run from a drive (280 when this was built).
- Settings umbrelOS kept on an old internal disk, such as custom environment variables, are not on the drive and cannot be recovered.
- A newer app version may upgrade its data the first time it starts.
- Restart Umbrel once after connecting. Until then, Files does not protect the connected folders.

## Develop

- Test: `node --test test/*.test.mjs`
- Refresh the supported app list: `node tools/update-known-apps.mjs <umbrel-apps checkout>`
- To release a change, raise `version` in `drive-importer/umbrel-app.yml`.

umbrelOS installs apps from a git repository, with this folder as its root. App code is in `hooks/` because umbrelOS copies that folder during app updates.
