<div align="center">

<img src="./.github/assets/devo-readme-brand.svg" alt="devo" width="360" />

</div>

[![CI](https://img.shields.io/github/actions/workflow/status/7df-lab/devo/ci.yml?branch=main&style=flat-square)](https://github.com/7df-lab/devo/actions)
[![Release](https://img.shields.io/github/v/release/7df-lab/devo?style=flat-square)](https://github.com/7df-lab/devo/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](./LICENSE)

[English](./README.en.md) · [简体中文](./README.md)

# 1. devo — an open-source AI agent

devo is a lightweight, open-source AI agent. It connects to language models through the `OpenAI Chat Completions`, `OpenAI Responses`, `Anthropic Messages`, and `Google Generative AI` APIs.

Python is the only tool the agent calls directly. If you’ve used Jupyter Notebook, the idea will feel familiar.

Each tool call runs like a cell in a Jupyter notebook. All the cells share a Python kernel, so variables, functions, and objects from one call are still available on the next.

## 1.1 A simple example

You don’t need to know Python to see why this matters.

Imagine giving an agent an Excel spreadsheet with 100,000 sales records and asking three questions in a row.

| Your question | A typical agent | devo |
| --- | --- | --- |
| **① What were our total sales this year?** | Opens the spreadsheet, reads all 100,000 rows, and adds up sales. | Opens the spreadsheet, reads all 100,000 rows, and adds up sales. |
| **② How much of that came from overseas markets?** | Reopens the spreadsheet, reads all 100,000 rows, filters for overseas sales, and adds them up. | Filters the data it already has and adds up overseas sales. |
| **The conversation gets long enough that the agent has to compact its history.** | Loses some details from the conversation. | Loses some details from the conversation but keeps both the full dataset and the filtered rows. |
| **③ Which 10 products sold the most units overseas?** | Reopens the spreadsheet, reads all 100,000 rows, filters for overseas sales again, and ranks products by units sold. | Uses the filtered rows to rank products by units sold. |
| **Times the spreadsheet was opened** | 3 | 1 |
| **Total rows read** | 300,000 | 100,000 |
| **Times the overseas filter was applied** | 2 | 1 |

Even if the model forgets part of the conversation, devo keeps the results so the agent can pick up where it left off.

## 1.2 Why Python?

### 1.2.1 Keep work intact through context compaction

In a long session, the agent eventually has to condense the conversation. Some details inevitably get lost.

Compaction leaves the Python kernel untouched. After each compaction, devo tells the model which symbols are still defined so it can find and reuse its variables, functions, and objects.

### 1.2.2 Let the agent extend its own tools

devo exposes basic operations from the agent harness as Python functions. Here are a few examples.

- `list_agents()` lists the current agents.
- `send_message()` sends a message to a specific agent.
- `list_queue()` shows the current message queue.
- `find_history()` searches the conversation history.

The model can combine these functions in Python to broadcast messages, assign tasks, or filter incoming messages. It can then save that logic in new functions for later use.

With devo’s built-in long-term memory, the agent can build on those functions over time and improve its own harness.

### 1.2.3 Put the model’s Python skills to use

Most language models already write Python well. That gives the agent access to a mature ecosystem of third-party libraries.

# 2. Why I built devo

I started working on devo in my spare time in December 2025.
I work at a large company. For security reasons, I have no internet access at work, and the only language models I can use are the ones we host in-house.

I like both Claude Code and Codex, but I ran into a few problems trying to use them at work.

If you work in a similar environment, some of these may sound familiar.

**What a model supports depends on how it’s deployed**

A model advertised with a million-token context window might give you only a few hundred thousand tokens in-house. It depends on the available compute, GPU memory, and how many requests the deployment has to handle at once.

The API can be a sticking point, too. Claude Code uses the Anthropic Messages API and Codex uses the OpenAI Responses API. If our internal service only offers OpenAI Chat Completions, I have to run a separate service to translate between APIs.

I wanted devo to make as few assumptions as possible about the model or where it runs. It supports several APIs and lets you set the context window, output limit, reasoning effort, and input modalities to match your deployment.

**I wanted different models to work together**

Some models I use at work are good at coding and reasoning but only accept text. Others can read images but struggle with reasoning.

If I want an agent to write code from a system architecture diagram, which model should I pick?

I’d like to use both. In devo, agents running different models can work together. One can interpret the diagram and pass its findings to another that writes the code.

**Many of our internal tools are hard for agents to use**

The office automation software, file manager, email platform, and other business systems I use every day have been running reliably since long before large language models came along. I can check my email in a browser with a few clicks. Even that can be tricky for an agent.

These systems often have complex authentication and authorization rules, no public API, and no off-the-shelf MCP server.

devo can read an application’s client-side code, identify the APIs it uses, and write tools to work with them. When there’s no suitable API, devo can automate the browser with Playwright and Chromium.

**Models sometimes refuse legitimate requests**

Language models generally limit what they’ll answer for safety reasons. Sometimes those limits get in the way of everyday work. A model might refuse a cybersecurity task even when the company has authorized a penetration test. This kind of over-refusal makes models less useful in professional settings.

One question I want to explore with devo is how to help models recognize legitimate requests more reliably.

# 3. Using devo

## 3.1 Installation

Prebuilt binaries are available for Linux, Windows, and macOS on AMD64 and AArch64. On other platforms, build devo from source.

### 3.1.1 Online installation

If you can reach GitHub, run the command for your platform in a terminal.

On Linux or macOS, run this in Bash. By default, the installer puts the devo executable and its Python runtime in `~/.devo/bin` for the current user.

```bash
curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh
```

On Windows, run this in PowerShell. The installer uses `%LOCALAPPDATA%\Programs\devo\`, typically `C:\Users\<username>\AppData\Local\Programs\devo\`.

```powershell
irm 'https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1' | iex
```

To choose different directories for the executable and runtimes, set these environment variables before running the installer.

```
export DEVO_INSTALL_DIR="$HOME/apps/devo/bin"
export DEVO_RUNTIME_CACHE="$HOME/apps/devo/runtimes"

curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh
```

```
$env:DEVO_INSTALL_DIR = "D:\devo\bin"
$env:DEVO_RUNTIME_CACHE = "D:\devo\runtimes"

irm https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1 | iex
```

### 3.1.2 Offline installation

If you work offline, you can prepare a complete installation bundle on a machine with internet access, then transfer it to the target machine.

The full bundle includes the following components.

| Component | Description |
| --- | --- |
| devo | Main executable |
| TUI | Terminal user interface |
| ripgrep | Searches file contents |
| Node.js 24 | JavaScript runtime |
| CPython 3.13 | Python runtime |
| npm | Node.js package manager |
| Application dependencies | Other dependencies devo needs to run |

**You don’t need to install Python, pip, Node.js, npm, Rust, or Bun on the target machine first.**

> On Linux, the bundled interpreters still require glibc 2.28 or later.

Choose the bundle that fits your installation.

| Use case | Description |
| --- | --- |
| Full installation | Install or upgrade devo |
| Bundle third-party packages | Include specific Python and Node.js packages in a full bundle |
| Update packages only | Add or update dependencies without transferring the full bundle again |

#### 1. Prepare the offline bundle

On a machine with internet access, open [GitHub Releases](https://github.com/7df-lab/devo/releases) and choose a release that includes `presets.json`. Download the preparation scripts, runtime pack helper, and presets file into the same directory. You can skip `presets.json` for a basic installation or if you only use `--packages`. You don’t need to clone the repository.

New releases publish devo, Node, and Python as separate packs. The preparation script first reuses the installer's `DEVO_RUNTIME_CACHE`, then caches downloaded runtime packs by content hash. When preparing offline bundles for later app versions, unchanged Node and Python packs do not need to be downloaded again. Older releases without a pack index still use the complete archive. The default cache matches the installer: `${XDG_CACHE_HOME:-$HOME/.cache}/devo/runtimes` on Linux/macOS and `%LOCALAPPDATA%\devo\runtimes` on Windows.

The scripts require Python 3.9 or later. The commands below prompt you for the release tag, including the leading `v`. Choose the target machine’s OS and CPU architecture and use a fresh output directory for each bundle. If you’re bundling Python packages, I recommend running the script with CPython 3.13 and pip.

**Linux / macOS**

```bash
mkdir devo-offline-tools && cd devo-offline-tools

printf 'devo release tag (include the leading v) > '
read -r version
for file in prepare_offline.py release_packs.py offline_packages.py presets.json; do
    curl -fLO "https://github.com/7df-lab/devo/releases/download/$version/$file"
done

python3 prepare_offline.py "$version" x86_64-linux-musl devo-offline
```

**Windows (PowerShell)**

```powershell
$version = Read-Host 'devo release tag (include the leading v)'

New-Item -ItemType Directory devo-offline-tools
Set-Location devo-offline-tools

foreach ($file in 'prepare_offline.py', 'release_packs.py', 'offline_packages.py', 'presets.json') {
    Invoke-WebRequest "https://github.com/7df-lab/devo/releases/download/$version/$file" -OutFile $file
}

py -3 .\prepare_offline.py $version x86_64-pc-windows-msvc devo-offline
```

**Command syntax**

```text
python3 prepare_offline.py <version> <target-platform> <output-directory>
```

**Supported targets**

| Operating system | x64 | ARM64 |
| --- | --- | --- |
| Linux | `x86_64-linux-musl` | `aarch64-linux-musl` |
| macOS | `x86_64-apple-darwin` | `aarch64-apple-darwin` |
| Windows | `x86_64-pc-windows-msvc` | `aarch64-pc-windows-msvc` |

The script downloads the full bundle for that release and checks it against the published SHA-256 checksum.

When it finishes, `devo-offline` contains the bundle, the checksum file, and the installer for the target platform.

#### 2. Install or upgrade offline

Copy the entire `devo-offline` directory to the target machine. Open a terminal in that directory and run the command for your platform.

**Linux / macOS**

```bash
sh ./install.sh --offline
```

**Windows (PowerShell)**

```powershell
.\install.ps1 -Offline
```

Check the installed version with this command.

```bash
devo --version
```

The same steps work for offline upgrades.

During an upgrade, the installer shows you the installation, runtime, and package directories and asks you to confirm them. It keeps your existing Python and Node.js packages.

#### 3. Include third-party packages in the bundle

Without internet access, the agent can’t download dependencies with `pip` or `npm`.

You can include those packages when you prepare the offline bundle.

Choose a preset from step 5, such as `--preset office`, or create a `packages.json` file to specify individual packages and versions.

```json
{
  "python": [
    "humanize==4.12.3"
  ],
  "node": [
    "is-number@7.0.0"
  ]
}
```

| Field | Version format | Install location |
| --- | --- | --- |
| `python` | `package==version` | `runtime/python-site` in devo’s private environment |
| `node` | `package@version` | The global package directory in devo’s private Node.js installation |

Pin each package to an exact version.

On the machine with internet access, add `--packages` to the preparation command.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-offline-with-packages --packages packages.json
```

On Windows, replace `python3` with `py -3` and choose the appropriate target platform.

Install or upgrade with the resulting bundle just as you would with a regular offline bundle.

The agent’s Python environment loads the bundled Python packages automatically. Node.js programs the agent starts can also use the bundled Node.js packages.

**Things to keep in mind**

- When bundling third-party packages, use a machine with the same OS and CPU architecture as the target.
- If the bundled Python lacks pip, run the preparation script with a CPython 3.13 installation that includes pip. Try `python3.13` on Linux or macOS, or `py -3.13` on Windows.
- Some packages lack CPython 3.13 wheels or native Node.js 24 modules for certain platforms. If the script can’t find a compatible build, check the package and platform in the error message. Choose a compatible version or a smaller set of presets, then test on the target machine.
- If your existing devo installation uses custom runtimes, set `DEVO_PYTHON` and `DEVO_NODE` on the preparation machine. The script will use those runtimes to install dependencies and record compatibility information.
- Compatibility checks for native Node.js modules use the Node ABI.

#### 4. Add or update third-party packages separately

For an existing installation, you can prepare a package update for the same devo version and platform. The script still downloads and verifies the full archive on the online machine, but you only need to transfer the package update.

**Step 1. Prepare the update on the online machine**

Edit `packages.json` and run the script with `--packages-only`.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-package-update --packages packages.json --packages-only
```

Transfer the resulting `devo-package-update` directory to the target machine and open a terminal there.

> [!NOTE]
> The installer keeps packages outside the update. Packages in the manifest and their transitive dependencies can replace installed versions of the same packages.

**Step 2. Apply the update on the offline machine**

Linux / macOS

```bash
sh ./install.sh --offline-packages .
```

Windows (PowerShell)

```powershell
.\install.ps1 -OfflinePackages $PWD.Path
```

The installer asks you to confirm the installation directory. Before applying the update, it checks the file checksums, devo version, target platform, and runtime compatibility.

#### 5. Use package presets

A missing dependency can bring an offline task to a halt.

For example, the agent might need openpyxl for Excel files, pandas and NumPy for data analysis, or Skyfield and SGP4 to calculate satellite orbits.

You don’t have to know which libraries to install ahead of time.

devo groups packages into presets by task. Pick the ones you need when you prepare the bundle.

Choose one of the examples below. Reuse `$version` from step 1 and specify an output directory that doesn’t exist yet.

For everyday office documents, use the office preset.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office
```

To include data analysis and browser automation as well, combine the three presets.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,data-analysis,browser
```

You can also repeat the flag, as in `--preset office --preset data-analysis --preset browser`.

For telecommunications or aerospace work, use the engineering preset.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset engineering
```

Use the `security` preset for offline analysis of packet captures and logs, digital forensics, or security reports.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-security --preset security
```

Install TShark separately on the target machine, along with the libmagic shared library for its architecture and the corresponding database. You may need to compile `cbor2` on Intel Macs and `yara-python` on Windows ARM64. See [Prepare a security kit](./apps/web/content/docs/get-started/install.mdx#prepare-a-security-kit).

Copy the finished bundle to the target machine and follow the offline installation steps above.

##### Available presets

**Office documents**

| Preset | Use case | Key packages |
| --- | --- | --- |
| `pdf` | Read, create, split, and merge PDFs and extract tables | pypdf, pdfplumber, reportlab, Pillow |
| `word` | Read and write Word documents, fill templates, and generate reports | python-docx, docxtpl |
| `excel` | Process Excel data, formulas, charts, and formatting | openpyxl, XlsxWriter, pandas, xlrd |
| `ppt` | Create and edit PowerPoint slides and work with images | python-pptx, Pillow |
| `office` | Automate everyday office tasks | All office packages listed above |

**Data analysis and automation**

| Preset | Use case | Key packages |
| --- | --- | --- |
| `data-analysis` | Data analysis, scientific computing, statistics, and visualization | numpy, pandas, scipy, matplotlib, seaborn, plotly |
| `browser` | Browser automation, web interaction, and parsing | playwright, beautifulsoup4, lxml |
| `network` | HTTP requests, API calls, and real-time communication | requests, httpx, websockets, pyzmq |

**Telecommunications and aerospace engineering**

| Preset | Use case | Key packages |
| --- | --- | --- |
| `communication` | Digital communications, signal processing, spectrum analysis, and serial communication | numpy, scipy, matplotlib, komm, pyserial |
| `space` | Satellite orbits, pass predictions, coordinate conversions, and astronomical calculations | astropy, skyfield, sgp4 |
| `telemetry` | Decode satellite telemetry, process CCSDS packets, and parse binary protocols | ccsdspy, bitstring, construct, numpy, pandas |
| `simulation` | Mathematical modeling, numerical simulation, and control system analysis | numpy, scipy, sympy, control, matplotlib |
| `engineering` | Telecommunications and aerospace engineering | All engineering packages listed above |

**Software development**

| Preset | Use case | Key packages |
| --- | --- | --- |
| `development` | Software development, automated testing, linting, and system administration | pytest, ruff, GitPython, PyYAML, tomlkit, psutil |
| `node-development` | JavaScript and TypeScript development | typescript, tsx, prettier |
| `node-office` | Generate Excel files and PowerPoint slides with Node.js | exceljs, pptxgenjs |
| `node-browser` | Automate browsers and parse web pages with Node.js | playwright, cheerio |
| `all` | All use cases | All packages from every preset |

**Cybersecurity**

| Preset | Use case | Key packages |
| --- | --- | --- |
| `security` | Network scanning, traffic analysis, penetration testing, digital forensics, and threat detection | python-nmap, scapy, pwntools, impacket, pypykatz, yara-python, and others |

##### Inspect presets

With `presets.json` next to the script, you can list and inspect presets offline. You don’t need a release tag, target platform, or output directory.

```bash
python3 prepare_offline.py --list-presets
```

To see the packages and versions in a particular preset, use `--show-preset`.

```bash
python3 prepare_offline.py --show-preset engineering
```

When you’re ready to build the bundle, specify the version, platform, output directory, and presets.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,engineering
```

##### Combine presets with custom packages

If a preset is missing something you need, add it to `packages.json`.

**Example**

```json
{
  "python": [
    "humanize==4.12.3"
  ],
  "node": [
    "is-number@7.0.0"
  ]
}
```

Pass both `--preset` and `--packages` to the script.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,engineering \
    --packages packages.json
```

devo merges the Python and Node.js package lists separately and removes duplicate versions. If two presets specify conflicting versions, preparation fails. Versions in your custom manifest take precedence over presets, and the script reports each override.

The full archive records the selected presets, direct dependencies, and exact versions of bundled transitive dependencies in `runtime/packages.json`. A package update records them in `packages.json`. Keep the generated bundle if you need to reuse the exact same files.

##### Update packages in an existing installation

When preparing a package update from presets, include any extra dependencies you want to keep.

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-package-update \
    --preset office,data-analysis,space \
    --packages-only
```

Follow the offline package update instructions above to install it.

##### Command-line options

| Option | Description |
| --- | --- |
| `--preset` | Separate presets with commas or repeat the option |
| `--list-presets` | List all available presets |
| `--show-preset` | Show the packages and versions in a preset |
| `--packages` | Add custom packages |
| `--packages-only` | Prepare a package update only |

> [!NOTE]
> - On Windows, you can use `py -3` in place of `python3`.
> - Adjust the release tag and target platform in the examples to match your installation.
> - The script looks for `presets.json` in its own directory.
> - Playwright requires matching browser binaries. Download them separately. Linux may also require additional shared libraries.
> - Make sure the target system has the fonts you need for PDFs and charts. For astronomical calculations, you may also need ephemerides, Earth orientation parameters, and time reference data. Gather these in advance.
> - GitPython requires the Git executable.
> - `ccsdspy==2.1.0` ships only as a source distribution. If you choose `telemetry`, `engineering`, or `all`, allow pip to download build dependencies.
> - On Windows ARM64, Astropy in the `space`, `engineering`, and `all` presets depends on `pyerfa`. There’s no compatible CPython 3.13 wheel for that package, so you may need local build tools.
> - Bundle sizes vary considerably. Choose only the presets you need.

## 3.2 Connect a model

Depending on how you access your model, you can enter an API key or sign in with an existing subscription.

### 3.2.1 Use an API key

devo includes built-in support for popular models from both first-party and third-party providers. All you need is an API key.

If your provider, API proxy, or self-hosted model isn’t on the list, you can add it in the configuration files.

#### Use a built-in provider

1. Open the terminal UI (TUI) and type `/login`.
2. Select your provider and enter your API key.
3. Once you’re signed in, type `/model` and choose a model.

> The `/login` list reflects the sign-in methods available locally and the providers devo knows about. If the model catalog fails to refresh, the selector shows the status at the bottom. Press `Ctrl+R` to try again.

#### Add a custom provider

If your provider doesn’t appear in `/login`, add it manually. This is common with self-hosted models and third-party API gateways.

You can specify the API base URL, protocol, context window, maximum output length, reasoning effort, and input modalities.

The TUI doesn’t yet have controls for adding custom providers or editing model settings. Edit the JSON files directly.

##### 1. Find the configuration files

devo stores model settings and credentials in separate files.

| File | Purpose |
| --- | --- |
| `<DEVO_HOME>/custom-providers.json` | Provider definitions, API protocols, and model settings |
| `<DEVO_HOME>/auth.json` | API keys and other credentials |

The default location of `DEVO_HOME` depends on your operating system.

| Operating system | Default location |
| --- | --- |
| Linux | `~/.devo/` |
| macOS | `~/.devo/` |
| Windows | `%USERPROFILE%\.devo\` |

Create these files if they don’t exist.

##### 2. Connect your first custom model

Suppose you’re running a language model locally and the server gives you these connection details.

| Option | Value |
| --- | --- |
| API base URL | `http://127.0.0.1:8000/v1` |
| API protocol | OpenAI Chat Completions |
| Model ID | `deepseek-flash` |

Add the following to `custom-providers.json`.

```json
{
  "provider": {
    "local": {
      "name": "Local Models",
      "base_url": "http://127.0.0.1:8000/v1",
      "wire_api": "openai_chat_completions",
      "credential": "local",
      "models": {
        "deepseek-flash": {
          "origin": "user",
          "name": "DeepSeek Chat",
          "input_modalities": ["text"]
        }
      }
    }
  }
}
```

In most cases, you only need to adjust a few fields.

| Field | Description |
| --- | --- |
| `local` | An ID you choose for the provider |
| `base_url` | The model server’s API base URL |
| `wire_api` | The protocol the server supports |
| `deepseek-flash` | The model ID the server accepts |
| `name` | The name devo displays |

Save the file and restart devo.

1. Type `/login`, choose the provider you just added, and enter your API key.
2. Type `/model` and select the model.
3. Send a short message to check that the model responds.

If your local OpenAI-compatible server doesn’t require authentication, omit `credential` and skip the API key.

##### 3. Set up your API key

You can enter an API key through `/login` or edit `auth.json` directly.

```json
{
  "local": {
    "type": "api_key",
    "key": "REPLACE_WITH_YOUR_API_KEY"
  }
}
```

The `credential` field in `custom-providers.json` refers to a credential ID in `auth.json`.

In this example, `local` must match in both files.

**custom-providers.json**

```json
{
  "provider": {
    "local": {
      "credential": "local"
    }
  }
}
```

**auth.json**

```json
{
  "local": {
    "type": "api_key",
    "key": "REPLACE_WITH_YOUR_API_KEY"
  }
}
```

These snippets show only how the two files refer to the same credential.

| Field | Description |
| --- | --- |
| `type` | Authentication method. Use `api_key` for API keys |
| `key` | The API key your provider issued |

##### 4. Choose a wire API

devo supports four wire protocols.

| `wire_api` | API protocol | Example request path |
| --- | --- | --- |
| `openai_chat_completions` | OpenAI Chat Completions | `/chat/completions` |
| `openai_responses` | OpenAI Responses | `/responses` |
| `anthropic_messages` | Anthropic Messages | `/messages` |
| `google_generative_ai` | Google Generative AI | `/models/{model}:generateContent` |

**What goes in `base_url`?**

Set `base_url` to the API root URL. devo builds the request path for the selected protocol.

Here’s how that works with OpenAI Chat Completions.

| `base_url` | Resulting request URL |
| --- | --- |
| `http://127.0.0.1:8000` | `http://127.0.0.1:8000/v1/chat/completions` |
| `http://127.0.0.1:8000/v1` | `http://127.0.0.1:8000/v1/chat/completions` |
| `https://gateway.example.com/api/v1` | `https://gateway.example.com/api/v1/chat/completions` |

For OpenAI-compatible APIs, devo appends `/v1` if `base_url` contains only the scheme and host (with an optional port). If you supply a path prefix, devo keeps it.

Leave operation paths such as `/chat/completions`, `/responses`, and `/messages` out of `base_url`.

##### 5. Common connection settings

| Service | `base_url` | `wire_api` | Example model ID |
| --- | --- | --- | --- |
| Local OpenAI-compatible server | `http://127.0.0.1:8000/v1` | `openai_chat_completions` | `deepseek-flash` |
| DeepSeek’s Anthropic-compatible API | `https://api.deepseek.com/anthropic` | `anthropic_messages` | `deepseek-v4-flash` |
| OpenAI Chat Completions gateway | `https://gateway.example.com/v1` | `openai_chat_completions` | `served-model-id` |
| OpenAI Responses gateway | `https://gateway.example.com/v1` | `openai_responses` | `served-model-id` |
| Google Generative AI | `https://generativelanguage.googleapis.com/v1beta` | `google_generative_ai` | `model-id-from-provider` |

The model IDs here are examples. Use the ID your provider gives you.

##### 6. Configure multiple providers and models

You can use several providers at once and configure multiple models for each one.

For example, suppose you have two services.

- A local OpenAI-compatible server hosting both DeepSeek and Qwen
- A remote Anthropic-compatible server

Here’s how to configure both.

```json
{
  "provider": {
    "local": {
      "name": "Local Models",
      "base_url": "http://127.0.0.1:8000/v1",
      "wire_api": "openai_chat_completions",
      "models": {
        "deepseek-chat": {
          "origin": "user",
          "name": "DeepSeek",
          "context_window": 131072,
          "max_tokens": 8192,
          "input_modalities": ["text"]
        },
        "qwen-vl": {
          "origin": "user",
          "name": "Qwen Vision",
          "context_window": 65536,
          "max_tokens": 8192,
          "input_modalities": ["text", "image"]
        }
      }
    },
    "remote": {
      "name": "Remote Models",
      "base_url": "https://gateway.example.com/v1",
      "wire_api": "anthropic_messages",
      "credential": "remote",
      "models": {
        "remote-model-id": {
          "origin": "user",
          "name": "Remote Model",
          "input_modalities": ["text"]
        }
      }
    }
  }
}
```

Each model can have its own context window, output limit, reasoning effort, and input modalities.

---

#### Model settings

An in-house deployment may offer less than the model’s published specifications suggest.

For example, a model advertised with a 1M-token context window might only have 128K tokens available in your deployment.
You can adjust the settings in devo to match what your server actually provides.

All provider and model settings go in `custom-providers.json`.

##### 1. Provider settings

Each provider has its own entry in the `provider` object.

```json
{
  "provider": {
    "my-gateway": {
      "name": "My Gateway",
      "base_url": "https://gateway.example.com/v1",
      "wire_api": "openai_chat_completions",
      "credential": "my-gateway",
      "models": {}
    }
  }
}
```

| Field | Type | Description |
| --- | --- | --- |
| Provider ID | `string` | Key in `provider`, such as `my-gateway`. Use lowercase letters, digits, `-`, and `_`. This ID appears in the model selector |
| `name` | `string` | Optional display name. Defaults to the provider ID |
| `base_url` | `string` | API base URL. Must start with `http://` or `https://` |
| `wire_api` | `string` | One of the wire protocols listed above |
| `credential` | `string` | Optional credential ID from `auth.json` |
| `models` | `object` | Models available from this provider, keyed by model ID |
| `headers` | `object` | Optional HTTP headers for gateway authentication or routing. Names and values must be strings |

Keep provider IDs unique and stable. Reuse a built-in provider’s ID only if you intend to override its template.

If your provider supports standard API key authentication, use `credential` to manage the key.

##### 2. Basic model settings

Each model has its own entry in the `models` object.

```json
{
  "models": {
    "deepseek-chat": {
      "origin": "user",
      "name": "DeepSeek Chat",
      "enabled": true,
      "input_modalities": ["text"]
    }
  }
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| Model ID | `string` | Required | Key in `models`. Must match the ID the server accepts unless you override it with `request_model` |
| `name` | `string` | — | Display name in devo only |
| `origin` | `string` | — | Either `user` or `remote`. Use `user` for models you add manually |
| `wire_api` | `string` | Inherited from provider | One of the four wire protocols listed above |
| `enabled` | `boolean` | `true` | Set to `false` to hide the model from the selector |
| `input_modalities` | `array` | `["text"]` | Accepted inputs. Use `text`, `image`, or both |

##### 3. Context window and output limit

You can set the full context window, the percentage devo can use, and the maximum output length independently.

```json
{
  "context_window": 131072,
  "effective_context_window_percent": 90,
  "max_tokens": 8192
}
```

| Field | Type | Allowed values | Description |
| --- | --- | --- | --- |
| `context_window` | `integer` | Positive integer | Hard limit on context size in tokens |
| `effective_context_window_percent` | `number` | `0` to `100` | Percentage of the context window available to devo. Defaults to `95` |
| `max_tokens` | `integer` | Positive integer | Maximum number of tokens the model can generate per request |

In this example, devo uses 90% of the 131,072-token context window, or about 117,965 tokens.

> Use the limits your server actually supports. Raising these values in devo won’t increase the server’s context window or output limit.

##### 4. Reasoning controls and effort levels

Some models offer no reasoning controls. Others let you switch reasoning on or off, and some let you choose how much effort the model spends on reasoning.

Set `reasoning_capability` to describe the controls your model supports.

| Mode | Meaning |
| --- | --- |
| `unsupported` | No reasoning controls appear. This is the default for new models |
| `toggle` | Switch reasoning `off` or `on` |
| `levels` | Choose from the levels in `reasoning_capability.levels` |

This example lets you turn reasoning off or choose low, medium, or high effort.

```json
{
  "reasoning_capability": {
    "levels": ["off", "low", "medium", "high"]
  },
  "default_reasoning_selection": "medium"
}
```

**Supported effort levels**

| Allowed values | Meaning |
| --- | --- |
| `off` | Disable reasoning. Use only if the model supports turning it off |
| `none` | Send `none` as the effort value to the provider |
| `minimal` | Minimal effort |
| `low` | Low effort |
| `medium` | Medium effort |
| `high` | High effort |
| `xhigh` | Extra high effort |
| `max` | Maximum effort |

`off` turns reasoning off, while `none` is an effort value that devo can send to the provider.

**Related settings**

| Field | Description |
| --- | --- |
| `reasoning_capability` | Reasoning controls the model supports |
| `reasoning_capability.levels` | List of supported effort levels |
| `default_reasoning_selection` | Default selection. Use `off` or `on` in `toggle` mode or any configured level in `levels` mode. Omit to use the model’s default |

Only specify modes and levels supported by both the model and its API.

##### 5. Input modalities

Use `input_modalities` to specify the kinds of input the model accepts.

**Text only**

```json
{
  "input_modalities": ["text"]
}
```

**Text and images**

```json
{
  "input_modalities": ["text", "image"]
}
```

| Allowed values | Meaning |
| --- | --- |
| `text` | Text input |
| `image` | Image input |

Match these settings to the inputs your deployment accepts.

##### 6. Sampling

```json
{
  "temperature": 0.2,
  "top_p": 0.9,
  "top_k": 40
}
```

| Field | Type | Description |
| --- | --- | --- |
| `temperature` | `number` | Controls randomness in the output |
| `top_p` | `number` | Nucleus sampling. Limits candidate tokens by cumulative probability |
| `top_k` | `number` | Limits the number of candidate tokens considered during sampling |

All three settings are optional. Supported parameters and ranges vary by model and API. Omit any parameters your service doesn’t support.

Leaving an optional number unset means devo won’t override it at the model level.

##### 7. Customize requests

Some providers and internal API gateways require extra headers, request parameters, or compatibility settings.

Use the following fields to customize requests.

| Field | Type | Description |
| --- | --- | --- |
| `headers` | `object` | Custom HTTP headers. Names and values must be strings |
| `options` | `object` | Additional options for the provider or protocol adapter |
| `request` | `object` | Extra fields to merge into the request body |

**Example**

```json
{
  "headers": {
    "X-Custom-Header": "example"
  },
  "options": {},
  "request": {
    "thinking": {
      "budget": 4096
    }
  }
}
```

devo merges model and provider `headers`. If both specify the same header, the model’s value wins.

`options` and `request` must be JSON objects. Arrays, strings, and numbers aren’t valid here.

The provider and protocol adapter determine which fields you can use. The `thinking` example just illustrates the JSON structure.

##### 8. Complete example

This example configures an OpenAI Chat Completions gateway with a context window, output limit, sampling parameters, input modalities, and reasoning controls.

**custom-providers.json**

```json
{
  "provider": {
    "my-gateway": {
      "name": "My Gateway",
      "enabled": true,
      "base_url": "https://gateway.example.com/v1",
      "credential": "my-gateway",
      "wire_api": "openai_chat_completions",
      "models": {
        "served-model-id": {
          "origin": "user",
          "name": "Coding Model",
          "enabled": true,
          "context_window": 131072,
          "effective_context_window_percent": 90,
          "max_tokens": 8192,
          "temperature": 0.2,
          "top_p": 0.9,
          "input_modalities": ["text"],
          "reasoning_capability": {
            "levels": ["off", "low", "medium", "high"]
          },
          "default_reasoning_selection": "medium"
        }
      }
    }
  }
}
```

**auth.json**

```json
{
  "my-gateway": {
    "type": "api_key",
    "key": "REPLACE_WITH_YOUR_API_KEY"
  }
}
```

Adjust the example model ID, context window, output limit, sampling parameters, and effort levels to match your deployment.

---

#### Advanced settings

Most installations can use the defaults. These settings are useful if your provider has specific API requirements or you want finer control over how devo works.

<details>
<summary><strong>Advanced provider settings</strong></summary>

Set these fields under `provider.<provider-id>`.

| Field | Type | Values and description |
| --- | --- | --- |
| `description` | `string` | Additional information about the provider |
| `enabled` | `boolean` | Whether to enable the provider (`true` or `false`) |
| `credential` | `string` | Credential ID matching an entry in your user-level `auth.json` |
| `headers` | `object` | Custom HTTP headers with string names and values |
| `request` | `object` | Default request fields for this provider |
| `options` | `object` | Additional protocol adapter or provider options |
| `compat` | `object` | API compatibility metadata |
| `env` | `array` | Environment variable names for integrations. The native runtime doesn’t use this field to read provider API keys |
| `web_search` | `object` | Web search settings |
| `web_fetch` | `object` | Web fetch settings |
| `models` | `object` | Models keyed by model ID |
| `model_overrides` | `object` | Metadata and default parameter overrides for existing models, keyed by model ID |

The provider or protocol adapter defines the fields and values accepted in `request`, `options`, and `compat`.

</details>

<details>
<summary><strong>Advanced model settings</strong></summary>

Set these fields under `provider.<provider-id>.models.<model-id>`.

| Field | Type | Values and description |
| --- | --- | --- |
| `origin` | `string` | `user` or `remote`. Use `user` for models you add and manage yourself |
| `base_url` | `string` | Overrides the provider’s API base URL |
| `request_model` | `string` | Model ID sent to the server when it differs from the local ID |
| `effective_context_window_percent` | `number` | Usable percentage of the context window, from `0` to `100` |
| `reasoning` | `boolean` | Whether the model supports reasoning controls (`true` or `false`) |
| `default_reasoning_effort` | `string` | Default effort level. Choose `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `thinking_level_map` | `object` | Maps effort levels to provider-specific values |
| `reasoning_implementation` | `object` | Legacy reasoning settings. Supports `disabled`, `request_parameter`, and `model_variant`. Prefer `variants` for new configurations |
| `base_instructions` | `string` | Overrides the model’s base instructions |
| `channel` | `string` | Provider-specific channel parameter |
| `truncation_policy` | `object` | How to truncate content, defined by `mode` and `limit` |
| `supports_image_detail_original` | `boolean` | Indicates whether the model supports the original image detail option. This setting can’t add that capability |
| `web_search` | `object` | Model-specific web search settings |
| `web_fetch` | `object` | Model-specific web fetch settings |
| `priority` | `integer` | Priority for automatic default model selection. Higher numbers take precedence |
| `family` | `string` | Model family |
| `release_date` | `string` | Model release date |
| `status` | `string` | Model status |
| `capabilities` | `object` | Model capability metadata |
| `cost` | `object` | Model cost metadata |
| `metadata` | `object` | Other model metadata |
| `variants` | `object` | Named variants of the same model |
| `default_variant` | `string` | Default variant. Must match a key in `variants` |

`capabilities`, `cost`, and `metadata` describe the model. Setting these fields can’t add features the server lacks.

</details>

<details>
<summary><strong>Custom reasoning parameters and effort mappings</strong></summary>

Providers encode reasoning effort in different ways.

For high effort, one provider might accept `high` while another requires a different parameter name or even a different model ID.

In devo, you can specify a request model ID and extra JSON body fields for each reasoning option.

You can configure the following options.

- `off`
- `on`
- Any enabled effort level

Each option can override either of these settings.

| Setting | Description |
| --- | --- |
| Request Model ID | Model ID to send for this option |
| Request Body | Extra JSON fields to include in the request body for this option |

Without an override, devo uses the wire protocol’s default encoding.

**Map effort levels**

Use `thinking_level_map` to map each level to a provider-specific string or `null`.

| Level | Mapped value type |
| --- | --- |
| `off` | `string` or `null` |
| `minimal` | `string` or `null` |
| `low` | `string` or `null` |
| `medium` | `string` or `null` |
| `high` | `string` or `null` |
| `xhigh` | `string` or `null` |
| `max` | `string` or `null` |

**Example**

```json
{
  "thinking_level_map": {
    "off": null,
    "minimal": null,
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": null,
    "max": null
  }
}
```

A value of `null` means the model doesn’t support that level.

Older configurations support three values for `reasoning_implementation`.

- `disabled`
- `request_parameter`
- `model_variant`

For new configurations, use named model variants (`variants`).

</details>

<details>
<summary><strong>Model variants</strong></summary>

Sometimes you need different request parameters, model IDs, or headers for the same model.

Give each combination a name in `variants` and select the default with `default_variant`.

Each variant supports the following fields.

| Field | Type | Description |
| --- | --- | --- |
| `label` | `string` | Display name |
| `disabled` | `boolean` | Whether to disable this variant. Defaults to `false` |
| `request_model` | `string` | Model ID to send for this variant |
| `request` | `object` | Additional request body fields |
| `options` | `object` | Additional adapter options |
| `headers` | `object` | HTTP headers for this variant. Names and values must be strings |

This example defines two ways to call the same model.

```json
{
  "variants": {
    "standard": {
      "label": "Standard",
      "request_model": "model-standard"
    },
    "advanced": {
      "label": "Advanced",
      "request_model": "model-advanced",
      "request": {
        "temperature": 0.3
      }
    }
  },
  "default_variant": "standard"
}
```

`default_variant` must match a name defined in `variants`.

</details>

<details>
<summary><strong>Web search</strong></summary>

You can set `web_search` for a provider or an individual model.

| Field | Values and description |
| --- | --- |
| `mode` | `disabled`, `provider`, `local` |
| `local_provider` | Selected local search provider |
| `local_providers` | Settings for multiple local search providers |

**Search modes**

| Mode | Description |
| --- | --- |
| `disabled` | Turn off web search |
| `provider` | Use the model provider’s search tool |
| `local` | Use a locally configured search service |

Local search providers support the following settings.

| Option | Type | Description |
| --- | --- | --- |
| `kind` | `string` | `exa`, `tavily` |
| Credential ID | `string` | Reference to a credential in the user’s credential store |
| `base_url` | `string` | Search service API base URL |
| `max_results` | `integer` | Maximum number of results. Must be a positive integer |

This example turns off web search.

```json
{
  "web_search": {
    "mode": "disabled"
  }
}
```

</details>

<details>
<summary><strong>Web fetch</strong></summary>

You can set `web_fetch` for a provider or an individual model.

| Field | Values and description |
| --- | --- |
| `mode` | `disabled`, `provider`, `mcp`, `local` |
| `mcp_provider` | `tavily`, `deepseek`, `serper`, `exa` |

**Fetch modes**

| Mode | Description |
| --- | --- |
| `disabled` | Turn off web fetching |
| `provider` | Use the model provider’s fetch tool |
| `mcp` | Fetch pages through an MCP service |
| `local` | Fetch pages locally |

**Example**

```json
{
  "web_fetch": {
    "mode": "mcp",
    "mcp_provider": "tavily"
  }
}
```

</details>

<details>
<summary><strong>Truncation policy</strong></summary>

Use `truncation_policy` to specify how to measure content and where to cut it off.

| Field | Type | Values and description |
| --- | --- | --- |
| `mode` | `string` | `bytes`, `tokens` |
| `limit` | `integer` | Truncation limit. Must be a positive integer |

This example sets a limit in tokens.

```json
{
  "truncation_policy": {
    "mode": "tokens",
    "limit": 10000
  }
}
```

</details>

> `request`, `options`, `compat`, `capabilities`, `cost`, and `metadata` are JSON objects. Your provider or protocol adapter defines the fields each accepts.
>
> For `options`, extra request bodies, and reasoning options, supply a JSON object such as `{}` or `{"thinking":{"budget":4096}}`. Arrays, strings, and numbers aren’t valid on their own.

---

#### Test your model configuration

Restart devo, type `/model`, select the model you configured, and send a short message.

### 3.2.2 Sign in with a subscription

If you already subscribe to ChatGPT, Anthropic, or Grok, you can use that subscription in devo without paying separately for model access. Usage in devo counts toward your subscription limits.

## 3.3 Getting started in the terminal

### 3.3.1 Start a conversation

Open a terminal in your project directory and run the following command.

```bash
devo
```

The first time you open a project, devo asks whether you trust the directory. If you do, use **↑/↓** to select **Yes, I trust this folder** and press **Enter**.

> Only trust projects you’re familiar with. Project settings can launch local tools.

If you haven’t set up a model yet, see section 3.2.

Try asking devo a question like this one.

> Walk me through this project. Where’s the main entry point, and how do I run the tests? Don’t change any files yet.

Press **Enter** to send the message. Replies, tool calls, and approval requests appear above the editor.

### 3.3.2 Common commands

Type `/` in the editor to browse all available commands.

| Command | Action |
| --- | --- |
| `/login` | Sign in to a model provider |
| `/model` | Choose or switch models |
| `/effort` | Adjust reasoning effort if the model supports it |
| `/compact` | Compact the conversation history |
| `/tree` | Branch from an earlier message |
| `/resume` | Open a previous session for inspection without starting queued work |
| `/recover` | Try the unfinished turn first, then process eligible messages in order. Takes no arguments or attachments |
| `/schedules` | View scheduled tasks |
| `/hotkeys` | List keyboard shortcuts |
| `/quit` | Quit devo |

Stop interrupts the current turn and pauses the inbox. Waiting messages and recoverable work survive restart. If the turn cannot resume, `/recover` can still run safe queued work. When devo accepts a new ordinary message, it abandons the previous recovery opportunity, appends the message and starts at the front of the queue. Duplicate or failed submissions, edits and background notifications leave a paused inbox paused. Switching sessions or disconnecting leaves a live turn running on the server.

You can tell devo what to keep when it compacts the conversation.

```text
/compact Keep the technical decisions we made, why the tests failed, and what’s left to do.
```

If you know the session ID, you can resume it directly from your terminal.

```bash
devo resume <session-id>
```

### 3.3.3 Keyboard shortcuts

**Conversations and tasks**

| Shortcut | Action |
| --- | --- |
| **Enter** | Send a message. If the agent is busy, it picks up your instructions at the next opportunity |
| **Alt+Enter** | Queue a message for the end of the current turn |
| **Alt+↑** | Select a queued message |
| **Alt+Enter** with a message selected | Change how the queued message is delivered |
| **Esc** with a message selected | Return to your draft |
| **Esc** | Stop the current turn |
| **Esc Esc** | Open the conversation tree when the agent is idle and the editor is empty |
| **Ctrl+O** | Cycle through `Collapsed`, `Details`, and `Expanded` |

> Stopping a task or switching branches leaves completed file edits in place. Changing the display mode has no effect on context usage.

**Sessions**

With the editor empty, press **←** to open the Agents view.

| Shortcut | Action |
| --- | --- |
| **↑ / ↓** | Select a session |
| **Enter / →** | Open the session |
| **←** | Go up one level |
| **Ctrl+N** | Start a new session |
| **Ctrl+R** | Rename the selected session |

**Background activity**

Press **Alt+A** to move to the activity area below the editor.

| Item | Action |
| --- | --- |
| `subagents` | Check subagent progress and read their conversations |
| `scheduled` | View scheduled tasks, their status, and next run times |
| `shells` | See which background commands are running and how many are active |

Use **↑/↓** or **Tab** to select an item. Press **Enter** to open it or **Esc** to go back.

## 3.4 Frequently asked questions

### 3.4.1 How do I set up and manage MCP servers?

devo uses the Model Context Protocol (MCP) to connect to external tools and services. It supports `stdio`, `http`, and `sse` transports.

**Configuration scope**

You can configure MCP servers globally or for a single project.

| Option | Scope | Configuration file |
| --- | --- | --- |
| `--global` | All projects (default) | `<DEVO_HOME>/config.toml` |
| `--local` | Current project only | `.devo/config.toml` |

If a project and a global configuration define the same server ID, the project setting takes precedence. Remove the project entry to use the global one again.

**Add an MCP server**

This command adds an HTTP server to the current project.

```bash
devo mcp add --local docs --transport http http://localhost:8080/mcp
```

This one adds a global stdio server that runs in Docker.

```bash
devo mcp add time -- docker run -i --rm mcp/time
```

Before running the Docker example, install Docker and pull the image.

For stdio servers, put devo options before `--` and the server command and its arguments after it.

**Common commands**

| Command | Action |
| --- | --- |
| `devo mcp list` | List global MCP servers |
| `devo mcp list --global` | List global MCP servers |
| `devo mcp list --local` | List the current project’s MCP servers |
| `devo mcp enable docs --local` | Enable a server |
| `devo mcp disable docs --local` | Disable a server |
| `devo mcp remove docs --local` | Remove a server |
| `devo mcp --help` | Show help |

**Options**

| Option | Applies to | Description |
| --- | --- | --- |
| `--global` | All | Use global settings |
| `--local` | All | Use project settings |
| `--transport` | All | Choose `stdio`, `http`, or `sse` |
| `--env KEY=VALUE` | stdio | Set an environment variable |
| `--cwd` | stdio | Set the working directory |
| `--header KEY=VALUE` | HTTP, SSE | Set an HTTP request header |

devo saves the configuration as soon as you add a server. To use a project server, start a new devo session in the same project directory.

> devo stores environment variables and HTTP headers in plain text. Keep configuration files containing credentials out of Git.

### 3.4.2 How do I create and manage skills?

A skill bundles a workflow, domain knowledge, scripts, and other resources the agent can reuse across sessions.

**Create a skill**

Suppose you want devo to check your changes for missing tests. Create a directory called `review` and add a `SKILL.md` file.

```text
review/
└── SKILL.md
```

Put the following in `SKILL.md`.

```markdown
---
name: review
description: Check local changes for missing tests.
---

Read the diff and identify any untested behavior. Include file names and line numbers.
```

**Install the skill**

```bash
devo skill add --local ./review
```

devo copies the entire skill directory, including its resources, to the installation location for the selected scope.

| Option | Scope | Install location |
| --- | --- | --- |
| `--global` | All projects (default) | `<DEVO_HOME>/skills/` |
| `--local` | Current project only | `.devo/skills/` |

**Use the skill**

Start a new TUI session and list the available skills.

```text
/skills
```

You can also invoke a skill by name.

```text
/skill:review Check my changes
```

**Common commands**

| Command | Action |
| --- | --- |
| `devo skill add ./review` | Install a skill globally |
| `devo skill add --local ./review` | Install a skill for this project |
| `devo skill list --global` | List global skills |
| `devo skill list --local` | List skills in the current project |
| `devo skill enable --local review` | Enable a skill |
| `devo skill disable --local review` | Disable a skill |
| `devo skill remove --local review` | Remove a skill and its installed resources |
| `devo skill --help` | Show help |

Use the names shown by `list` when managing skills.

> Since devo installs a copy, keep the original directory for future edits. Only install skills from sources you trust.

### 3.4.3 Can I use my existing Node.js or Python installation?

Not yet. devo currently uses its own copies of Node.js and Python.

### 3.4.4 How do I configure web search and web fetching?

Model providers often host their own tools for searching the web and fetching pages. Each provider has its own way of calling them. Some models, especially self-hosted ones, offer neither tool.

I wanted people to be able to choose their search service independently of their model.

That’s why devo supports [Exa](https://exa.ai/) and [Tavily](https://tavily.com/) directly and includes a separate tool for fetching pages.

You can configure the two tools independently.

| Mode | Web search (`web_search`) | Web fetch (`web_fetch`) |
| --- | --- | --- |
| `provider` | Provider’s search tool (default) | Provider’s fetch tool |
| `local` | devo calls Exa or Tavily | devo fetches pages locally (default) |
| `mcp` | — | Fetch pages through an MCP service |
| `disabled` | Off | Off |

#### Set up a third-party search service

This example uses Tavily for search and lets devo fetch pages locally.

Add the following to `<DEVO_HOME>/config.toml`.

```toml
[tools.web_search]
mode = "local"
local_provider = "tavily"

[tools.web_search.local_providers.tavily]
kind = "tavily"
credential = "tavily"
max_results = 5

[tools.web_fetch]
mode = "local"
```

Add the matching API key to `<DEVO_HOME>/auth.json`.

```json
{
  "tavily": {
    "type": "api_key",
    "key": "YOUR_TAVILY_API_KEY"
  }
}
```

| Option | Description |
| --- | --- |
| `local_provider` | ID of the active search service |
| `kind` | Search service type, either `exa` or `tavily` |
| `credential` | Credential ID in `auth.json` |
| `max_results` | Maximum results per search |
| `base_url` | Optional custom service URL. Defaults to the official endpoint |
| `mcp_provider` | MCP fetch service. Choose `tavily`, `deepseek`, `serper`, or `exa` |

#### Set up an MCP service to fetch pages

Choose a service in `<DEVO_HOME>/config.toml`.

```toml
[tools.web_fetch]
mode = "mcp"
mcp_provider = "tavily"
```

Each built-in MCP service reads its own API key from `<DEVO_HOME>/auth.json`. The credential ID must match the selected `mcp_provider` exactly.

| Service | `mcp_provider` and credential ID |
| --- | --- |
| Tavily | `tavily` |
| DeepSeek | `deepseek` |
| Serper | `serper` |
| Exa | `exa` |

For Tavily, add this entry to `auth.json`.

```json
{
  "tavily": {
    "type": "api_key",
    "key": "YOUR_TAVILY_API_KEY"
  }
}
```

The `mcp_provider` setting tells devo which built-in MCP service to start. At startup, that service looks up the matching credential in `auth.json` and uses the API key for its requests. You only need credentials for the service you use. To switch services, change `mcp_provider` and add the key under the new ID.

For example, to use Exa, replace `tavily` with `exa` in the settings above and supply your Exa API key.

> In `local` mode, devo runs the tool on your machine. Third-party search services still require internet access.

#### Override settings for a provider or model

You can also configure both tools for a specific provider or model in `custom-providers.json`.

```json
{
  "web_search": {
    "mode": "local",
    "local_provider": "tavily"
  },
  "web_fetch": {
    "mode": "local"
  }
}
```

Add these fields to the corresponding provider or model object.

The order of precedence is **model > provider > global > defaults**, with model settings taking priority.

### 3.4.5 What if I find a bug?

devo is a personal project, and it’s still early days. There are bound to be bugs.

I hope you enjoy using devo. If a bug gets in your way, I’m sorry for the trouble. If you have a moment, please [open an issue on GitHub](https://github.com/7df-lab/devo/issues) and tell me what happened. It helps me figure out what to fix.

I’d also welcome help developing and maintaining devo. If you have an idea for making it more reliable or easier to use, or you just want to talk about devo, feel free to open an issue or email me directly.

Email: wangtsiao@gmail.com

### 3.4.6 How do I remove devo completely?

The built-in uninstaller can remove everything or keep selected user data.

**Back up anything you want to keep before uninstalling.** By default, `devo uninstall` removes the following items.

- The CLI, TUI, and private runtimes
- Your settings, saved credentials, and custom skills
- Session history, exported files, and Git worktrees managed by devo
- Logs and caches

> If you have multiple versions of devo installed, they may share user data and runtimes.

**Run the uninstaller**

1. Close all devo sessions. If you started the background daemon, run `devo daemon stop` first.
2. Open a terminal and run the following command.

```bash
devo uninstall
```

3. Review the files and directories marked for removal. Type `y` to confirm or press **Enter** to cancel.

**Options**

| Option | Action |
| --- | --- |
| `--keep-config` | Keep settings, credentials, and custom content |
| `--keep-history` | Keep session history and exports |
| `--keep-runtimes` | Keep cached runtimes so you won’t have to download and install them again |
| `--yes` | Skip confirmation for unattended removal |
| `--help` | Show help for the uninstall command |

You can combine these options. For example, if you plan to reinstall devo and want to keep your settings and conversations, run the following command.

```bash
devo uninstall --keep-config --keep-history
```

**Check the installation path**

If you have multiple copies of devo, use these commands before and after uninstalling to see which executable your shell finds.

| Operating system | Command |
| --- | --- |
| Linux / macOS | `command -v devo` |
| Windows (PowerShell) | `(Get-Command devo).Source` |

**Things to keep in mind**

- If you set `DEVO_HOME` or `DEVO_RUNTIME_CACHE`, keep those variables set to the same values when uninstalling.
- If your version lacks `devo uninstall`, first upgrade to a version that supports it.
- After uninstalling, reopen your terminal and check for other copies of devo or PATH entries you added manually.
- You may need to remove offline bundles, extra downloads, and project `.devo` directories yourself. Check them for files you want to keep first.
- Before using `--yes`, double-check the installation path and make sure you have a backup.

# 4. Use cases

## 4.1 Writing a CLI for a legacy corporate email system

## 4.2 Getting two different language models to work together

## 4.3 Doing in-depth research with an internal file management system

## 4.4 Generating a test report from a template

# 5. Roadmap

When I started building devo in December 2025, I wanted to learn how AI agents like Claude Code and Codex worked.

As I learned more, I started trying out ideas of my own. What if Python were the agent’s only tool? What if the agent could call the same basic functions its harness uses? Would that help it work more effectively? Somewhere along the way, devo went from a learning project to a tool I use every day.

I started showing devo to my coworkers, too. When someone was interested, I’d help them get it running and see what they used it for.

Watching them work gave me plenty of ideas. Each person had a different mix of operating systems, network restrictions, model APIs, and tasks. That changed how I thought about what makes an agent useful.

Which operations should the harness expose to the model? Can the model write code to combine them and extend what it can do? How should we think about and measure over-refusal in professional work?

Those experiences and questions are shaping what I plan to work on next.

| Area | Plans |
| --- | --- |
| Ease of use | Simplify installation, upgrades, and model setup. Improve the desktop app |
| Offline deployment | Improve offline package management, environment diagnostics, and presets for different kinds of work |
| Programmable agent harness | Refine the operations available through the harness and expose more of them as Python functions, including session forking and history management |
| Over-refusal | Help rewrite the agent’s trajectory after a refusal to reduce cases where safety checks block legitimate work |
