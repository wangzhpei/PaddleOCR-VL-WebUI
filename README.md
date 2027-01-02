**English** · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md)

# PaddleOCR-VL WebUI: Turn scanned and foreign-language PDFs into clean, usable drafts

Drop in a PDF and this tool recognizes the text, translates it, and puts everything you need in one local webpage: comparing against the original page while fixing typos, searching keywords, bookmarking favorite passages, and exporting finished documents—without hopping between five different programs.

> When using local recognition and local translation, everything runs on your own computer and your books, archives, and papers are not uploaded to any server. If you choose online recognition or online translation, the relevant pages or text are sent to the provider you selected.
>
> An independent third-party tool. Not an official PaddleOCR product, and not affiliated with Baidu or the PaddlePaddle team.

## What it's good for

- **Turning scanned books, archives, genealogy records, and old documents into editable text**: page-by-page recognition of body text, formulas, and tables that stays easy to check against the scan.
- **Fixing typos while looking at the original page**: click a text block and its position lights up on the page image; edit and press Enter to save.
- **Reading foreign-language documents side by side**: translate block by block or translate the whole document; keep names and technical terms consistent with your own glossary.
- **Collecting excerpts and quotes from foreign literature**: star any good paragraph with one click, review them together in the Starred list, and export a side-by-side PDF with page screenshot, source text, translation, and terms.
- **Searching keywords across a whole book—or a whole folder**: search several keywords at once, see every match, and jump straight to that passage.

## Install and open in 3 steps (Windows 10 / 11, 64-bit)

1. Go to [Releases](https://github.com/wangzhpei/PaddleOCR-VL-WebUI/releases/latest) and download `PaddleOCR-VL-WebUI-Windows-v2.1.45.zip`.
2. **Extract the whole zip into a regular folder first** (for example `D:\Tools\PaddleOCR`—don't double-click files inside the zip window).
3. Double-click **`一键启动.bat`** (One-click Start):
   - **First run**: it automatically detects your GPU and network and installs all dependencies and recognition models (about 10–40 minutes). **You do not need to install Python or run as Administrator.** Just keep the window open; the browser opens by itself when it finishes.
   - **Every time after that**: double-click the same `一键启动.bat` and it opens <http://127.0.0.1:7860> right away.

**What you need**
- Windows 10 or 11 (64-bit) and about **15 GB** of free disk space.
- **For local recognition**: an **NVIDIA GPU with at least 8 GB of VRAM** is required (8 GB is the minimum—below 8 GB local recognition cannot run).
- **No NVIDIA GPU (or under 8 GB VRAM)**: local recognition cannot run, but **online recognition works**—select **Online · PaddleOCR-VL-1.8** in **Settings** and enter a Baidu Access Token. All other features work normally (see FAQ below).
- **Translation works with or without a GPU**: you can use local translation (model runs on your PC) or online translation (your own translation API key), and switch anytime in **Settings**.

## Everyday tasks: where to click

The top bar has buttons for Help, Multi-keyword search, Review center, Image gallery, ★ Starred list, and Download. Above the main area you can switch between the **Parsed result / Markdown / Full translation** tabs.

| What you want to do | How to do it |
| --- | --- |
| Import files | Drag PDFs or images into the left file list; they are recognized in a queue with live progress |
| Fix misrecognized text | Click a text block on the **Parsed result** tab; its position is highlighted on the page image. Edit and save |
| Focus on suspicious passages | Open **Review center** and go through flagged items one by one. Click **Locate** to jump straight to that block on the original page, with a blue outline for 10 seconds |
| Read the full translation | Switch to **Full translation**: source and translation sit side by side. Only star and verify-translation controls are shown here, keeping it clean |
| Bookmark good sentences | Click **☆ Star** on a paragraph. **Starred paragraphs are highlighted in bright golden yellow** across the whole block |
| Organize bookmarks | Open **★ Starred list**: sort by newest first, page order, or oldest-added first. Use the top-left dropdown to view bookmarks from the current file or from an entire folder of books |
| Remove or restore a star | Click **Cancel star** to unstar; if you change your mind, click **Restore star** (there is also a trash bin inside the Starred list) |
| Confirm a translation | Once a translation looks right, click **Verify translation**—a green "Verified translation" badge appears on the left. Original-text checking and translation verification are tracked separately |
| Search several keywords at once | Click **Multi-keyword search**. Choose scope: current file or a whole folder. Results also have **Locate** to jump to the exact block |
| Pick out illustrations | Open **Image gallery** to filter and export selected illustrations as a PDF |
| Export finished work | Click **Download** (top right) for Word, Markdown, Markdown with images, JSON, etc. Starred items and search results can also be exported as a formatted side-by-side PDF (page screenshot + source text + translation + terms) |

## Little touches that save you time

- **"Locate" finds the exact block, not just the page**: even on a dense page it scrolls to the paragraph and outlines it in blue for 10 seconds (opening another window clears it immediately, so it never sits on top of a dialog).
- **Clicking in Full translation never jumps your place**: starring or verifying translation stays right where you are reading.
- **Each block is translated only once**: manual translation, full-document translation, and auto-translate-before-export all share the same cached translation—no double-charging on online quotas.
- **Original term names in parentheses**: the toggle sits at the top of **Proofreading tools → Glossary**. Switching it on or off asks whether to update already-translated blocks in the current document—updating only edits the parentheses without re-translating (no credits used), and choosing to keep old translations leaves them untouched.
- **View several books at once**: both the Starred list and Multi-keyword search let you pick a folder in the scope dropdown.
- **Easy upgrades later**: when a new version comes out, double-click `update.bat`. Only program files are replaced—your imported files, results, stars, glossaries, and settings are kept.

## FAQ

**Dependency download is slow or drops halfway?**
Run `一键启动.bat` again first (completed steps are skipped). If it keeps stalling on the same mirror, Shift-right-click empty space in the folder → open PowerShell/Terminal there and run `cmd /c "install.bat intl"` (overseas) or `cmd /c "install.bat cn"` (mainland China) to pick sources for that region. You can also delete `net.env` in the folder and rerun to re-test sources.

**No NVIDIA GPU, an AMD GPU, or less than 8 GB VRAM?**
Local recognition cannot run (it requires an NVIDIA GPU with 8 GB+ VRAM), but **online recognition works fine**: in **Settings** (top right), set the recognition engine to **Online · PaddleOCR-VL-1.8** and enter a PaddleOCR Access Token (free from Baidu AI Studio; the Settings panel includes the link—20,000 pages per model per day free). Proofreading, search, stars, and export all work as usual.

**Translation can be local or online**: the local translation model runs on your PC at no per-page cost, or you can enter your own Baidu / DeepL / Google / OpenAI-compatible API key for online translation. Switch between them in **Settings**—independent of which recognition engine you use.

**Out of memory (CUDA out of memory)?**
Local recognition requires at least 8 GB of VRAM. If your GPU is around 8 GB and other apps are using VRAM, close GPU-heavy programs and try again. If your GPU has less than 8 GB VRAM in total, local recognition cannot run—switch recognition to **Online · PaddleOCR-VL-1.8**; you can still choose local or online translation.

**Antivirus warning?**
The package bundles a local runtime and a local translation engine, which some antivirus tools flag. Add the entire extracted folder to your antivirus allowlist, then double-click `一键启动.bat` again.

**Where is my data, and how do I back up or uninstall?**
Everything you import and create stays inside this folder (such as `webui\uploads` and `webui\results`) on your own computer. To back up, copy the whole folder. To uninstall, close the running window and run `uninstall.bat` (or just delete the folder). It writes nothing to the registry and installs no background service.

For more details, see `使用说明.txt` (Chinese user guide) inside the package.

---

## License & credits

- Source code is released under the [MIT License](LICENSE); recognition is powered by [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR).
- This is an independent third-party wrapper, not an official PaddleOCR product. Recognition and translation quality depend on scan quality and original layout—please verify important content against the original image.

If this tool saves you time, you are welcome to buy the author a coffee (completely optional):

<table align="center"><tr>
<td align="center"><b>WeChat Pay</b><br><img src="docs/Wechat.jpg" width="220"></td>
<td align="center"><b>Alipay</b><br><img src="docs/Alipay.jpg" width="220"></td>
</tr></table>
