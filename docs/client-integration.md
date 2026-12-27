# Inside the League and Riot clients

## Switch from the client

Quitting League offers **Switch account** in its own dialog, while the app stays hidden in the notification area. The app sets this up at its first launch, unless you say no, through [Pengu Loader](https://pengu.lol); **Settings › Button inside the client** turns it on or off later.

When another tool keeps the button from loading, the app shows its own **Switch account** right under that dialog instead.

The app brings the Pengu Loader core of [Rose](https://github.com/Alban1911/Rose) and sets it up, after one Windows permission prompt, then reloads the open client unless a match is near.

Like Rose, it is normally on only while the app runs, so a client started without the app is left alone. If the app is stopped abruptly (a crash, Task Manager, a power cut), it stays on until the app is next opened and closed. An existing Pengu Loader or Rose is kept and only gets one more plugin.

With more than six accounts, the list is a wheel that turns without end.

Riot does not approve client mods and [its terms](https://www.riotgames.com/en/terms-of-service) forbid unauthorized ones, so this is at your own risk.

Its switch in Settings turns it off without another prompt, and so does turning off the offer to switch accounts when quitting League. **Remove** uninstalls it; do that before deleting the app.

## Quick login in the Riot Client

Turn it on in **Settings** and League Accounts gets out of sight. Whenever the Riot Client waits for a sign-in, your accounts are on its own screen: click one, and the game starts.

Nothing is installed in the Riot Client: the app closes its window and opens it again with a local debugging port, as it does for its other logins, and adds the list there. That port is open only on your PC, and only until you are signed in.

Riot does not approve changes to its programs and [its terms](https://www.riotgames.com/en/terms-of-service) forbid unauthorized ones, so this is off by default and at your own risk.
