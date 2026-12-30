<div align="center">

<img src="./.github/assets/devo-readme-brand.svg" alt="Devo" width="360" />

</div>

[![CI](https://img.shields.io/github/actions/workflow/status/7df-lab/devo/ci.yml?branch=main&style=flat-square)](https://github.com/7df-lab/devo/actions)
[![Release](https://img.shields.io/github/v/release/7df-lab/devo?style=flat-square)](https://github.com/7df-lab/devo/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](./LICENSE)

[English](./README.en.md) · [简体中文](./README.md)

# 1. devo — 开源的 AI Agent

devo 是一个轻量级、开源的 AI Agent，支持多种接口方式接入各种大语言模型。目前支持 `OpenAI Chat Completions` / `Responses` / `Anthropic Messages` / `Google Generative AI`。

与许多 AI Agent 不同，devo 只有一个工具 —— Python。 如果你用过 Jupyter Notebook，那么你应该很容易理解 devo 的工作方式。

在 devo 中，Agent 的每次工具调用都相当于在 Jupyter Notebook 中执行一个 Python Cell。不同的 Cell 共享同一个 Python Kernel，这意味着 Agent 可以在多次工具调用之间共享变量、函数、对象。

## 1.1 简单的例子

即使你不了解 Python，也可以通过下面这个例子理解 devo 的设计。

假设你给 AI 一份包含 10 万条销售记录的 Excel 表格，然后连续问了三个问题。

| 用户提问 | 普通 Agent | devo |
| --- | --- | --- |
| **① 今年的销售总额是多少？** | 打开表格，读取 10 万条记录，计算销售总额。 | 打开表格，读取 10 万条记录，计算销售总额。 |
| **② 其中，海外市场的销售额是多少？** | 重新打开表格，读取 10 万条记录，筛选海外市场的数据，计算销售额。 | 直接从已读取的数据中筛选海外市场的数据，计算销售额。 |
| **此时，由于对话过长，Agent 对历史上下文进行了压缩。** | 部分历史对话细节丢失。 | 部分历史对话细节丢失，但之前读取和筛选的数据依然保留。 |
| **③ 海外市场销量最高的 10 款产品是什么？** | 再次打开表格，读取 10 万条记录，重新筛选海外市场的数据，按产品统计销量并排序。 | 直接使用之前筛选好的海外市场数据，按产品统计销量并排序。 |
| **打开表格** | 3 次 | 1 次 |
| **累计读取数据** | 30 万条 | 10 万条 |
| **筛选海外市场数据** | 2 次 | 1 次 |

即使 AI 忘记了部分对话，devo 依然可以保留之前的工作成果，在此基础上继续工作。

## 1.2 为什么这样设计？

### 1.2.1 减少上下文压缩带来的信息损失

当 Agent 长时间运行时，要压缩历史上下文，难免丢失部分信息。

在 devo 中，上下文压缩不影响 Python Kernel 的状态。每次压缩后，devo 向模型提示 Kernel 中已有的符号（Symbols），让模型能够重新访问之前的变量、函数和对象。

### 1.2.2. 让 Agent 的能力可以被编程 —— 进而自我改进

devo 把 Harness 的原子能力以 Python 函数的形式开放给模型，例如：

- `list_agents()`：列出当前的 Agent。
- `send_message()`：向指定的 Agent 发送消息。
- `list_queue()`：查看当前的消息队列。
- `find_history()`: 搜索历史记录内容。

基于这些原子能力，模型可以通过编写 Python 代码，自行实现消息广播、任务分发、消息过滤等更复杂的协作逻辑，封装成新的函数供后续复用。

结合 devo 内置的长期记忆功能，让它可以在长期使用的过程中扩展自己的 Harness 能力，实现自我改进。

### 1.2.3. 充分利用大语言模型已有能力

Python 是大语言模型普遍擅长的语言，有丰富的第三方库和成熟的生态系统。Agent 可以直接利用这些资源解决问题。

# 2. 我为什么要开发 devo

2025 年 12 月，我开始利用业余时间开发 devo。
我在一家大型企业工作。出于安全方面的考虑，我的工作环境无法访问互联网，只能使用公司内部私有化部署的大语言模型。

Claude Code 很好，Codex 也很棒。但当我尝试在自己的工作环境中使用这些 Agent 时，仍然遇到了不少问题。

如果你也在类似的环境中工作，下面这些问题或许并不陌生。

**模型标称能力与实际可用能力不一致**

一个标称支持 1M 上下文长度的模型，在企业内部私有化部署时，受算力、显存和并发需求等因素影响，实际提供的上下文长度可能只有几百 K。

模型的接入方式也未必符合 Agent 的预期。例如，Claude Code 用 Anthropic Messages API，Codex 用 OpenAI Responses API，而企业内部部署的模型可能只提供 OpenAI Chat Completions API。这种情况下，我还要额外部署一个协议转换服务，才能将它们连接起来。

我希望 devo 尽可能少地对模型及其部署环境作出假设。为此，devo 支持多种接口，允许用户根据实际部署情况，自定义上下文长度、最大输出长度、推理强度（Reasoning Effort）、支持的输入模态等参数。

**希望多个不同的模型能够协同工作**

在我的工作环境中，有些模型擅长编程和推理，却只支持文本输入。另一些模型的推理能力相对有限，但能理解图片。

假设我想要 Agent 根据一张系统架构图编写代码，应该选择哪一个模型？

我希望两个都用。 在 devo 中，用不同模型的 Agent 可以相互协作。例如，一个 Agent 负责理解架构图，另一个 Agent 根据前者提供的信息完成代码编写。

**大量已有的企业软件无法直接被 Agent 使用**

我每天都在用的 OA 系统、文件管理系统、邮件平台和各种内部业务系统。这些系统已经稳定运行了很多年，远早于大语言模型的出现。对我来说，在浏览器中看邮件，只需要点击几下鼠标。但对 Agent 来说，即使是这样简单的操作也不容易完成。

这些系统经常有复杂的身份认证和鉴权机制，既没有提供开放的 API，也没有现成的 MCP Server。

为此，devo 可以分析已有系统的前端（客户端）代码，识别可用的 API，并自行编写适配这些系统的工具。对于缺少合适 API 的系统，devo 还可以通过 Playwright 和 Chromium 实现浏览器自动化。

**模型的过度拒答**

出于安全原因，现代大语言模型通常限制回答特定问题，但有时也会阻碍正常的工作。比如企业中已授权的渗透测试，模型拒绝做网络安全任务。这种过度拒答已经成为影响大语言模型在专业领域可用性的实际问题。

如何减少模型对正常专业任务的误判，也是我希望在 devo 中探索的问题之一。

# 3. 如何使用 Devo

## 3.1 安装

在 amd64 aarch64 架构的处理器上，devo 对 linux、windows、macOS 提供即用的可执行程序，对不在这列表上的计算机，需要自己编译。

### 3.1.1 接入互联网安装

如果你的电脑可以访问 `github`，可以直接在控制台执行命令。

linux / macOS 上，用 bash 执行下面的命令，默认以当前用户身份安装，会在目录 `~/.devo/bin` 目录下放置 devo 可执行程序，以及 devo 依赖的 python 运行时。

```bash
curl -fsSL https://raw.githubusercontent.com/7df-lab/devo/main/install.sh | sh
```

windows 上，用 powershell 执行下面的命令，安装位置是 `%LOCALAPPDATA%\Programs\devo\`， 通常是 `C:\Users\<用户名>\AppData\Local\Programs\devo\` 。

```powershell
irm 'https://raw.githubusercontent.com/7df-lab/devo/main/install.ps1' | iex
```

如果想要自定义指定的安装目录，可以用配置环境变量的方式，参考下面的安装方式。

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

### 3.1.2 离线安装

如果你的工作环境无法访问互联网，可以在一台联网的电脑上准备好完整的离线安装包，再将它传输到目标电脑上完成安装。

devo 的完整离线安装包已经包含以下组件。

| 组件 | 说明 |
| --- | --- |
| devo | 主程序 |
| TUI | 终端交互界面 |
| ripgrep | 文件内容搜索工具 |
| Node.js 24 | JavaScript 运行环境 |
| CPython 3.13 | Python 运行环境 |
| npm | Node.js 包管理工具 |
| 应用依赖 | devo 运行所需的其他依赖 |

**目标电脑无需预先安装 Python、pip、Node.js、npm、Rust 或 Bun。**

> Linux 用户请注意，离线安装包中的解释器仍然要求 glibc 2.28 或更高版本。

devo 支持以下三种离线安装方式。

| 使用场景 | 说明 |
| --- | --- |
| 完整离线安装 | 首次安装或升级 devo |
| 预装第三方依赖 | 在完整安装包中额外集成指定的 Python 和 Node.js 包 |
| 单独更新第三方依赖 | 为已经安装的 devo 增加或更新依赖，无需重新传输完整安装包 |

#### 1. 准备离线安装包

在联网电脑上打开 [GitHub Releases](https://github.com/7df-lab/devo/releases)，选择提供 `presets.json` 的发行版。将准备脚本、运行时分包辅助脚本和预设文件下载到同一目录，无需克隆仓库。只使用 `--packages` 或准备基础安装包时，可以省略 `presets.json`。

新版发行版会把 devo、Node 和 Python 分开发布。prepare 会优先复用安装脚本共用的 `DEVO_RUNTIME_CACHE`，并按内容哈希缓存已下载的运行时分包；连续为不同 app 版本准备离线包时，未变化的 Node 或 Python 无需再次下载。旧版发行版没有分包索引时，仍会下载完整归档。默认缓存目录与安装脚本一致：Linux/macOS 为 `${XDG_CACHE_HOME:-$HOME/.cache}/devo/runtimes`，Windows 为 `%LOCALAPPDATA%\devo\runtimes`。

准备脚本需要 Python 3.9 或更高版本。以下命令会提示你输入带 `v` 前缀的发行版标签。请按目标电脑的系统和 CPU 架构选择平台，并为每个安装包指定一个新目录。准备 Python 包时，建议使用带 pip 的 CPython 3.13 运行脚本。

**Linux / macOS**

```bash
mkdir devo-offline-tools && cd devo-offline-tools

printf 'devo 版本标签（含 v）> '
read -r version
for file in prepare_offline.py release_packs.py offline_packages.py presets.json; do
    curl -fLO "https://github.com/7df-lab/devo/releases/download/$version/$file"
done

python3 prepare_offline.py "$version" x86_64-linux-musl devo-offline
```

**Windows（PowerShell）**

```powershell
$version = Read-Host 'devo 版本标签（含 v）'

New-Item -ItemType Directory devo-offline-tools
Set-Location devo-offline-tools

foreach ($file in 'prepare_offline.py', 'release_packs.py', 'offline_packages.py', 'presets.json') {
    Invoke-WebRequest "https://github.com/7df-lab/devo/releases/download/$version/$file" -OutFile $file
}

py -3 .\prepare_offline.py $version x86_64-pc-windows-msvc devo-offline
```

**准备脚本的命令格式**

```text
python3 prepare_offline.py <版本号> <目标平台> <输出目录>
```

**支持的目标平台**

| 操作系统 | x64 | ARM64 |
| --- | --- | --- |
| Linux | `x86_64-linux-musl` | `aarch64-linux-musl` |
| macOS | `x86_64-apple-darwin` | `aarch64-apple-darwin` |
| Windows | `x86_64-pc-windows-msvc` | `aarch64-pc-windows-msvc` |

脚本会自动下载对应版本的完整安装包，并使用该版本发布的 SHA-256 校验值验证文件完整性。

执行完成后，输出目录 `devo-offline` 中将包含完整安装包、校验文件和对应平台的安装脚本。

#### 2. 在离线电脑上安装或升级

将整个 `devo-offline` 目录复制到目标电脑，在该目录中打开终端，执行以下命令。

**Linux / macOS**

```bash
sh ./install.sh --offline
```

**Windows（PowerShell）**

```powershell
.\install.ps1 -Offline
```

安装完成后，运行以下命令验证安装结果。

```bash
devo --version
```

如果目标电脑已经安装了 devo，也可以使用相同的方式进行离线升级。

升级时，安装程序会显示目标安装目录、运行环境和依赖包目录，并要求确认。已有的 Python 和 Node.js 包会保留。

#### 3. 在离线安装包中预装第三方依赖

在无法访问互联网的环境中，Agent 无法通过 `pip` 或 `npm` 安装工作所需的第三方依赖。

为此，devo 支持在准备离线安装包时，提前将这些依赖集成到安装包中。

可以直接选择第 5 节中的预设，例如 `--preset office`。如果要指定包和版本，请创建 `packages.json` 文件。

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

| 字段 | 版本格式 | 安装位置 |
| --- | --- | --- |
| `python` | `package==version` | devo 私有环境的 `runtime/python-site` |
| `node` | `package@version` | devo 私有的 Node.js 全局安装目录 |

请指定依赖包的准确版本号。

在联网电脑上执行准备脚本时，增加 `--packages` 参数。

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-offline-with-packages --packages packages.json
```

Windows 用户将 `python3` 替换为 `py -3`，并选择对应的目标平台。

生成的安装包可以用于首次安装或离线升级，安装方法与普通离线安装包相同。

安装完成后，Agent 的 Python 环境会自动加载这些 Python 包，Agent 启动的 Node.js 程序也可以使用预装的 Node.js 包。

**注意事项**

- 准备第三方依赖时，联网电脑与目标电脑的操作系统和 CPU 架构必须一致。
- 如果安装包中的 Python 没有 pip，请用带 pip 的 CPython 3.13 运行准备脚本，例如 Linux 和 macOS 上的 `python3.13` 或 Windows 上的 `py -3.13`。
- 并非每个包都提供适用于目标平台的 CPython 3.13 wheel 或 Node.js 24 原生模块。若提示缺少兼容版本，请检查出错的包名和平台，选择兼容的版本或缩小预设范围，并在目标电脑上验证。
- 如果已有的 devo 使用自定义运行环境，可以在准备电脑上设置 `DEVO_PYTHON` 和 `DEVO_NODE`，让准备脚本使用对应的运行环境安装依赖并记录兼容信息。
- Node.js 原生模块会根据 Node ABI 检查兼容性。

#### 4. 单独增加或更新第三方依赖

如果目标电脑已经安装了 devo，可以为相同版本和平台单独生成依赖更新包。准备脚本仍会在联网电脑上下载并验证完整归档，只有依赖更新包需要传输到离线电脑。

**第一步：在联网电脑上准备依赖更新包**

编辑 `packages.json`，然后使用 `--packages-only` 参数。

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-package-update --packages packages.json --packages-only
```

将生成的 `devo-package-update` 目录传输到目标电脑，在该目录中打开终端。

> [!NOTE]
> 更新包未列出的已有依赖会保留。清单中选择的依赖及其传递依赖可更新同名已有包。

**第二步：在离线电脑上更新依赖**

Linux / macOS：

```bash
sh ./install.sh --offline-packages .
```

Windows（PowerShell）：

```powershell
.\install.ps1 -OfflinePackages $PWD.Path
```

安装程序会要求确认当前安装目录，并在应用更新前检查文件校验和、devo 版本、目标平台及运行环境兼容性。

#### 5. 使用预设依赖集合（Presets）

在无法访问互联网的环境中，Agent 可能会因为缺少第三方依赖而无法完成某些工作。

例如，处理 Excel 文件需要 openpyxl，进行数据分析可能需要 pandas 和 NumPy，计算卫星轨道则可能需要 Skyfield 和 SGP4。

但你不一定需要了解这些依赖。

devo 按照不同的工作场景提供了一些预设依赖集合（Presets），你可以根据自己的实际需求，在准备离线安装包时选择相应的集合。

以下示例任选其一。请沿用第 1 节设置的 `$version`，并指定一个尚不存在的输出目录。

例如，如果你希望使用 devo 处理日常办公文件：

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office
```

如果你同时需要数据分析和浏览器自动化能力：

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,data-analysis,browser
```

也可以重复指定参数，写成 `--preset office --preset data-analysis --preset browser`。

如果你是一名通信或航天工程师：

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset engineering
```

如需离线分析抓包文件和日志、开展数字取证或生成安全报告，请使用 `security` 预设。

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-security --preset security
```

请在目标电脑上另行准备 TShark 和与目标架构匹配的 libmagic 动态库及其数据库。Intel Mac 上的 `cbor2` 和 Windows ARM64 上的 `yara-python` 可能需要本地编译，详见[安全分析离线包说明](./apps/web/content/docs/get-started/install.zh.mdx#准备安全分析离线包)。

准备完成后，将生成的离线安装包复制到目标电脑，按照前面的离线安装步骤完成安装即可。

##### 可用的预设依赖集合

**日常办公**

| 预设名称 | 使用场景 | 主要依赖 |
| --- | --- | --- |
| `pdf` | PDF 阅读、生成、拆分、合并和表格提取 | pypdf、pdfplumber、reportlab、Pillow |
| `word` | Word 文档读写、模板填充和报告生成 | python-docx、docxtpl |
| `excel` | Excel 数据处理、公式、图表和格式设置 | openpyxl、XlsxWriter、pandas、xlrd |
| `ppt` | PPT 制作、编辑和图片处理 | python-pptx、Pillow |
| `office` | 日常办公自动化 | 包含以上全部办公依赖 |

**数据分析与自动化**

| 预设名称 | 使用场景 | 主要依赖 |
| --- | --- | --- |
| `data-analysis` | 数据分析、科学计算、统计与可视化 | numpy、pandas、scipy、matplotlib、seaborn、plotly |
| `browser` | 浏览器自动化、网页交互和内容解析 | playwright、beautifulsoup4、lxml |
| `network` | HTTP 请求、API 调用、实时数据通信 | requests、httpx、websockets、pyzmq |

**通信与航天工程**

| 预设名称 | 使用场景 | 主要依赖 |
| --- | --- | --- |
| `communication` | 数字通信、信号处理、频谱分析、串口通信 | numpy、scipy、matplotlib、komm、pyserial |
| `space` | 卫星轨道计算、过境预测、坐标转换、天文计算 | astropy、skyfield、sgp4 |
| `telemetry` | 卫星遥测解析、CCSDS 数据包处理、二进制协议解析 | ccsdspy、bitstring、construct、numpy、pandas |
| `simulation` | 数学建模、数值仿真、控制系统分析 | numpy、scipy、sympy、control、matplotlib |
| `engineering` | 通信与航天工程综合工具集 | 包含以上全部工程依赖 |

**软件开发**

| 预设名称 | 使用场景 | 主要依赖 |
| --- | --- | --- |
| `development` | 软件开发、自动化测试、代码检查、系统管理 | pytest、ruff、GitPython、PyYAML、tomlkit、psutil |
| `node-development` | JavaScript 和 TypeScript 开发 | typescript、tsx、prettier |
| `node-office` | 使用 Node.js 生成 Excel 和 PPT | exceljs、pptxgenjs |
| `node-browser` | 使用 Node.js 操作浏览器和解析网页 | playwright、cheerio |
| `all` | 全部使用场景 | 包含所有预设依赖 |

**网络安全**

| 预设名称 | 使用场景 | 主要依赖 |
| --- | --- | --- |
| `security` | 网络扫描、流量分析、渗透测试、数字取证与威胁检测 | python-nmap、scapy、pwntools、impacket、pypykatz、yara-python 等 |

##### 查看预设依赖集合

只要脚本旁有 `presets.json`，就能离线列出和查看预设，无需提供版本号、目标平台或输出目录。

```bash
python3 prepare_offline.py --list-presets
```

查看某个预设包含的具体依赖及版本：

```bash
python3 prepare_offline.py --show-preset engineering
```

实际准备离线安装包时，指定版本、目标平台、输出目录和预设：

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,engineering
```

##### 组合使用预设和自定义依赖

如果内置的预设无法完全满足你的需求，也可以通过 `packages.json` 添加额外的依赖。

例如：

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

同时使用 `--preset` 和 `--packages`：

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-with-presets \
    --preset office,engineering \
    --packages packages.json
```

devo 分别合并 Python 和 Node.js 依赖，去掉相同的版本。预设之间的版本冲突会导致准备失败。自定义清单指定的版本优先于预设，脚本会显示覆盖详情。

完整归档中的 `runtime/packages.json` 或依赖更新包中的 `packages.json` 会记录所选预设、直接依赖和实际打包的传递依赖版本。若需完全复用同一批文件，请保留生成的安装包。

##### 为已有安装更新依赖

使用预设准备依赖更新包时，也要列出所有希望保留的额外依赖。

```bash
python3 prepare_offline.py "$version" x86_64-linux-musl devo-package-update \
    --preset office,data-analysis,space \
    --packages-only
```

之后按照前文介绍的离线依赖更新方式完成安装。

##### 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--preset` | 用逗号分隔多个预设，也可重复使用此选项 |
| `--list-presets` | 查看所有可用预设 |
| `--show-preset` | 查看指定预设包含的依赖及版本 |
| `--packages` | 添加自定义依赖 |
| `--packages-only` | 仅准备依赖更新包 |

> [!NOTE]
> - Windows 用户可以使用 `py -3` 替换 `python3`。
> - 示例中的版本号和目标平台需要根据实际情况修改。
> - 准备脚本按自身所在目录查找 `presets.json`。
> - 使用 Playwright 需另行准备匹配版本的浏览器二进制文件。Linux 还可能需要额外的共享库。
> - 生成 PDF 或图表前，请确认目标系统已安装所需字体。天文计算可能还需要星历、地球定向参数和时间基准数据，请提前准备。
> - GitPython 需要 Git 可执行文件。
> - `telemetry`、`engineering` 和 `all` 包含的 `ccsdspy==2.1.0` 只提供源码包，请允许 pip 下载构建依赖。
> - 在 Windows ARM64 上，`space`、`engineering` 和 `all` 中的 Astropy 依赖 `pyerfa`。该包缺少兼容 CPython 3.13 的 wheel，可能需要本地编译工具。
> - 不同预设的安装包大小可能存在较大差异，建议按需选择。

## 3.2 配置接入模型

devo 提供多种接入模型方式，根据你的模型访问方式，可以分成用API Key接入和订阅登录两类。

### 3.2.1 使用 API Key 接入

devo 内置了主流模型的官方和第三方提供商（Provider），只需要提供 API Key 即可。

如果你使用的是模型提供商、第三方 API 中转服务或者本地私有化部署的模型，不在 devo 内置的提供商列表，你可以手动编辑配置文件来接入。

#### 使用内置提供商

1. 进入 TUI，输入 `/login`。
2. 选择模型提供商，输入 API Key。
3. 登录成功后，输入 `/model`，选择你想使用的模型。

> `/login` 的提供商列表来自本地可用的登录方式和已知模型提供商。模型目录刷新失败时，选择器底栏会显示状态；按 `Ctrl+R` 可重试模型目录刷新。

#### 添加自定义提供商

如果你在 `/login` 列表中找不到你使用的模型提供商，比如私有部署的大语言模型、第三方 API 网关，需要通过配置文件手动接入。

devo 允许你自定义模型的 API 地址、接口协议、上下文长度、最大输出长度、推理强度、输入模态等参数。

目前 TUI 不提供添加自定义提供商和编辑模型参数的交互界面，要手动编辑 JSON 配置文件。

##### 1. 配置文件的位置

devo 用两个文件分别保存模型配置和身份凭据。

| 文件 | 用途 |
| --- | --- |
| `<DEVO_HOME>/custom-providers.json` | 保存模型提供商、接口协议和模型参数 |
| `<DEVO_HOME>/auth.json` | 保存 API Key 等身份凭据 |

`DEVO_HOME` 的默认位置如下。

| 操作系统 | 默认位置 |
| --- | --- |
| Linux | `~/.devo/` |
| macOS | `~/.devo/` |
| Windows | `%USERPROFILE%\.devo\` |

如果这些文件不存在，可以手动创建。

##### 2. 快速接入一个自定义模型

假设你在本地部署了一个大语言模型，模型服务提供以下信息。

| 参数 | 值 |
| --- | --- |
| API 地址 | `http://127.0.0.1:8000/v1` |
| 接口协议 | OpenAI Chat Completions |
| 模型 ID | `deepseek-flash` |

编辑 `custom-providers.json`，添加以下内容。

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

通常，你只需要根据实际情况修改以下几个字段。

| 字段 | 说明 |
| --- | --- |
| `local` | 自定义的提供商 ID |
| `base_url` | 模型服务的 API 根地址 |
| `wire_api` | 模型服务支持的接口协议 |
| `deepseek-chat` | 模型服务实际接受的模型 ID |
| `name` | 在 devo 中显示的名称 |

保存配置文件后，重启 devo。

1. 输入 `/login`，选择刚刚添加的提供商并配置 API Key。
2. 输入 `/model`，选择要使用的模型。
3. 发送一条简单的消息，验证模型是否能够正常工作。

如果你的本地 OpenAI 兼容服务不需要身份认证，可以省略 `credential` 字段，无需配置 API Key。

##### 3. 配置 API Key

你可以通过 `/login` 配置 API Key，也可以手动编辑 `auth.json`。

```json
{
  "local": {
    "type": "api_key",
    "key": "REPLACE_WITH_YOUR_API_KEY"
  }
}
```

`custom-providers.json` 中的 `credential` 字段引用 `auth.json` 中的凭据 ID。

例如，下面两处的 `local` 必须保持一致。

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

以上两个片段仅用于说明凭据之间的引用关系。

| 字段 | 说明 |
| --- | --- |
| `type` | 身份认证方式，使用 API Key 时填写 `api_key` |
| `key` | 模型提供商签发的 API Key |

##### 4. 选择接口协议（Wire API）

目前 devo 支持以下四种接口协议。

| `wire_api` | 接口协议 | 请求路径示例 |
| --- | --- | --- |
| `openai_chat_completions` | OpenAI Chat Completions | `/chat/completions` |
| `openai_responses` | OpenAI Responses | `/responses` |
| `anthropic_messages` | Anthropic Messages | `/messages` |
| `google_generative_ai` | Google Generative AI | `/models/{model}:generateContent` |

**如何填写 `base_url`？**

`base_url` 应填写 API 根地址，devo 会根据接口协议构造对应的请求路径。

以 OpenAI Chat Completions 为例：

| `base_url` | 实际请求地址 |
| --- | --- |
| `http://127.0.0.1:8000` | `http://127.0.0.1:8000/v1/chat/completions` |
| `http://127.0.0.1:8000/v1` | `http://127.0.0.1:8000/v1/chat/completions` |
| `https://gateway.example.com/api/v1` | `https://gateway.example.com/api/v1/chat/completions` |

对于 OpenAI 兼容协议，如果 `base_url` 只有主机地址，devo 会自动补充 `/v1`。如果已经包含 API 路径前缀，则保留该前缀。

请勿在 `base_url` 中重复填写 `/chat/completions`、`/responses` 或 `/messages` 等完整操作路径。

##### 5. 常见连接示例

| 服务类型 | `base_url` | `wire_api` | 模型 ID 示例 |
| --- | --- | --- | --- |
| 本地 OpenAI 兼容服务 | `http://127.0.0.1:8000/v1` | `openai_chat_completions` | `deepseek-flash` |
| DeepSeek Anthropic 兼容接口 | `https://api.deepseek.com/anthropic` | `anthropic_messages` | `deepseek-v4-flash` |
| OpenAI Chat Completions 兼容网关 | `https://gateway.example.com/v1` | `openai_chat_completions` | `served-model-id` |
| OpenAI Responses 兼容网关 | `https://gateway.example.com/v1` | `openai_responses` | `served-model-id` |
| Google Generative AI | `https://generativelanguage.googleapis.com/v1beta` | `google_generative_ai` | `model-id-from-provider` |

以上模型 ID 仅作为示例，请使用模型提供商实际提供的 ID。

##### 6. 配置多个提供商和模型

devo 支持同时接入多个模型提供商，也允许在同一个提供商下配置多个模型。

例如，假设你有两组模型服务：

- 一个本地部署的 OpenAI 兼容服务，同时提供 DeepSeek 和 Qwen。
- 一个远程部署的 Anthropic 兼容服务。

可以使用下面的配置。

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

不同的模型可以使用不同的上下文长度、输出上限、推理强度和输入模态。

---

#### 设置模型参数

在企业内部私有化部署的环境中，模型标称的能力与实际提供的能力可能存在差异。

例如，一个标称支持 1M 上下文长度的模型，实际部署时可能只有 128K 可用。
因此，devo 允许你根据模型的实际部署情况，自定义模型参数。

所有提供商及模型参数均在 `custom-providers.json` 中配置。

##### 1. 提供商参数

每一个模型提供商都是 `provider` 对象下的一条记录。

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

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| Provider ID | `string` | `provider` 下的键，例如 `my-gateway`。建议使用小写字母、数字、`-` 和 `_`。该 ID 会出现在模型选择器中 |
| `name` | `string` | 可选，提供商的显示名称。未设置时使用 Provider ID |
| `base_url` | `string` | API 根地址，必须以 `http://` 或 `https://` 开头 |
| `wire_api` | `string` | 接口协议，可选值见前文 |
| `credential` | `string` | 可选，引用 `auth.json` 中的凭据 ID |
| `models` | `object` | 该提供商下的模型列表，以模型 ID 为键 |
| `headers` | `object` | 可选，自定义 HTTP 请求头，名称和值均为字符串，可用于网关鉴权或请求路由 |

Provider ID 应保持唯一和稳定。只有明确希望覆盖内置提供商模板时，才使用与该模板相同的 ID。

如果提供商支持标准的 API Key 身份认证，建议优先使用 `credential` 管理凭据。

##### 2. 模型基本参数

每一个模型都是 `models` 对象下的一条记录。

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

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| Model ID | `string` | 必填 | `models` 下的键，必须与模型服务实际接受的模型 ID 一致，除非使用 `request_model` 覆盖 |
| `name` | `string` | — | 模型显示名称，仅影响 devo 中的显示 |
| `origin` | `string` | — | 模型来源，可选 `user`、`remote`。手动添加的模型建议设置为 `user` |
| `wire_api` | `string` | 继承提供商 | 模型使用的接口协议，支持前文列出的四种协议 |
| `enabled` | `boolean` | `true` | 是否启用该模型。设置为 `false` 后，该模型不会出现在可选模型中 |
| `input_modalities` | `array` | `["text"]` | 模型支持的输入模态，可选 `text`、`image`，或同时支持两者 |

##### 3. 上下文长度与最大输出长度

devo 允许分别设置模型的上下文窗口上限、实际可用比例和最大输出长度。

```json
{
  "context_window": 131072,
  "effective_context_window_percent": 90,
  "max_tokens": 8192
}
```

| 字段 | 类型 | 可选值 | 说明 |
| --- | --- | --- | --- |
| `context_window` | `integer` | 正整数 | 模型上下文窗口的硬上限，单位为 token |
| `effective_context_window_percent` | `number` | `0` ～ `100` | 上下文窗口的实际可用比例，默认为 `95` |
| `max_tokens` | `integer` | 正整数 | 单次请求允许生成的最大 token 数 |

在上面的示例中，模型上下文窗口为 131,072 tokens，devo 将其中的 90% 作为有效上下文窗口，约为 117,965 tokens。

> 请根据模型服务实际提供的能力填写这些参数。增大配置值并不会扩大服务端的上下文窗口或输出上限。

##### 4. 推理能力与推理强度

不同模型提供的推理控制方式有所不同。有些模型不支持调整推理强度，有些模型只支持开启或关闭思考，还有一些模型支持多个推理档位。

devo 通过 `reasoning_capability` 描述这些能力。

| 模式 | 含义 |
| --- | --- |
| `unsupported` | 不支持配置推理能力，不显示推理控制选项。新模型默认使用该模式 |
| `toggle` | 支持开启或关闭推理，可选 `off`、`on` |
| `levels` | 支持多个推理档位，由 `reasoning_capability.levels` 指定 |

例如，一个支持关闭推理以及低、中、高三个推理档位的模型，可以这样配置。

```json
{
  "reasoning_capability": {
    "levels": ["off", "low", "medium", "high"]
  },
  "default_reasoning_selection": "medium"
}
```

**支持的推理档位**

| 可选值 | 含义 |
| --- | --- |
| `off` | 关闭推理，仅在模型支持关闭推理时使用 |
| `none` | 向模型提供商发送 `none` 推理强度 |
| `minimal` | 最低推理强度 |
| `low` | 低推理强度 |
| `medium` | 中等推理强度 |
| `high` | 高推理强度 |
| `xhigh` | 极高推理强度 |
| `max` | 最大推理强度 |

`off` 和 `none` 的含义有所不同。`off` 表示关闭推理，`none` 是可以发送给模型提供商的一个推理强度值。

**相关配置字段**

| 字段 | 说明 |
| --- | --- |
| `reasoning_capability` | 模型支持的推理控制模式 |
| `reasoning_capability.levels` | 模型支持的推理档位列表 |
| `default_reasoning_selection` | 默认推理选项。`toggle` 模式可选 `off`、`on`；`levels` 模式可选已配置的任一档位。留空时使用模型默认值 |

请只配置模型及其接口实际支持的推理模式和档位。

##### 5. 输入模态

通过 `input_modalities` 指定模型支持的输入类型。

仅支持文本输入：

```json
{
  "input_modalities": ["text"]
}
```

同时支持文本和图片输入：

```json
{
  "input_modalities": ["text", "image"]
}
```

| 可选值 | 含义 |
| --- | --- |
| `text` | 文本输入 |
| `image` | 图片输入 |

请根据当前部署的模型服务实际支持的输入类型进行配置。

##### 6. 采样参数

```json
{
  "temperature": 0.2,
  "top_p": 0.9,
  "top_k": 40
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `temperature` | `number` | 控制生成结果的随机性 |
| `top_p` | `number` | 核采样参数，根据累计概率限制候选 token 的范围 |
| `top_k` | `number` | 限制采样时考虑的候选 token 数量 |

以上参数均为可选参数。不同模型和接口支持的参数及取值范围可能不同，不支持的参数请直接省略。

未填写的可选数值字段不会设置明确的模型级覆盖值。

##### 7. 自定义请求参数

部分模型提供商或企业内部 API 网关可能要求额外的请求头、请求参数或兼容性设置。

devo 提供以下配置字段。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `headers` | `object` | 自定义 HTTP 请求头，名称和值必须是字符串 |
| `options` | `object` | 模型提供商或协议适配器使用的额外选项 |
| `request` | `object` | 合并到实际请求体中的额外字段 |

例如：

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

模型级 `headers` 会与提供商级 `headers` 合并。存在同名请求头时，模型级配置优先。

`options` 和 `request` 必须是 JSON 对象，不能直接填写数组、字符串或数字。

具体支持的字段由模型提供商和协议适配器决定。上面的 `thinking` 仅用于展示 JSON 结构。

##### 8. 完整配置示例

下面是一个使用 OpenAI Chat Completions 兼容网关的配置示例，包含上下文长度、输出上限、采样参数、输入模态和推理强度等常用设置。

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

以上模型 ID、上下文长度、输出上限、采样参数和推理档位均为示例值，请根据实际部署情况修改。

---

#### 高级配置

大多数情况下，你不需要修改下面的参数。如果你使用的模型提供商具有特殊的接口要求，或者希望进一步调整 devo 的行为，可以参考以下配置。

<details>
<summary><strong>提供商高级配置（Provider）</strong></summary>

以下字段均位于 `provider.<provider-id>` 下。

| 字段 | 类型 | 可选值及说明 |
| --- | --- | --- |
| `description` | `string` | 提供商的补充说明 |
| `enabled` | `boolean` | `true`、`false`，是否启用该提供商 |
| `credential` | `string` | 凭据 ID，必须与用户级 `auth.json` 中的条目匹配 |
| `headers` | `object` | 自定义 HTTP 请求头，名称和值均为字符串 |
| `request` | `object` | 提供商级请求默认值 |
| `options` | `object` | 协议适配器或提供商的额外选项 |
| `compat` | `object` | 接口兼容性元数据 |
| `env` | `array` | 环境变量名称数组，供集成使用。原生运行时不会通过该字段读取提供商 API Key |
| `web_search` | `object` | 配置网络搜索能力 |
| `web_fetch` | `object` | 配置网页内容获取能力 |
| `models` | `object` | 模型列表，以模型 ID 为键 |
| `model_overrides` | `object` | 以模型 ID 为键，覆盖已有模型的元数据和默认参数 |

`request`、`options` 和 `compat` 的具体字段及取值由模型提供商或协议适配器决定。

</details>

<details>
<summary><strong>模型高级配置（Model）</strong></summary>

以下字段均位于 `provider.<provider-id>.models.<model-id>` 下。

| 字段 | 类型 | 可选值及说明 |
| --- | --- | --- |
| `origin` | `string` | `user`、`remote`。手动添加并希望由用户管理的模型使用 `user` |
| `base_url` | `string` | 覆盖提供商的 API 根地址 |
| `request_model` | `string` | 实际发送给模型服务的模型 ID，适用于本地配置 ID 与服务端模型 ID 不一致的情况 |
| `effective_context_window_percent` | `number` | `0` ～ `100`，上下文窗口的实际可用比例 |
| `reasoning` | `boolean` | `true`、`false`，是否支持配置推理能力 |
| `default_reasoning_effort` | `string` | 默认推理强度，可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `thinking_level_map` | `object` | 将推理档位映射为提供商使用的参数值 |
| `reasoning_implementation` | `object` | 旧版推理配置，支持 `disabled`、`request_parameter`、`model_variant`。新配置优先使用 `variants` |
| `base_instructions` | `string` | 覆盖模型的基础指令 |
| `channel` | `string` | 提供商特定的 channel 参数 |
| `truncation_policy` | `object` | 内容截断策略，由 `mode` 和 `limit` 组成 |
| `supports_image_detail_original` | `boolean` | 声明模型是否支持原始图片细节选项，不会改变模型本身的能力 |
| `web_search` | `object` | 模型级网络搜索配置 |
| `web_fetch` | `object` | 模型级网页内容获取配置 |
| `priority` | `integer` | 默认模型的选择优先级。自动选择模型时，数值越大，优先级越高 |
| `family` | `string` | 模型家族信息 |
| `release_date` | `string` | 模型发布日期 |
| `status` | `string` | 模型状态信息 |
| `capabilities` | `object` | 模型能力元数据 |
| `cost` | `object` | 模型成本元数据 |
| `metadata` | `object` | 其他模型元数据 |
| `variants` | `object` | 定义同一模型的多个命名变体 |
| `default_variant` | `string` | 默认模型变体，必须与 `variants` 中的一个键匹配 |

`capabilities`、`cost` 和 `metadata` 用于保存模型元数据。单独填写这些字段不会为模型服务增加原本不具备的功能。

</details>

<details>
<summary><strong>自定义推理参数与档位映射（Effort Encodings）</strong></summary>

不同模型提供商可能使用不同的方式控制推理强度。

例如，同样是高强度推理，某些提供商使用 `high`，另一些提供商可能使用完全不同的参数名称或模型 ID。

devo 允许为不同的推理选项指定请求模型 ID 和额外的 JSON 请求体。

支持配置的选项包括：

- `off`
- `on`
- 已启用的推理档位

每个推理选项可以覆盖以下内容：

| 配置内容 | 说明 |
| --- | --- |
| Request Model ID | 当前推理选项实际使用的模型 ID |
| Request Body | 当前推理选项需要附加的 JSON 请求参数 |

未配置时，devo 使用对应接口协议的默认编码方式。

**推理档位映射**

`thinking_level_map` 支持将以下档位映射为提供商使用的字符串或 `null`。

| 档位 | 映射值类型 |
| --- | --- |
| `off` | `string` 或 `null` |
| `minimal` | `string` 或 `null` |
| `low` | `string` 或 `null` |
| `medium` | `string` 或 `null` |
| `high` | `string` 或 `null` |
| `xhigh` | `string` 或 `null` |
| `max` | `string` 或 `null` |

例如：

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

`null` 表示不支持该推理档位。

对于旧版配置，`reasoning_implementation` 支持以下实现方式：

- `disabled`
- `request_parameter`
- `model_variant`

新配置建议优先使用命名模型变体（`variants`）。

</details>

<details>
<summary><strong>模型变体（Variants）</strong></summary>

有时，同一个模型需要使用不同的请求参数、模型 ID 或请求头。

你可以通过 `variants` 为这些配置分别命名，并使用 `default_variant` 指定默认变体。

每个变体支持以下字段。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `label` | `string` | 变体的显示名称 |
| `disabled` | `boolean` | 是否禁用该变体，默认为 `false` |
| `request_model` | `string` | 当前变体实际请求的模型 ID |
| `request` | `object` | 当前变体的额外请求体 |
| `options` | `object` | 当前变体的额外适配器选项 |
| `headers` | `object` | 当前变体的 HTTP 请求头，名称和值均为字符串 |

例如，为同一个模型配置两种不同的请求方式。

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

`default_variant` 必须与 `variants` 中已经定义的变体名称一致。

</details>

<details>
<summary><strong>网络搜索（Web Search）</strong></summary>

可以在提供商级或模型级配置 `web_search`。

| 字段 | 可选值及说明 |
| --- | --- |
| `mode` | `disabled`、`provider`、`local` |
| `local_provider` | 本地搜索提供商配置 |
| `local_providers` | 多个本地搜索提供商的配置 |

**搜索模式**

| 模式 | 说明 |
| --- | --- |
| `disabled` | 禁用网络搜索 |
| `provider` | 使用模型提供商提供的搜索能力 |
| `local` | 使用本地配置的搜索服务 |

本地搜索提供商支持以下参数。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `kind` | `string` | `exa`、`tavily` |
| 凭据 ID | `string` | 引用用户级凭据存储中的身份凭据 |
| `base_url` | `string` | 搜索服务的 API 根地址 |
| `max_results` | `integer` | 最大搜索结果数量，必须为正整数 |

例如，禁用网络搜索：

```json
{
  "web_search": {
    "mode": "disabled"
  }
}
```

</details>

<details>
<summary><strong>网页内容获取（Web Fetch）</strong></summary>

可以在提供商级或模型级配置 `web_fetch`。

| 字段 | 可选值及说明 |
| --- | --- |
| `mode` | `disabled`、`provider`、`mcp`、`local` |
| `mcp_provider` | `tavily`、`deepseek`、`serper`、`exa` |

**网页获取模式**

| 模式 | 说明 |
| --- | --- |
| `disabled` | 禁用网页内容获取 |
| `provider` | 使用模型提供商提供的网页获取能力 |
| `mcp` | 使用 MCP 服务获取网页内容 |
| `local` | 使用本地网页获取能力 |

例如：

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
<summary><strong>内容截断策略（Truncation Policy）</strong></summary>

通过 `truncation_policy` 设置内容的截断方式和上限。

| 字段 | 类型 | 可选值及说明 |
| --- | --- | --- |
| `mode` | `string` | `bytes`、`tokens` |
| `limit` | `integer` | 截断上限，必须为正整数 |

例如，按 token 数量设置截断上限：

```json
{
  "truncation_policy": {
    "mode": "tokens",
    "limit": 10000
  }
}
```

</details>

> `request`、`options`、`compat`、`capabilities`、`cost` 和 `metadata` 均为 JSON 对象，其内部字段由具体的模型提供商或协议适配器定义。
>
> `options`、额外请求体和推理选项中的 JSON 参数必须是对象，例如 `{}` 或 `{"thinking":{"budget":4096}}`，不能直接填写数组、字符串或数字。

---

#### 验证模型配置

完成配置后，重启 devo，输入 `/model` 选择对应的模型，发送一条简单的消息。

### 3.2.2 已有订阅，使用订阅接入

很多朋友已经有了 ChatGPT、Anthropic、Grok 这样的订阅，devo 支持使用这些订阅，这样你就不需要额外为模型付费，需要注意的是，devo 消耗的是订阅的使用额度。

## 3.3 TUI 快速上手

### 3.3.1 开始对话

在项目目录中打开终端，运行：

```bash
devo
```

首次进入项目时，请确认当前目录是否可信，使用 **↑/↓** 选择 **Yes, I trust this folder**，按 **Enter** 确认。

> 请只信任你了解的项目目录，项目配置可能会启动本地工具。

如果尚未配置模型，请参考 3.2 节完成配置。

现在，你可以尝试向 devo 提出第一个问题。

> 帮我了解一下这个项目，找出程序的主要入口，并告诉我如何运行测试。暂时不要修改任何文件。

按 **Enter** 发送消息。你可以在编辑区上方查看模型回复、工具调用和审批请求。

### 3.3.2 常用命令

在编辑区输入 `/` 即可浏览所有可用命令。

| 命令 | 功能 |
| --- | --- |
| `/login` | 登录模型提供商 |
| `/model` | 选择或切换模型 |
| `/effort` | 调整推理强度（需要模型支持） |
| `/compact` | 压缩历史上下文 |
| `/tree` | 从历史消息创建对话分支 |
| `/resume` | 打开历史会话，查看时不会自动执行待处理消息 |
| `/recover` | 尝试恢复未完成的回合，再按顺序处理可执行的消息。此命令不接受参数或附件 |
| `/schedules` | 查看定时任务 |
| `/hotkeys` | 查看快捷键列表 |
| `/quit` | 退出 devo |

停止会中断当前回合并暂停队列。重启后仍会保留待处理消息和可恢复的工作。即使无法恢复回合，`/recover` 仍会处理可以安全执行的消息。成功接收一条新的普通消息会放弃上次回合的恢复机会，新消息排在已有消息之后，并从队首开始处理。重复或失败的提交、队列编辑和后台通知都不会解除暂停。切换会话或断开连接不会停止服务器上仍在运行的回合。

你也可以指定上下文压缩时需要重点保留的信息，例如：

```text
/compact 保留之前的技术决策、测试失败的原因和未完成的任务。
```

如果已知会话 ID，可以直接在终端中恢复会话：

```bash
devo resume <session-id>
```

### 3.3.3 常用快捷键

**对话与任务控制**

| 快捷键 | 功能 |
| --- | --- |
| **Enter** | 发送消息。Agent 正在工作时，在下一个可处理的时机追加指令 |
| **Alt+Enter** | 将消息加入队列，等待当前轮次结束后发送 |
| **Alt+↑** | 选中排队中的消息 |
| **Alt+Enter**（选中消息时） | 修改排队消息的发送方式 |
| **Esc**（选中消息时） | 返回当前草稿 |
| **Esc** | 停止当前轮次 |
| **Esc Esc** | 空闲且编辑区为空时，打开历史对话树 |
| **Ctrl+O** | 循环切换 `Collapsed`、`Details`、`Expanded` 三种显示模式 |

> 停止任务或切换对话分支不会回滚已经完成的文件修改。切换显示模式不会影响上下文用量。

**会话管理**

编辑区为空时，按 **←** 进入 Agents 视图。

| 快捷键 | 功能 |
| --- | --- |
| **↑ / ↓** | 选择会话 |
| **Enter / →** | 打开会话 |
| **←** | 返回上一级 |
| **Ctrl+N** | 创建新会话 |
| **Ctrl+R** | 重命名选中的会话 |

**后台活动**

按 **Alt+A** 进入编辑区下方的活动区域。

| 条目 | 功能 |
| --- | --- |
| `subagents` | 查看子 Agent 的执行进度和对话内容 |
| `scheduled` | 查看定时任务、运行状态和下次执行时间 |
| `shells` | 查看后台命令及运行数量 |

使用 **↑/↓** 或 **Tab** 选择条目，按 **Enter** 打开，按 **Esc** 返回。

## 3.4 常见问题

### 3.4.1 使用和管理 MCP

devo 支持通过 MCP（Model Context Protocol）接入外部工具和服务，目前支持 `stdio`、`http` 和 `sse` 三种传输方式。

**配置作用范围**

MCP Server 支持全局配置和项目级配置。

| 参数 | 作用范围 | 配置文件 |
| --- | --- | --- |
| `--global` | 全局，所有项目共享（默认） | `<DEVO_HOME>/config.toml` |
| `--local` | 仅当前项目 | `.devo/config.toml` |

当全局和项目级配置中存在相同 ID 的 MCP Server 时，项目级配置优先。删除项目级配置后，全局配置重新生效。

**添加 MCP Server**

例如，添加一个基于 HTTP 的项目级 MCP Server：

```bash
devo mcp add --local docs --transport http http://localhost:8080/mcp
```

或者，通过 Docker 添加一个基于 stdio 的全局 MCP Server：

```bash
devo mcp add time -- docker run -i --rm mcp/time
```

使用上述 Docker 示例前，请确保已安装 Docker 并获取对应镜像。

对于 stdio 类型的 MCP Server，`--` 前为 devo 的配置参数，`--` 后为启动 MCP Server 的命令及其参数。

**常用命令**

| 命令 | 功能 |
| --- | --- |
| `devo mcp list` | 查看全局 MCP Server |
| `devo mcp list --global` | 查看全局 MCP Server |
| `devo mcp list --local` | 查看当前项目的 MCP Server |
| `devo mcp enable docs --local` | 启用 MCP Server |
| `devo mcp disable docs --local` | 禁用 MCP Server |
| `devo mcp remove docs --local` | 删除 MCP Server |
| `devo mcp --help` | 查看帮助 |

**可选参数**

| 参数 | 适用范围 | 说明 |
| --- | --- | --- |
| `--global` | 全部 | 使用全局配置 |
| `--local` | 全部 | 使用项目级配置 |
| `--transport` | 全部 | 指定传输方式，可选 `stdio`、`http`、`sse` |
| `--env KEY=VALUE` | stdio | 设置环境变量 |
| `--cwd` | stdio | 指定工作目录 |
| `--header KEY=VALUE` | HTTP、SSE | 设置 HTTP 请求头 |

配置会在添加后立即保存。使用项目级 MCP Server 时，请在同一项目目录中启动新的 devo 会话。

> 环境变量和 HTTP 请求头会以明文形式保存在配置文件中，请勿将包含凭据的配置文件提交到 Git 仓库。

### 3.4.2 使用和管理 Skill

Skill 可以将特定任务的操作流程、领域知识、脚本和其他资源封装在一起，供 Agent 在不同会话中重复使用。

**创建一个 Skill**

假设你希望 devo 帮助检查代码改动中是否遗漏了测试，可以创建一个 `review` 目录，并在其中添加 `SKILL.md` 文件。

```text
review/
└── SKILL.md
```

`SKILL.md` 的内容如下：

```markdown
---
name: review
description: 检查本地改动中是否遗漏了测试。
---

阅读 diff，找出尚未测试的行为，并注明文件名和行号。
```

**安装 Skill**

```bash
devo skill add --local ./review
```

devo 会将整个 Skill 目录及其资源复制到对应的安装位置。

| 参数 | 作用范围 | 安装位置 |
| --- | --- | --- |
| `--global` | 全局，所有项目共享（默认） | `<DEVO_HOME>/skills/` |
| `--local` | 仅当前项目 | `.devo/skills/` |

**使用 Skill**

启动新的 TUI 会话，输入以下命令查看可用的 Skill。

```text
/skills
```

你也可以直接指定要使用的 Skill。

```text
/skill:review 检查我的改动
```

**常用命令**

| 命令 | 功能 |
| --- | --- |
| `devo skill add ./review` | 安装全局 Skill |
| `devo skill add --local ./review` | 安装项目级 Skill |
| `devo skill list --global` | 查看全局 Skill |
| `devo skill list --local` | 查看当前项目的 Skill |
| `devo skill enable --local review` | 启用 Skill |
| `devo skill disable --local review` | 禁用 Skill |
| `devo skill remove --local review` | 删除 Skill 及其已安装的资源 |
| `devo skill --help` | 查看帮助 |

管理 Skill 时，请使用 `list` 命令列出的名称。

> devo 安装 Skill 时会复制原始目录。建议保留原始目录，以便后续修改。请只安装来源可信的 Skill。

### 3.4.3 是否可以复用已有的 node / python

暂时还不可以，devo 目前有自己独立的 node 和 python。

### 3.4.4 联网搜索和网页抓取

联网搜索（Web Search）和网页抓取（Web Fetch）通常由模型提供商以云端托管工具（Hosted Tools）的形式提供。不同提供商的调用协议并不统一，有些模型甚至完全不具备这两项能力，尤其是私有化部署的模型。

我希望用户在选择模型时，也能自由选择自己喜欢的搜索服务。

为此，devo 内置了对 [Exa](https://exa.ai/) 和 [Tavily](https://tavily.com/) 的支持，并提供了独立的网页抓取工具。

这两项能力可以分别配置。

| 模式 | 联网搜索（`web_search`） | 网页抓取（`web_fetch`） |
| --- | --- | --- |
| `provider` | 模型提供商内置搜索（默认） | 模型提供商内置抓取 |
| `local` | 由 devo 调用 Exa 或 Tavily | devo 本地抓取（默认） |
| `mcp` | — | 使用 MCP 网页抓取服务 |
| `disabled` | 关闭 | 关闭 |

#### 配置第三方搜索服务

例如，使用 Tavily 进行联网搜索，同时使用 devo 在本地抓取网页。

在 `<DEVO_HOME>/config.toml` 中添加：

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

在 `<DEVO_HOME>/auth.json` 中添加对应的 API Key：

```json
{
  "tavily": {
    "type": "api_key",
    "key": "YOUR_TAVILY_API_KEY"
  }
}
```

| 参数 | 说明 |
| --- | --- |
| `local_provider` | 当前使用的搜索服务 ID |
| `kind` | 搜索服务类型，可选 `exa`、`tavily` |
| `credential` | `auth.json` 中的凭据 ID |
| `max_results` | 每次搜索最多返回的结果数量 |
| `base_url` | 可选，自定义搜索服务地址，默认使用官方地址 |
| `mcp_provider` | MCP 网页抓取服务，可选 `tavily`、`deepseek`、`serper`、`exa` |

#### 配置 MCP 网页抓取服务

在 `<DEVO_HOME>/config.toml` 中选择服务：

```toml
[tools.web_fetch]
mode = "mcp"
mcp_provider = "tavily"
```

每种内置 MCP 服务都从 `<DEVO_HOME>/auth.json` 读取自己的 API Key。凭据 ID 固定为所选的 `mcp_provider` 值：

| 服务 | `mcp_provider` 和凭据 ID |
| --- | --- |
| Tavily | `tavily` |
| DeepSeek | `deepseek` |
| Serper | `serper` |
| Exa | `exa` |

例如，选择 Tavily 时，在 `auth.json` 中添加：

```json
{
  "tavily": {
    "type": "api_key",
    "key": "YOUR_TAVILY_API_KEY"
  }
}
```

`mcp_provider` 决定 devo 启动哪个内置 MCP 服务；该服务启动时从 `auth.json` 读取同名凭据，再用 API Key 请求对应服务。只需配置当前选择的服务。切换到其他服务时，改 `mcp_provider`，并添加对应 ID 的 API Key。

如果希望使用 Exa，将上述配置中的 `tavily` 替换为 `exa`，并配置对应的 API Key 即可。

> `local` 表示由 devo 在本地执行工具调用。使用第三方搜索服务仍然需要网络连接。

#### 为不同模型单独配置

你也可以在 `custom-providers.json` 中，为指定的提供商或模型单独配置这两项能力。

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

将以上字段添加到对应的提供商或模型对象中即可。

配置优先级从高到低依次为：**模型级配置 > 提供商级配置 > 全局配置 > 默认配置**。

### 3.4.5 使用过程中发现了 BUG

devo 是一个仍处于早期开发阶段的个人项目，难免存在一些 Bug。

我希望你能喜欢 devo。如果你在使用过程中遇到了 Bug，影响了你的使用体验，我很抱歉。如果方便的话，希望你能在 GitHub 上提交一个 Issue，告诉我你遇到了什么问题。这对我改进 devo 会有很大的帮助。

我也非常欢迎有人参与 devo 的开发和维护，一起让它变得更加稳定、易用。如果你有什么想法、建议，或者只是想和我聊聊 devo，除了 GitHub Issues，也可以直接给我发邮件。

Email: wangtsiao@gmail.com

### 3.4.6 完全卸载

devo 提供了内置的卸载命令，支持完全卸载，也可以选择保留部分用户数据。

**卸载前请备份需要保留的数据。** 默认情况下，`devo uninstall` 会删除以下内容。

- CLI、TUI 及私有运行环境。
- 用户配置、已保存的凭据和自定义 Skill。
- 历史会话、导出文件及托管的 Git worktree。
- 日志和缓存。

> 如果你安装了多个版本的 devo，请注意它们可能共享部分用户数据和运行环境。

**执行卸载**

1. 关闭所有 devo 会话。如果启动过后台守护进程，请先运行 `devo daemon stop`。
2. 打开终端，运行以下命令。

```bash
devo uninstall
```

3. 检查即将删除的文件和目录，输入 `y` 确认卸载，直接按 **Enter** 取消。

**可选参数**

| 参数 | 功能 |
| --- | --- |
| `--keep-config` | 保留用户配置、凭据及自定义内容 |
| `--keep-history` | 保留历史会话和导出文件 |
| `--keep-runtimes` | 保留缓存的运行环境，避免重新下载安装 |
| `--yes` | 跳过交互式确认，适用于无人值守卸载 |
| `--help` | 查看卸载帮助 |

以上参数可以组合使用。例如，如果你希望重新安装 devo，同时保留原有配置和对话记录，可以运行：

```bash
devo uninstall --keep-config --keep-history
```

**检查安装位置**

如果你安装了多个版本的 devo，可以在卸载前后通过以下命令确认当前可执行文件的位置。

| 操作系统 | 命令 |
| --- | --- |
| Linux / macOS | `command -v devo` |
| Windows（PowerShell） | `(Get-Command devo).Source` |

**注意事项**

- 如果自定义过 `DEVO_HOME` 或 `DEVO_RUNTIME_CACHE`，卸载时请保持相同的环境变量设置。
- 如果当前版本不支持 `devo uninstall`，请先升级至支持该命令的版本。
- 卸载完成后，重新打开终端，检查是否仍有其他安装副本或手动添加的 PATH 条目。
- 离线安装包、额外下载的软件包及项目中的 `.devo` 目录可能需要手动清理，请确认其中没有需要保留的文件。
- 使用 `--yes` 前，请确认安装位置正确且已完成数据备份。

# 4. 使用案例

## 4.1 让 devo 为一个老旧的企业内部邮箱平台编写 CLI

## 4.2 让两个不同的大模型协作工作

## 4.3 让 devo 使用企业内部文件管理系统做深度研究

## 4.4 让 devo 生成符合指定模板的测试报告

# 5. devo 的路线图

2025 年 12 月，我开始开发 devo。最初的动机是我想学习 AI Agent，理解 Claude Code、Codex 这些的 Agent 是怎么工作的。

后来，随着我对 Agent 的理解深入，我开始尝试感兴趣的设计。如果只给 Agent 提供一个工具 —— Python，会怎么样？如果把 Agent 的原子能力开放给自己？Agent 能不能更有效。于是，devo 逐渐从一个学习项目变成了我日常工作中使用的工具。

我也开始向身边的同事介绍 devo。当有同事感兴趣，我就帮他安装配置，看看他用 agent 做什么工作。

这个过程给了我很多开发 devo 的灵感。不同的操作系统、受限的网络环境、各式各样的模型接口，以及每个人独特的工作需求，都让我对如何设计一个好用的 AI Agent 有新的认识。

Agent Harness 应该向模型开放哪些原子能力？模型能否通过编程自由组合这些能力，扩展自身的功能？如何看待和评估模型在专业工作中的过度拒答现象？

这些经历和思考，构成了 devo 接下来的开发方向。

| 方向 | 计划 |
| --- | --- |
| 易用性 | 简化安装、升级和模型配置流程，完善 Desktop 客户端 |
| 离线部署 | 完善离线依赖管理、环境诊断和面向不同工作场景的依赖预设 |
| Agent Harness 的可编程性 | 进一步梳理和完善 Harness 的原子能力，以 Python 函数的形式开放给 Agent，包括会话分叉（Fork）、历史记录管理等 |
| 模型的过度拒答（Over-refusal） | 在发生拒答时，辅助重写 Agent Trajectory ，缓解大语言模型因为安全审查拒答问题 |
