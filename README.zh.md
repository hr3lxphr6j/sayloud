# SayLoud

[![Chrome 应用商店](https://img.shields.io/chrome-web-store/v/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=Chrome%20%E5%BA%94%E7%94%A8%E5%95%86%E5%BA%97&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)
[![Chrome 应用商店用户数](https://img.shields.io/chrome-web-store/users/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=%E7%94%A8%E6%88%B7&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)

[English](README.md) · **中文** · [日本語](README.ja.md)

SayLoud 让 Chrome 朗读网页与 PDF 文档。所有音色均会高亮当前正在朗读的句子；当音色支持词级时间戳时（包括浏览器内置语音、浏览器本地运行的 Kokoro 82M 模型以及支持时间戳的云服务），还会实时逐词点亮正在发音的字词。

![SayLoud 正在朗读网页](assets/reading.png)

## 核心特性

- **28px 极简侧边控制条，拒绝笨重弹窗。** 点击工具栏图标，页面右侧滑出一条仅 28px 宽的胶囊控制条：集成剩余时间进度环、播放/暂停、上一句/下一句、实时倍速、置顶字幕窗开关、设置入口与关闭按钮。
- **零 DOM 污染的双层句/词高亮。** 基于原生 CSS Custom Highlight API（`::highlight()`）绘制句子与单词双层高亮，不向网页注入破坏排版的标签，兼容各类复杂单页应用。
- **指哪读哪，句中实时调速调音。** 点击页面任意句子即刻从该处开读；`0.5×–3×` 语速与 `0–150%` 音量（本地模型与云端音频支持增益放大）对当前正在朗读的这一句立即生效。
- **内置学术友好型 PDF 阅读器。** 支持一键接管在线 PDF（含 `arxiv.org/pdf/…` 等无后缀论文链接）或打开本地加密/普通 PDF，第 1 页解析完成即刻开读；自动过滤 `arXiv` 侧边栏水印与乱码字形、修复跨行软断行、保护 `Fig. 1` 与小数点不被误切断句，并支持缩略图、目录大纲与全文搜索。
- **切走标签页不断播，配合智能滚动与置顶字幕窗。** 切换到其他标签页工作时朗读持续进行；页面自动跟随朗读位置滚动，一旦手动翻阅即自动暂停并浮现**回到朗读位置**按钮；还可弹出基于 Document Picture-in-Picture 的**全局置顶字幕小窗**。
- **真正开箱即用。** 默认使用系统/浏览器内置语音，无需注册账号、无需配置 API 密钥、无需联网。

## 三种朗读音源

| | 所需条件 | 隐私边界 | 逐词高亮 |
|---|---|---|---|
| **浏览器语音** | 无 | 完全本地 —— 调用操作系统自带语音合成 | 支持（来自浏览器词事件） |
| **本地语音（浏览器内运行）** | 一次性下载 `325.5 MB` | 完全本地 —— 在浏览器内推理，文本不出本机 | **支持（基于模型底层发音帧长实测对齐）** |
| **云端语音服务** | 你自己的 API 密钥 | 从浏览器直连你选定的服务商，无中间服务器 | **支持时间戳的服务可逐词高亮**，其余整句高亮 |

### 本地运行（Kokoro 82M）

在「模型」标签页一次性下载 **Kokoro 82M**（`FP32` 全精度权重，`325.5 MB`，Apache-2.0 许可），即可离线使用 **41 个音色**，覆盖英语（`en-US`、`en-GB`）、中文（`zh-CN`）与日语（`ja`）。各音色文件在首次被选中时按需下载。

前端文本处理运行在由 Rust 编译的独立 WebAssembly Worker（`crates/phonemize`）中：内置中英日 WeText FST 数字/日期正则化、中文结巴分词 + 普通话三声变调与儿化音规则、日语 `lindera` UniDic 形态素解析以及英语 CMU 词典 + NRL 规则。音素跨度与 `Kokoro-82M-timestamped` 模型的逐 Token `durations` 输出精确对齐，在**完全断网、零 API 成本**下即可获得真实的逐词高亮体验。

支持自动探测 **WebGPU** 显卡加速或回退至 **WASM（CPU）**，下载源可选**自动（推荐）**、**Hugging Face**、**ModelScope（魔搭，国内免代理直连）**或**自定义镜像**（支持 `http://` 与 `https://`）。

<img src="assets/panel-models.png" width="320" alt="Models 标签页：下载源、支持逐词高亮的 Kokoro 82M FP32 模型与运行设备">

### 云端语音服务（自带密钥 BYOK）

填入你自己的 API 密钥，即可从浏览器直接调用以下服务：

- **阿里云百炼（DashScope）** —— 支持 `CosyVoice`（v3 及之后模型自动开启词级时间戳）与 `Qwen-TTS`，可选中国大陆（`cn-beijing`）或新加坡（`ap-southeast-1`）地域
- **火山引擎豆包 TTS** —— 支持 `seed-tts-1.0`（返回词级时间戳）与 `seed-tts-2.0`（整句高亮）
- **OpenAI 兼容接口** —— 支持任意 `/v1/audio/speech` 端点，包括本地或内网部署的 **Kokoro-FastAPI**（可选开启 `/dev/captioned_speech` 获取词级时间戳，并支持自定义请求头）
- **ElevenLabs** —— 通过 `with-timestamps` 端点实现逐词高亮
- **Azure 语音** —— 基于 Speech SDK WebSocket 流式合成并返回词边界时间戳

所有密钥仅保存在本机 `chrome.storage.local` 中。内置**本地音频缓存**（默认开启，上限可选 `50 / 100 / 200 / 500 MB`，默认 `200 MB`），重复回听相同句子时零延迟即时播放，不重复消耗额度，并支持查看用量与一键清空。

<img src="assets/panel-settings.png" width="320" alt="Settings 标签页：语音服务列表">

## 阅读 PDF 与学术论文

由于 Chrome 内置 PDF 查看器是封闭插件、无法被扩展直接提取高亮，SayLoud 内置了基于 **EmbedPDF（PDFium WebAssembly）** 的独立阅读器页面。

![在 SayLoud 中朗读 PDF](assets/pdf.png)

支持三种打开方式：

1. **在任意已打开的 PDF 标签页点击 SayLoud 图标** —— 不仅支持 `.pdf` 结尾的链接，也能自动识别 `https://arxiv.org/pdf/1706.03762` 这类无扩展名的论文页面。
2. **在「设置」中开启「在 SayLoud 中打开 PDF」** —— 通过动态规则自动将网页中的 `http(s)` PDF 链接重定向至 SayLoud 阅读器。
3. **直接选择本地 PDF 文件** —— 在阅读器内通过文件选择器打开本地文档（支持输入密码解锁加密 PDF）。

PDFium 每解析完一页就会立即增量追加到播放引擎，因此百页长论文在第 1 页加载完成时即可立刻开读。分句前会自动清理 `arXiv` 页边垂直水印与未映射字形乱码、合并跨行软换行、保护缩写与数字小数点，并将高亮框精确裁剪至句子边界。受限于 PDF 文本流固有顺序，双栏排版页面在跨栏处可能偶发读串，阅读器顶部会如实提示。

## 使用指南

1. 打开网页或 PDF，点击工具栏中的 **SayLoud** 图标。在你主动点击之前，扩展不会向任何网页注入脚本。
2. 点击右侧控制条的播放键，或直接点击正文中的任意一句话开始朗读。
3. 打开侧边栏面板：在**朗读**标签页查看朗读进度、调节音量/语速与**自动滚动**开关；在**设置**标签页搜索并切换音色（支持词级高亮的音色带有标记）、切换界面语言（**English**、**中文**、**日本語** 或跟随浏览器）、管理音频缓存以及开启自动接管 PDF。

<img src="assets/panel-reading.png" width="320" alt="Reading 标签页：音量、语速、自动滚动与当前朗读会话进度">

点击控制条上的字幕按钮，即可打开始终置顶的浮动字幕小窗，在写代码或记笔记时同步查看当前句与逐词进度：

<img src="assets/caption.png" width="420" alt="置顶字幕小窗：显示当前朗读句子与句序">

## 隐私与权限

SayLoud 没有后端服务器、没有账号体系、不收集任何遥测或统计数据。

- **安装时零全站访问权限。** 构建期自动剥离 `<all_urls>` 权限，日常仅在你点击图标时通过 `activeTab` 作用于当前标签页。
- **本地模式完全离线。** 浏览器语音与本地 Kokoro 82M 模型的朗读文本永远不会离开你的电脑（下载模型时仅向你选定的镜像站请求静态权重与词典文件）。
- **最小化按需授权。** 仅在两种可选场景下才会向你动态申请站点权限：① 配置火山引擎豆包时请求 `openspeech.bytedance.com`（因其 CORS 预检未放行 `X-Api-Key`）；② 开启「在 SayLoud 中打开 PDF」自动接管开关时请求 `http(s)` 重定向权限（关闭开关时会自动归还权限）。

完整说明请参阅 [PRIVACY.md](PRIVACY.md)。

## 安装与构建

需要 **Chrome 116 或更高版本**。

推荐从 [Chrome 应用商店](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh) 安装，支持自动更新。

如需体验尚未上架的预览版或自行构建的版本，可安装打包好的 zip：

1. 打开 `chrome://extensions`，开启右上角**开发者模式**。
2. 前往 [Releases 页面](https://github.com/hr3lxphr6j/sayloud/releases) 在 **Assets** 下下载 `sayloud-<version>-chrome.zip`，直接拖入 `chrome://extensions` 页面即可（或解压到固定文件夹后点击**加载已解压的扩展程序**，选择包含 `manifest.json` 的目录）。

从源码构建需要 Node.js 22+、pnpm 9+、带 `wasm32-unknown-unknown` 目标的 Rust 工具链以及 `wasm-pack`，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

MIT。项目架构、测试套件与多语言音素管线说明详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [`crates/phonemize/README.md`](crates/phonemize/README.md)。
