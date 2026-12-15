# FileWatch

A sidebar panel of the files recently created or changed in your vault, including changes made by tools outside Obsidian, like Claude running in your terminal.

![FileWatch sidebar panel showing NEW/MOD badges and YOU/EXT source labels](assets/filewatch.png)

- **See what changed:** every created or modified file, newest first, marked **NEW** or **MOD**.
- **See who changed it:** **YOU** for changes made while you're in Obsidian, **EXT** for changes from other tools, scripts or sync.
- **Open it in one click:** click a file to open it. Cmd/Ctrl-click or middle-click opens it in a new tab, add Alt for a split, and Alt+Shift for a new window.
- **Link updates grouped:** when you move a file and Obsidian updates links in other notes, those edits collapse into one **LNK** row you can expand.
- **Dots in the Files panel:** optionally mark changed files and their folders with a colored dot that clears when you open the file.

## Install

In Obsidian, open **Settings → Community plugins → Browse**, search for **FileWatch**, then install and enable it.

To install it by hand, download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/pauldenni/filewatch/releases/latest), put them in your vault's `.obsidian/plugins/filewatch/` folder, and enable FileWatch under **Settings → Community plugins**.

## Use it

Click the FileWatch icon (a file with a clock) in the ribbon to open the panel. While you're looking at something else, the panel's tab shows how many changes have arrived and flashes briefly with each one. The clear button at the top empties the list. The list is kept when you restart Obsidian, unless you turn that off.

## How it tells your changes from others

Obsidian reports every change the same way, wherever it came from, so FileWatch goes by whether Obsidian has focus. A change made while Obsidian is the active window, or within a couple of seconds of switching away, counts as yours. One made while Obsidian has been in the background longer counts as external. So when Claude edits files while you're in your terminal, they show as **EXT**, and a note you save yourself shows as **YOU**.

It's a good guess, not a certainty: a tool that writes a file just after you switch away from Obsidian may be counted as you. You can change that grace period in settings. Any file you've opened since Obsidian started also counts as yours, so another tool's edits to a note you've had open show as **YOU**.

![Files changed by another tool appear in the FileWatch panel as EXT rows, with dots in the Files panel](assets/filewatch-demo.gif)

## Settings

- **Track changes from:** all changes, only external ones, or only your own.
- **Max entries**, **show timestamps** and **persist history across restarts**.
- **Highlight tab on change:** flash the tab when something changes.
- **Remote detection window:** how long after Obsidian loses focus changes still count as yours.
- **Hide link-update groups** and **link-update window:** whether link updates after a move show at all, and how long after a move they're grouped.
- **Show dots in Files panel** (off by default).
- **Excluded folders:** choose any number of folders FileWatch should ignore, along with their subfolders. Excluding a folder also removes its changes from the list. A folder stays excluded if you rename or move it.
- **Appearance:** show or hide the NEW/MOD and YOU/EXT badges, rename the YOU and EXT labels, pick their colors and set the dot size.

## License

MIT. See [LICENSE](LICENSE).
