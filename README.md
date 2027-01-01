# Titanium

Run AI models on your own computer. Find a model on Hugging Face, download it, and chat with it in your browser. Nothing you write leaves the machine, unless you connect it to a shared address (see below).

## Start

### Windows

1. Install [Node.js](https://nodejs.org) 24 or newer.
2. Open PowerShell from the Start menu and run these one at a time, in this order. Go to your own folder:

   ```powershell
   cd ~
   ```

3. Download Titanium:

   ```powershell
   curl.exe -L -o titanium.zip https://github.com/CitlerX/titanium/archive/refs/heads/main.zip
   ```

4. Unpack it:

   ```powershell
   C:\Windows\System32\tar.exe -xf titanium.zip
   ```

5. Go into the new folder:

   ```powershell
   cd ~\titanium-main
   ```

6. Start it:

   ```powershell
   node server.js
   ```

Titanium runs until you close that window. Next time, only steps 5 and 6 are needed. `Cannot find module ... server.js` means that step 5 was left out.

#### Update

Open a new PowerShell window and run this one line, then reload the page in your browser:

```powershell
cd ~; curl.exe -fL -o titanium.zip https://github.com/CitlerX/titanium/archive/refs/heads/main.zip; if ($?) { C:\Windows\System32\tar.exe -xf titanium.zip; cd ~\titanium-main; node server.js }
```

The new Titanium stops the one that is still running on port 3000, and an answer or download in progress there stops too. If another program uses the port, that program is left alone. Do not delete `titanium-main` first: your accounts, chats and models are in its `data` folder. If you unpacked it somewhere else before, such as Downloads, move that `titanium-main` to your own folder first.

### macOS and Linux

Install Node.js 24 or newer, then:

```
git clone https://github.com/CitlerX/titanium.git
cd titanium
node server.js
```

To update, open the `titanium` folder in a terminal, then run `git pull` and `node server.js`.

#### As a program on a Mac

Run this once in the `titanium` folder. It makes `Titanium.app` there, which you can drag to the Dock:

```
bash mac/build.sh
```

The app starts the server and opens Titanium in your browser. Click it in the Dock to open the page again. Quit stops the server it started. Run the line again if you move the folder. The app works only on the Mac where it was made.

What is different on a Mac:

- Models run on the graphics of Apple silicon. For a Mac with an Intel processor, build llama.cpp and set `LLAMA_SERVER`.
- Speech to text needs Whisper from [Homebrew](https://brew.sh). Run `brew install whisper-cpp`, then install it under Settings, Audio, which downloads the model.
- The model runs commands in zsh, and you are asked before every one of them. Deleted files go to the Trash. macOS may also ask whether Titanium may open folders such as Documents.
- The tools for the screen, mouse and keyboard need Windows.

### First use

Open http://localhost:3000 and create the first account, which becomes the admin. On the Models page, install the engine ([llama.cpp](https://github.com/ggml-org/llama.cpp), about 30 MB), then download a model.

Ready-made engines exist for Windows and Linux (x64 and ARM, using Vulkan for NVIDIA, AMD and Intel graphics) and for Macs with Apple silicon. On other machines, build llama.cpp and set `LLAMA_SERVER`.

## Accounts

The admin installs the engine and downloads, deletes and unloads models. Everyone else can chat, once the admin has turned on **May use this computer** for them under Settings, Users. Each person sees only their own chats. Only the admin can add people, under Settings, Users, unless new accounts are allowed under Authentication. The admin can set a new password for someone who forgot theirs, but nobody can do that for the admin. If you are locked out yourself, open a terminal in the Titanium folder on the computer it runs on and write your own email here. It prints a new password:

```
node lib/reset-password.js you@example.com
```

Titanium only accepts connections from the computer it runs on, and through Tailscale if you turn on phone access.

## Use it from your phone

Install [Tailscale](https://tailscale.com/download) on the computer and the phone, and sign in to the same account on both. Then choose Phone access in the menu under your name and turn it on. You get an https address that works at home and away, but only on devices in your Tailscale network. The computer must be on and awake.

To sign in without the Tailscale app, press Open to the internet on the same page. Anyone can then reach the sign-in page, and the address can be found in public certificate lists, so give every account a long password that is used nowhere else. From the internet, ten wrong passwords block that email for 15 minutes, and new accounts cannot be created.

## Share one address

One Titanium can be the hub: the address that everybody opens. Each person signs in there and uses their own computer. Turn on phone access on the hub first, because the other computers need its https address.

1. The hub's admin adds each person under Settings, Users. Leave "May use this computer" off, and that person can use only computers they connect themselves. Turn it on to let them chat with the models on the hub too.
2. On their own computer the person starts Titanium. If it is new there, they choose “I already have an account on another computer” and enter the shared address, their email and their password. The same account is then the admin there.
3. If Titanium is already set up there, they sign in as its admin, open Settings, Computers and enter the same things. A code from Settings, Computers at the shared address, which works once for 10 minutes, can be used in place of the password.

At the shared address they then choose between their computers. On the computer itself, “My other computers” in the same list goes there. Each computer keeps its own copy of the password, so a password changed in one place is not changed in the other.

That computer calls out to the hub, so it needs no open port. If the address is only for your Tailscale network, it does need Tailscale. Models and chats stay on it. With more than one computer, you choose which to use. The hub and the computer you use must both be on and awake.

Everything you write and every answer passes through the hub, and its owner could read it. Connect only to a hub whose owner you trust. The hub cannot change accounts, passwords or settings on your computer. It can use, download and delete models there, and read, add and delete the chats of the account that made the connection.

## Let the model use Chrome on one of your computers

The model can run on one computer and use Chrome on another, so the web pages do not take memory from the model.

1. On the computer with Chrome, open Settings, Computers and turn on “Let models use Chrome on this computer”.
2. Press the computer button beside the message field. Choose where the model runs, and where it may use Chrome.

It is a separate Chrome window with its own profile in `data/chrome`, without your sign-ins, bookmarks and history. The model opens pages and tabs, clicks and types without asking. A model that can see can also get a picture of the page. It cannot type into password fields, download files, or open pages on your own network. Chrome closes after ten minutes without use. Keep the page with the chat open while the model works: it carries the steps between the two computers.

A web page can try to trick a model into clicking something or sending text from your chat and files to a stranger. Press Stop if it does something you did not ask for, and leave Computer tools off when you do not need them together with Chrome. You need a model that can use tools, and very small ones often fail.

## Questions from the model

A model that can use tools may ask you something before it answers, when your message can mean several things or a choice is yours. It asks up to four questions at a time. Pick an answer, write your own, or press Skip to let it choose. Your answers stay in the chat. This works in every chat, also on your phone. A model that runs from the disk only asks when Computer tools are on, because reading about the tool makes it slower.

## Let the model use your computer

The screen button next to the microphone lets the model work with files, web pages, programs, the mouse and the keyboard, and make new tools for itself. It asks before it makes, moves or deletes files, before each use of a tool it made itself for changing files, and before commands that are not known to leave files alone. It also asks before it changes Titanium's own program or a script, and on a Mac any hidden file or program. Everything else happens without asking, also changes inside other text files, clicks and typing. It asks before it drags something in a file window, because that moves files. A click or typed text can delete files in another program, and Titanium cannot tell. Read a command or a new tool before you allow it: it runs with all your rights.

- Plugins in the menu shows everything a model can do, whether it asks first, and a switch for each part. A switch applies to the whole computer: to every chat, helper and scheduled task.
- Only the admin can use this, on the computer itself or over your own Tailscale network. It is off on the public address and through a shared link.
- It can find and search files, read, change, move and delete them, look at pictures and the screen, use the mouse, keyboard and clipboard, run PowerShell or Terminal commands, show a plan, find things in your own earlier chats, and remember facts for later chats. You can remove those facts under Settings, Personalization. If a tool is missing, it can write one.
- It can show a page it made in the chat, such as a chart, a drawing, a small app or a game, and pictures, sound, videos and text files from this computer. A page is shut in: it cannot reach Titanium, your files, your network or the internet. A page you save to a file is an ordinary web page: it loads nothing from other addresses, but its links work. A page stays with its chat. A file has to be shown again after Titanium has been restarted.
- It cannot open Titanium's own data, folders on other computers, or web pages on your home network, and it cannot type in a terminal window.
- It can search the web without Chrome, but the search engine often wants proof that a person is searching. Choose a computer for Chrome too, and it can search there.
- It reads Word, Excel, PowerPoint, PDF and notebook files, and makes the first four, without Office installed. It cannot read scanned or protected PDFs. A PDF it makes has only the letters of Western Europe, and formulas in a new Excel file get their results when you open it in Excel.
- Deleted files go to the recycle bin, or the Trash on a Mac. The previous version of a changed file is kept in `data/undo` for 30 days, and the model can put it back. New tools are in `data/tools`.
- It can start commands that go on in the background, up to 5 at a time. They stop when Titanium stops, or when you ask the model to stop them. Pressing Stop does not stop them.
- The screen, mouse and keyboard tools need Windows. The model gets the buttons, fields and text of the window in front from Windows itself, and picks a number instead of guessing a place. In windows that do not tell what is in them, such as most games, it has to go by the picture, which needs an Ollama model that can see and is less exact.

### Helpers and scheduled tasks

- For work that needs much reading, the model can give up to 4 jobs to helpers. A helper is a separate conversation with the same model that can only read, and returns only its answer. Helpers that work at the same time share the context length.
- Ask for a job at a set time, such as “every weekday at 8, tell me what is new in my Downloads folder”. It can run once, every 15 minutes or more, every day, or Monday to Friday. You confirm the plan once, and see it under Settings, Scheduled tasks, where you can run, pause and delete it.
- Tasks run only while Titanium is running, one at a time, and wait until nobody uses a model. If the computer was off, a missed task runs once afterwards. Nobody is there to say yes, so everything that needs permission is refused. It can still change text inside files. A task does not use Chrome, the mouse or the keyboard. Each run is a chat of its own. For tasks that repeat every few minutes, the older chats go to the archive.
- To leave room in the context, the model sees only the names of seldom used tools, and opens them when it needs them.

### Connectors

Settings, Connectors adds tools from programs and addresses that speak MCP (Model Context Protocol), like the connectors in Claude. Fill in the form, or paste the `{"mcpServers": {...}}` text from the maker. They work in chats where computer tools are on.

- A program runs on your computer with all your rights, and Titanium cannot limit it. Add only what you trust. It starts when the model needs it, and stops after ten minutes without use and when Titanium stops.
- A tool that says it only reads is used without asking. Every other one asks each time.
- An address can get a secret header, such as an API key. Servers where you must sign in on a web page (OAuth), and the older SSE kind, do not work.
- Keys are kept in Titanium's database, so they are also in a backup. They are never shown again.

### Skills

A skill is a set of instructions for one kind of job, such as how you want your weekly report. Add them under Settings, Skills, or ask the model to save one; it asks you first. When computer tools are on, the model sees the name and description of each skill and reads the rest when a job fits. Each is a folder in `data/skills` with a `SKILL.md`, the same as Claude uses, so you can also copy one there. Read a skill from someone else first: the model does what it says.

### Ask about a code project

With [Graphify](https://github.com/Graphify-Labs/graphify) the model can look things up in a project instead of reading every file. It runs on your computer and keeps its map in Titanium's data folder. Install it once with Python 3, in the Titanium folder, and restart Titanium:

```
python -m venv data/graphify
data/graphify/Scripts/python -m pip install graphifyy
```

On macOS and Linux the second line starts with `data/graphify/bin/python`. Then turn on computer tools and give the model the full path of the project.

## Send pictures

Press the picture button beside the message field, paste a picture, or drag it into the chat. Up to 4 fit in a message. They are made smaller in the browser and saved with the chat. Models from Ollama and Hugging Face can see them if they were made for it; Titanium downloads the extra file (`mmproj`) together with the model. A model that you downloaded before this was added must be deleted and downloaded again. Models that run from the disk through colibrì cannot see pictures.

## See how busy your computer is

The admin can open Hardware in the menu. The panel stays open while you chat, and shows the graphics card, its memory, the processor, the memory and the disk. It counts all programs, not only Titanium. The graphics card is shown for NVIDIA cards.

## Make pictures and videos

Open Best for this computer in the menu. It lists the models that make pictures and videos, with their size and licence, and recommends one from the memory of your graphics card. The admin downloads the ones they want. They run with [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp), which comes along with the first one. Linux also needs the `unzip` program.

| Model | Makes | Download | Licence |
|---|---|---|---|
| Qwen-Image-2.1 Turbo | Pictures | 13.4 GB | Research use only |
| FLUX.3 Klein | Pictures | 9.0 GB | Non-commercial, with exceptions |
| Z-Image-Turbo | Pictures | 9.4 GB | Apache 2.0 |
| LTX-2.5 | Videos of 5 seconds with sound | 31.8 GB | LTX community licence |
| FastWan 2.2 | Videos of 5 seconds without sound | 12.9 GB | Apache 2.0 |

Read the licence before you use a model for work. Then choose Make pictures or Make videos in the model menu, describe what you want and pick a shape. Click a picture to save it. Everything happens on the computer that runs Titanium. While it draws, the chat models leave the graphics card.

## Your library

Your library in the menu shows every picture, video and page that models made for you, the newest first, also from archived chats. Save one, open it large, or go to the chat it came from. Something leaves the library when you delete its chat. Things from before this page was added carry the date of the last question in their chat.

## Find the best model for your computer

Titanium gives every model you have the same task, and measures how long it takes and how much graphics memory it uses. For chat models it measures how many tokens a second they write. The results are on the page Best for this computer.

- New models are tried when nobody has asked anything for two minutes and the graphics card is free. A question stops the test, and it starts again later. The admin can turn this off on the page, or press Try.
- A computer cannot measure beauty. Until you choose, the recommendation follows public rankings from December 2026 and leaves out what is slow on your computer. Compare the pictures and videos on the page, without names, and choose the one you like best. That one is then recommended.
- For chat it recommends the biggest model that writes at least 10 tokens a second. Bigger is usually cleverer, but not always.

## Projects

A project (Projects in the menu, still a beta) holds chats that belong together, and has instructions the model follows in every one of them. Start a chat there with **New chat in this project**, or move a chat into a project or out of it under Chat controls, beside the message field. The name of the project stands above the message field. If you delete a project, its chats stay as ordinary chats. Through a shared address you can read and use the projects of a computer, but make, change and delete them only on the computer itself.

## Several chats in tabs

Press **+** at the top to open another chat in a new tab. A chat you click in the list opens in the tab you are looking at, and hold **Ctrl** to give it its own tab. Answers go on in the other tabs, up to 4 at a time, and a dot shows which tabs are working, have a new answer, or need you. The tabs are still there after a reload, but a reload stops answers that are being written.

- Tabs that use the same model can answer at the same time. With different models, one may wait for the other.
- Search in the menu, or **Ctrl + K**, finds the chats that have all your words in the title or in one message, archived ones too. Enter opens the first one.
- There is one Chrome, so tabs take turns with it. The screen, mouse and keyboard are also shared: let only one tab at a time work with them.

## Long chats

A model can only read a limited amount at a time (Settings, context length). When a chat gets close to that, the model writes a summary of the older messages and works from that and the newest ones. You still see the whole chat. Models that run from the disk are too slow to write a summary, so they only leave the oldest messages out.

## Speak your message

Press the microphone beside the message field, speak, and press it again. The first time, the admin installs [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and a speech model under Settings, Audio (583 MB). The sound is turned into text on the computer that runs Titanium and is not saved. The language follows the country the computer is set to, and you can change it on the same page.

## Load a model before you write

Write `/preload` in the message field to load the chosen model into memory, so the first answer comes sooner. `/preload qwen` finds a model by a part of its name and chooses it. A new model takes the place of the one before, and it leaves memory again after the time under Settings, Keep in memory.

## Models bigger than memory

[colibrì](https://github.com/JustVugg/colibri) by Vincenzo Fornaro runs mixture-of-experts models of hundreds of billions of parameters by reading most of the model from the disk while it writes. Expect a few tokens a second at best. A fast NVMe drive helps most.

1. Install Python 3.
2. Unpack `colibri-v2.4.0-windows-x86_64.zip`, or the file for your system, from [the release](https://github.com/JustVugg/colibri/releases/tag/v2.4.0) into `data/colibri/v2.4.0`. With an NVIDIA card, unpack the `-cuda` file over it.
3. Restart Titanium. Models that are too big for memory, such as GLM-5.3-Flash, now say that they run from the disk.

Titanium picks colibrì by itself for these models and llama.cpp for all others. With colibrì, Auto means no thinking, Top K, Min P and Repeat penalty have no effect, and the other penalties are refused.

## Models from Ollama

If you already use Ollama, press Load models from Ollama on the Models page. Titanium passes the chat on to Ollama, so nothing is copied, and the context length from Settings applies. The address can be changed under Settings, Connections. Low, Medium and High use the model's own thinking levels if Ollama reports them. For other models, Low and Medium stop the reasoning after 512 and 2048 tokens.

## Use it from other programs

Titanium speaks the OpenAI format at `http://localhost:3000/v1`. Create an API key in Settings.

```
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer ti-..." \
  -H "Content-Type: application/json" \
  -d '{"model": "Qwen/Qwen3-0.6B-GGUF:Q8_0", "messages": [{"role": "user", "content": "Hello"}]}'
```

`GET /v1/models` lists the names you can use.

## Put a backup back

Settings, Database makes a backup of all accounts, chats and settings. To use one:

1. Stop Titanium.
2. Open the `data` folder inside the Titanium folder. Move `titanium.db`, `titanium.db-wal` and `titanium.db-shm` to another place. The last two are not always there.
3. Copy the backup into `data` and name it `titanium.db`.
4. Start Titanium.

## Settings

Under the message field you choose how much the model thinks: Off, Low, Medium, High, or Auto, which leaves it to the model. Models with their own levels get those. For other models, Low stops the reasoning after 512 tokens and Medium after 2048. The controls button beside it sets the system prompt, temperature and similar for that chat.

The rest is under Settings in the menu under your name.

Set these as environment variables.

| Name | Meaning | Default |
| --- | --- | --- |
| `PORT` | Port to listen on | `3000` |
| `TITANIUM_DATA` | Where models, accounts and chats are stored | `data` |
| `HF_TOKEN` | Hugging Face token, for models that need approval | none |
| `TAILSCALE` | Path to the `tailscale` program, if it is not found | none |
| `COLIBRI` | Folder with your own copy of colibrì | `data/colibri/v2.4.0` |
| `PYTHON` | Python program that starts colibrì | `python` |
| `WHISPER_CLI` | Path to your own `whisper-cli` | none |
| `LLAMA_SERVER` | Path to your own `llama-server` | none |

One model is in memory at a time.

## Develop

`npm test` runs the tests. They use no network and no real model. On GitHub they also run on a Mac. The server is `main.js` and `lib/`, started by `server.js`; the interface is plain HTML, CSS and JavaScript in `public/`, with no build step.

MIT licensed.
