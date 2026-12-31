# HDZero Quad Viewer Web Flash

在浏览器中通过 **WebUSB** 自定义并刷写 **HDZero Quad Viewer（大飞手）** FPGA 开机图。

所有图片处理、固件识别、备份校验和 CH341A SPI 通信都在本机浏览器内完成，**不上传任何图片、固件或备份**。本仓库不包含任何官方或第三方固件二进制文件（`.bin`）。

> [!CAUTION]
> **严正声明 / 免责声明（使用前必读）**
>
> 尽管本工具内置双读一致校验、强制本机备份落盘、芯片写保护检测与写后全量回读（在正常供电与连线条件下极难导致设备变砖），但刷写硬件 Flash 本身存在固有风险。
>
> **任何因本程序问题、操作中断、供电不稳、驱动或数据线异常、硬件批次差异等原因导致的设备无法启动（变砖）、硬件损坏或数据丢失，均由使用者自行承担全部风险，项目作者及贡献者不承担任何直接、间接或连带责任。** 继续下载、编译或使用本工具即视为您理解并同意本声明及 [AGPL-3.0](./LICENSE) 免责条款。

> **English summary below** — jump to [Quick Start (English)](#quick-start-english).

---

## 功能与支持范围

| 固件版本 | 读取与双读校验 | 备份落盘与逐字节核对 | 浏览器编辑与离线预检 | WebUSB 刷写与全量回读 | 实机验证状态 |
| --- | --- | --- | --- | --- | --- |
| **LongXL V10（27 块，绿色调色板）** | 支持 | 支持 | 支持 | 支持（单块 `0x140000`） | **已通过真实 Edge WebUSB 刷写、27 块回读与实机亮屏验证** |
| **原厂 / V5 / V9 → V10 首次安装** | 支持 | 支持（V9 仅留档，不可刷回） | 支持 | 支持（需自备原版 `longxl.bin`） | 逻辑与单元测试已覆盖；首次换模板改动多块，请在备机操作 |
| **0000106d（28 块，白色开机图）** | 支持 | 支持 | 支持 | 支持（4 KiB 扇区局部擦写） | 已完成原生 `libusb` 实机回读与亮屏；WebUSB 实机刷写为实验阶段 |

### 编辑器特性
- 支持直接拖入静态 **PNG / JPEG / WebP**（最大 12 MiB）或输入自定义文字呼号。
- **16:9（1280 × 720）整屏实时画布**：标出 `1136 × 160` 硬件有效区，支持按住图层直接拖动、居中吸附辅助线、四角手柄拖拽缩放、一键 `铺满有效区` / `居中` 及 `1:1` 像素查看。
- **两层渲染 + Web Worker 后台编码**：拖动和缩放 60fps 实时刷新不闪黑，真实硬件 RLE/帧编码在后台线程执行，不卡主界面。
- V10 支持 `多阶绿`（61 色调色板动态规划拟合）与 `纯色绿` 两种模式；106D 自动切换为白色前景模式。
- 内置「使用说明」与 `1136 × 160` 有效显示区超界提醒，帮助新手避开截断与连线问题。

### 开源社区版 vs FPV Super App 正式在线版

本仓库面向熟悉 Git / Node.js 的技术玩家，提供基于传统 V10 绿色与 106D 白色开机图的开源本地刷写基础版。

如果你不想折腾本地环境，或者希望直接刷入**彩色队标/品牌 Logo**，后续可直接关注 **FPV Super App 官方在线版**（按次小额付费，开箱即用）：

| 对比项 | 本开源仓库（AGPL-3.0） | FPV Super App 在线版（商业托管） |
| --- | --- | --- |
| 运行方式 | 需本机克隆代码并 `npm run dev` 启动 | 浏览器打开即用，免安装配置 |
| 色彩支持 | V10 传统绿色（多阶绿 / 纯色绿）、106D 白色 | **真 60 色原图全彩自适应调色板**（原图什么颜色出什么颜色） |
| 队标图片处理 | 需自行处理白底与透明镂空 | 自动识别白底、深色镂空徽章补内白、铺白底与反色 |
| 读取与刷写体验 | 标准保守 `256 B` SPI 读写 | 持续更新最新提速读取、区块可视化进度与新手引导 |

---

## 环境与硬件要求

1. **浏览器**：桌面版 **Chrome** 或 **Edge**（必须通过 `http://localhost` 或 `https://` 打开，WebUSB 仅在安全上下文可用；Firefox / Safari 不支持 WebUSB，但仍可导入本地备份做离线预览）。
2. **供电与连线**：
   - 给 Quad Viewer **独立供电**；
   - 使用**可传输数据的 USB-C 数据线**直连电脑（不要只用充电线）；
   - 一次只连接一台 Quad Viewer，关闭其他占用 CH341 的刷写软件。
3. **系统驱动**：
   - **macOS**：通常无需额外驱动；若无法连接，先退出正在访问 CH341 的命令行或客户端工具。
   - **Windows**：原厂 CH341 串口/并口驱动可能会抢占 USB 接口导致浏览器报访问失败。请先关闭占用 CH341 的软件；如仍提示无法访问，可用 [Zadig](https://zadig.akeo.ie/) 将设备 `USB UART-LPT`（VID `0x1A86` / PID `0x5512`）临时切换为 **WinUSB** 驱动（切完后再用原厂 Windows 工具时需换回原厂驱动）。

---

## 快速开始

需要 **Node.js 20+**（推荐使用 `npm` 或 `pnpm`）：

```bash
git clone https://github.com/LongXL6/hdzero-quad-viewer-web-flash.git
cd hdzero-quad-viewer-web-flash
npm install
npm run dev
```

打开终端显示的本地地址（默认 `http://localhost:5173`）即可使用。

### 常用命令

```bash
npm run dev        # 启动本地开发服务器
npm test           # 运行全部协议、镜像、编码与工作流单元测试
npm run typecheck  # TypeScript 类型检查
npm run build      # 生产构建（输出到 dist/）
npm run preview    # 本地预览生产构建结果
```

> 可选硬件归档回放测试：若你在本机保存有实机前后镜像，可通过环境变量 `HDZERO_106D_FIXTURES`、`HDZERO_V10_BEFORE`、`HDZERO_V10_AFTER` 启用对应的回放测试用例。

---

## 标准使用流程

1. **连接并只读检查**：给大飞手独立供电并接上 USB-C，点击「连接并读取」，在浏览器弹窗中选择 `USB UART-LPT`。工具会校验 W25Q128JV 芯片 ID（`EF 40 18`），连续独立读取两次 FPGA 固件区并确认逐字节一致。
2. **保存并核对原始备份**：点击「保存备份」，使用**新文件名**将备份保存到本机。浏览器会立即回读刚写入的 `.bin` 文件并逐字节比对；未通过备份校验不会解锁后续写入步骤。
3. **编辑开机图**：拖入图片或输入呼号，直接拖动调整位置、拉动右下角手柄缩放或点击「铺满有效区」。确认无误后点击「核对并准备刷写」。
4. **对比并确认刷写**：在整屏画布上直接切换「新开机图 / 原开机图」核对画面，检查改动块数与地址，勾选确认框后点击「确认刷写」。
5. **全量回读与上电检查**：写入完成后工具自动回读全部 27 块（V10）或 28 块（106D）并释放 USB。待页面提示回读一致后，拔下 USB、断电重新上电，确认大飞手开机画面，并妥善保存原始备份（也可导出 JSON 校验记录）。

---

## 安全边界与重要说明（请务必阅读）

- **读写范围**：本工具**仅读写 FPGA Flash 的开机图/配置区**（V10 为前 27 × 64 KiB，106D 为前 28 × 64 KiB），不触碰 5680、8339 或芯片其余区域。
- **写前门禁**：每次写入前都会重新核对本机备份文件、芯片 JEDEC ID（`EF 40 18`）、W25Q128JV 状态寄存器写保护位（`SR1` / `SR2` / `SR3`，绝不擅自清除保护位）以及片内当前字节与备份完全一致。
- **无法恢复半写入状态**：一旦开始擦除后发生断电、拔线、休眠或 USB 通信中断，页面会立即锁定（`WriteInterrupted`）。**网页端只能恢复仍可识别的完整固件，不能修复写入中断的半擦写状态。** 如遇中断：
  1. **保持供电和 USB 连接**，不要重启、刷新或盲目重试；
  2. 保存页面上的中断记录和报错信息，保留原始 `.bin` 备份；
  3. 使用原生 CH341 / `libusb` 编程工具先只读检查，再写回原始备份。
- **不包含固件**：本仓库只包含开源前端与校验代码，不提供、不分发任何 HDZero 原厂固件或第三方修改版 `.bin`。

---

## 常见问题（FAQ）

**1. 浏览器提示“无法访问设备”或找不到 `USB UART-LPT`？**
- 先确认 Quad Viewer 已**独立供电**（仅插 USB-C 无法读到 FPGA Flash）。
- 换一根确认能传数据的 USB-C 线直连电脑主板接口，尽量绕开未供电的拓展坞。
- 关闭其他正在占用 CH341 的刷写工具或串口工具。
- **Windows**：若原厂 CH341 驱动占用接口，用 [Zadig](https://zadig.akeo.ie/) 勾选 `Options -> List All Devices`，选中 `USB UART-LPT`（`1A86:5512`）安装 `WinUSB`。以后若要换回原厂 Windows 工具，在设备管理器中卸载该 WinUSB 设备并重装 CH341 原厂驱动即可。

**2. 提示“当前尺寸会丢失笔画”或“超过 4095 段”怎么办？**
- Quad Viewer 硬件开机图使用定长 RLE 编码，最多容纳 4095 个色段且不允许 1 像素孤立点。
- 把右下角缩放手柄稍微往里拖小一点，或在 V10 模式下切换为 **纯色绿**，段数通常会大幅下降。

**3. 刷完想恢复成原来的开机图怎么办？**
- 重新连接设备并完成只读检查与备份后，展开右侧面板底部的「从备份恢复」，选择你之前保存的原始 `.bin` 备份文件即可按原样刷回（注意：V9 备份仅供留档，不支持刷回 V9，可恢复原厂 `stock.bin` 或 V10 备份）。

**4. 为什么仓库里没有 `longxl.bin` 或 `stock.bin`？**
- 为尊重原厂与第三方固件版权，本仓库不分发任何 `.bin` 固件文件，只提供开源编辑器、WebUSB 驱动与校验逻辑。已有 V10 的设备直接换图无需外部 `.bin`；从原厂 / V5 / V9 首次升级 V10 时，请在本地选择你自己的原版 `longxl.bin`。

---

## 目录结构

```text
src/
├── Flasher.tsx            # 主流程状态机（连接 → 备份 → 编辑 → 确认 → 写入/回读）
├── FlashPanels.tsx        # 连接、备份、差异摘要与校验记录面板
├── LogoEditor.tsx         # 16:9 实时拖动图层编辑器 + Web Worker 调度
├── index.css              # 深色界面样式与基础变量
└── _lib/
    ├── ch341.ts           # WebUSB CH341A SPI4 驱动与 GPIO 选通
    ├── flash.ts           # W25Q128JV 双读、写保护检查、块/扇区擦写与全量回读
    ├── images.ts          # V10 / 原厂 / V5 / V9 镜像识别与变更范围门禁
    ├── logo.ts            # V10 61 色调色板 RLE 编码、解码与可见性检查
    ├── logo-frames.ts     # V10 35 字节 FPGA RAM 帧位映射与 CRC16
    ├── logo106d.ts        # 0000106d 白色开机图编码与帧映射
    ├── preflight106d.ts   # 106D 备份解析、校验与 4 KiB 扇区范围校验
    ├── logo.worker.ts     # 后台 Web Worker 编码入口
    ├── backup.ts          # File System Access API 落盘与逐字节回读校验
    ├── input.ts           # 静态图片头校验（PNG/JPEG/WebP 尺寸与 CRC）
    ├── workflow.ts        # 统一连接、规划与受控写入工作流
    └── *.test.ts          # 协议、编解码、备份与安全门禁单元测试
```

---

## Quick Start (English)

A browser-based **WebUSB** boot-logo editor and FPGA flasher for **HDZero Quad Viewer**. All image encoding, firmware verification, backup checking, and CH341A SPI transfers run locally in your browser. No firmware binaries (`.bin`) are bundled in this repository.

### Requirements
- Desktop **Chrome** or **Edge** over `http://localhost` or `https://` (WebUSB requires a secure context).
- Power the Quad Viewer **independently** and connect it with a **data-capable USB-C cable**.
- On **Windows**, close any software using the CH341 device; if WebUSB still fails to claim the interface, use [Zadig](https://zadig.akeo.ie/) to switch `USB UART-LPT` (`1A86:5512`) to **WinUSB**.

### Run Locally

```bash
git clone https://github.com/LongXL6/hdzero-quad-viewer-web-flash.git
cd hdzero-quad-viewer-web-flash
npm install
npm run dev
```

Run the unit test suite and production build:

```bash
npm test
npm run typecheck
npm run build
```

### Disclaimer (Please Read Carefully)
> [!CAUTION]
> Although this tool enforces double-read verification, mandatory local backup verification, write-protection checks, and full readback verification (making bricking very unlikely under stable power and USB connection), flashing hardware flash memory always carries inherent risk. **Any device bricking, malfunction, hardware damage, or data loss caused by bugs in this software, power/USB interruption, driver/cable issues, or hardware differences is solely at your own risk; the authors and contributors assume no liability whatsoever**, in accordance with the [AGPL-3.0](./LICENSE) warranty disclaimer.

### Open-Source vs Hosted Version
This AGPL-3.0 repository provides the community self-hosted foundation for traditional V10 green and 106D white boot logos. For non-technical pilots who want zero local setup, **true 60-color full-color adaptive palettes**, automatic logo cutout/background cleanup, and the latest flashing speedups, see the hosted **FPV Super App** web flasher (paid per flash).

### Verification & Safety Notes
- **LongXL V10 (27 blocks, green palette)**: verified end-to-end on real hardware via Edge WebUSB (double read, verified disk backup, single-block `0x140000` flash, full 27-block readback, and on-screen confirmation).
- **0000106d (28 blocks, white logo)**: readback/screen verified via native `libusb`; WebUSB flashing is currently marked experimental for test units.
- **No in-browser brick recovery**: if power or USB is lost after erase starts, keep power connected and recover using your verified `.bin` backup with a native CH341/`libusb` programmer.

---

## 开源协议 / License

本项目采用 **GNU Affero General Public License v3.0 (AGPL-3.0)** 协议开源，完整条款见 [LICENSE](./LICENSE)。

- 你可以自由地下载、修改并在本地编译运行，为自己的设备刷写开机图；
- 如果你修改本项目并通过网络对外提供服务（例如架设在线刷写网站），须遵守 AGPL-3.0 条款开放相应的完整源代码；
- 本软件按“原样”提供，不附带任何明示或暗示的担保，刷写硬件固件存在风险，请务必妥善保存原始备份。
