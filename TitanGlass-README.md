# TitanGlass

One setup for Windows that installs two programs and what they need:

- **[Titanium](https://github.com/CitlerX/titanium)**: AI models on your own computer, and widgets on the desktop.
- **[Liquidfy](https://liquidfy.net)**: a glass look for Windows, with a dock and a menu bar.
- **.NET 10 Desktop Runtime** from Microsoft, which Liquidfy needs. It is skipped if you already have .NET 10.

## Install

You need 64-bit Windows and an internet connection. Liquidfy is made for Windows 11.

1. Download [TitanGlass.setup.exe](https://github.com/CitlerX/titanium/releases/latest/download/TitanGlass.setup.exe).
2. Open it and press **Install**. If Titanium is open, it is closed, and answers and downloads in progress stop.
3. If .NET is missing, Windows asks for permission to install it. Choose **Yes**.
4. Liquidfy opens its own window at the end. Read its user agreement and choose whether to install it.

The setup is not signed, so Windows SmartScreen can show a warning. The SHA-256 of each file is on the [release page](https://github.com/CitlerX/titanium/releases/latest).

Open Titanium from the desktop or the Start menu. The first account you create becomes the admin.

## What it downloads

| Part | From | Goes in |
|---|---|---|
| .NET 10 Desktop Runtime | Microsoft | `C:\Program Files\dotnet` |
| Titanium | The newest release on GitHub | `%LOCALAPPDATA%\Programs\Titanium` |
| Liquidfy | liquidfy.net | `%LOCALAPPDATA%\Programs\Liquidfy` |

Everything is downloaded before anything is installed. If Titanium is already installed in another folder, it is updated there and keeps its data.

The models you download in Titanium are large and go in its folder. To choose another folder, install Titanium first with [Titanium-Setup.exe](https://github.com/CitlerX/titanium/releases/latest/download/Titanium-Setup.exe).

## If something goes wrong

- **A download fails**: check the internet connection and press **Try again**.
- **.NET was not installed**: press **Try again** and choose **Yes** when Windows asks.
- **Titanium shows no window**: install [Microsoft Edge WebView2](https://developer.microsoft.com/microsoft-edge/webview2/). Windows 11 already has it.

## Uninstall

Open Settings, Apps, Installed apps in Windows. Titanium and Liquidfy are listed separately.

- Titanium asks whether to delete your accounts, chats, widgets and models too.
- Liquidfy puts your normal taskbar, wallpaper and colours back, and deletes its own settings.

.NET stays, because other programs can use it.

## Licences

Titanium has its own licence, in [LICENSE](LICENSE). Liquidfy belongs to its makers and follows [their terms](https://liquidfy.net/terms). It is not part of TitanGlass, which only downloads it from their website.
