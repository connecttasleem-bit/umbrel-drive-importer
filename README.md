# Drive Importer for umbrelOS

A home-screen app that finds apps on external drives and connects them in place, without copying their data. It can also move an installed app between the external and internal drives, put newly installed apps on a drive you choose, and back up your file sharing settings.

This is an unofficial community app. It is not made or reviewed by Umbrel.

## Install

1. In Umbrel, open the App Store, then the menu at the top right, and choose **Community App Stores**.
2. Add `https://github.com/connecttasleem-bit/umbrel-drive-importer.git`
3. Open the Drive Importer store and install Drive Importer.

## Use

1. Open Drive Importer and sign in with your Umbrel password. It is kept only long enough to sign in. The session lives in memory and ends after 30 idle minutes, unless you choose a default drive (see below).
2. Check the list. Genuine-looking apps are already ticked.
3. Select **Connect**.

Umbrel downloads each app's program to its internal disk. The app's data stays on the drive.

## Move an app

Under **Move apps between drives**, choose where the app should go. The app stops, its data moves, and it starts again.

umbrelOS does the move. It copies the data, switches the app over, and only then removes the old copy, so the data exists in one place afterwards. A move is not a backup. Keep Umbrel on and the drive plugged in until it finishes.

umbrelOS refuses to move an app onto the empty data folder left on the internal drive by an install. The importer puts that unused folder in the Trash first.

## Choose where new apps go

Under **Default location for new apps**, choose a drive and select **Save**. Apps you install from the App Store afterwards move to that drive by themselves.

umbrelOS has no setting for this and always installs to the internal drive. Drive Importer notices each new app, waits 2 minutes after it has started so its first setup can finish, and then uses the umbrelOS mover. The app restarts once. Wait for the move before you put a lot of data into a new app.

- Apps that were already installed stay where they are, and an app you move by hand is not moved again.
- Apps that umbrelOS cannot run from a drive stay on the internal drive.
- If the drive already has a folder with the app's name, nothing is moved or overwritten.
- If the drive is unplugged, the app moves when it is back.

To keep working after a restart, Drive Importer stays signed in while a default drive is set. It saves its Umbrel session, never your password, in `data/session.json`, readable only by the app and by umbrelOS itself, and left out of Umbrel backups. That session has the same access as your Umbrel login. Signing out or choosing **Internal drive** deletes it. After signing out, new apps wait on the internal drive until you sign in again.

## Back up file sharing settings

Under **File sharing settings**, choose **Back up** to save the list of folders you share on your network from Files. It holds folder paths only, not the files in them.

The backup goes to `Drive Importer Backups` on the external drive unless you select **Change folder**. You can save on an external drive, on a connected network device or in Home, and make a new folder there. Home is on the internal drive, so a backup there is lost if you erase that drive.

- Backups in the standard folder and in the folder you used last are listed for you. For any other folder, for example after a reinstall, select **Find a backup**.
- You can also save the sharing password. It is encrypted with a passphrase you choose (scrypt and AES-256-GCM). Without the passphrase it cannot be recovered.
- Restoring adds the folders you tick and never stops sharing anything. Folders that no longer exist are skipped.
- Not included: shares that belong to other Umbrel users, folders shared with other Umbrel users, and connections from Umbrel to other network devices.

## How it works

Before installing an app, it writes `/Apps/<id>/settings.yml` with the app's folder on the drive. umbrelOS 2.0.1 keeps that file during install, so the app starts on the existing data. This is not a documented umbrelOS feature, so test it again after major umbrelOS updates.

## Resource use

Without a default drive, Drive Importer does nothing in the background. With one, it keeps a single open connection on which umbrelOS reports app changes. It asks umbrelOS for nothing until an app changes, apart from one check an hour. Open pages pause while their tab is hidden. Memory is limited to 160 MB and normal use is far lower.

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
