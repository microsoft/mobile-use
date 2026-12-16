# iOS 免签名 USB 真机操控与 MCP Tooling 可行性调研方案

## 1. 背景与目标

`mobile-use` 当前已具备面向 Android 真机的成熟多平台 MCP 服务框架（`MultiPlatformMobileService`），并包含一个实验性的 iOS 17+ 适配器（见 [`docs/ios-mvp.md`](./ios-mvp.md)）。

当前实验性 iOS 适配器的核心痛点在于**依赖用户手工签名 WebDriverAgent（WDA）**：
- 默认 Managed USB 模式通过自研 `usbmux` 隔离桥配合外部 `go-ios v1.3.2` 启动 userspace tunnel、挂载开发者镜像并运行用户预先签名的 `.xctrunner` IPA；
- 个人免费 Apple ID（Free Provisioning）签名每 **7 天过期**，需反复重签与重装；
- `src/ios/wda.ts` 当前硬校验 `isSimulator: false`，仅限已签名 WDA 真机链路。

**本方案调研目标**：
面向安装了最新 Xcode 的 macOS 宿主环境，通过 **一根 USB 数据线连接 iPhone 真机**，设计并演进一套 **完全免用户代码签名（0 Apple 证书配置、0 WDA/IPA 安装、无 7 天过期）** 的 MCP Tooling 操控方案；主攻最新 **Xcode 27 + iOS 27+** 真机，尽可能向下兼容近几代存量 iOS 版本（iOS 18 ~ iOS 26），同时严格满足开源许可证与 Apple EULA 合规要求。

---

## 2. 总体可行性结论

**完全可行。**

1. **最新系统主路径（Xcode 27 + iOS 27+ 真机）**：依托 Apple 官方开发者镜像（DDI，连线自动由 Apple 官方签名挂载，无需用户开发者签名）新增的 `CoreDevice` 原生 `dtuhidd`（UniversalHID）与 `displayservice` / `axAuditDaemon` 服务，**仅凭一根 USB 数据线即可实现 100% 免签名的全能力操控**（任意坐标点击、滑动、边缘手势回桌面、文本输入、原生无障碍 UI 树读取、60fps 截图与 MP4 录屏）。
2. **存量系统向下兼容路径（iOS 18 ~ iOS 26 真机）**：由于旧版 DDI 不含 `dtuhidd` 触控守护进程，可通过 **“纯 USB 语义降级模式（`CoreMediaIO` 画面 + `axAuditDaemon` 读树与控件激活）”** 或 **“USB + Mac `CoreBluetooth` 模拟蓝牙 BLE HID 混合模式（补齐任意坐标滑动与按键）”** 实现免签兼容。
3. **补充对比（iOS Simulator 场景）**：若用户处于本机开发态无需真机硬件特性，Simulator 天然免签，结合 `xcrun simctl` 与本机 `xcodebuild` 免签编译缓存（或模拟器原生框架）即可零门槛闭环。

---

## 3. License 与法务合规审查（红线隔离）

`microsoft/mobile-use` 仓库采用 **MIT License**，方案选型必须同时满足**开源协议兼容性**与 **Apple Xcode EULA 合规性**。

### 3.1 第三方开源项目许可证排查

| 项目 / 工具 | 当前许可证 | 能力范围 | 合规结论与处理策略 |
| :--- | :--- | :--- | :--- |
| `cameroncooke/AXe` | **GPL-3.0**（已由早期 MIT 变更） | Simulator 与真机 CLI 控制 | ❌ **强传染协议，严禁内嵌、链接或参考其源码** |
| `doronz88/pymobiledevice3` | **GPL-3.0** | DDI / Lockdown / `axAuditDaemon` | ❌ **强传染协议，严禁内嵌或抄袭源码** |
| `jqssun/darwin-bt-remote` | **AGPL-3.0** | macOS CoreBluetooth BLE HID 模拟 | ❌ **强传染协议，严禁内嵌或抄袭源码** |
| `tddworks/baguette` | **Apache-2.0** | Simulator + CoreDevice 真机触控/投屏/AX | ✅ **宽松协议，与 MIT 兼容**（协议与架构可合法参考） |
| `ipbtools/ipb` | **MIT** | CoreDevice `dtuhidd` + `devicectl` + AX | ✅ **宽松协议，与 MIT 完全兼容** |
| `danielpaulus/go-ios` | **MIT** | 跨平台隧道、DDI、`axAuditDaemon` | ✅ **宽松协议，外部二进制调用合规** |
| `facebook/idb` | **MIT** | Simulator `CoreSimulator` 桥接 | ✅ **宽松协议，与 MIT 完全兼容** |
| `appium/WebDriverAgent` | **BSD-3-Clause** | XCTest HTTP Runner | ✅ **宽松协议，保留版权声明即可** |

### 3.2 Apple Xcode EULA 合规架构

- **合规红线**：严禁将 Xcode 自带的专有框架二进制（如 `CoreDevice.framework`、`UniversalHID.framework`、`XCUIAutomation.framework`）或内嵌了这些框架的预编译 `.xctrunner` 包随插件/npm 仓库直接打包再分发。
- **合规实现路径**：
  1. **仓库仅分发 100% 自研 MIT Swift 源码**（轻量级 `ios-usb-bridge` 守护进程源码）与 Node.js MCP Server 代码；
  2. 在用户已安装 Xcode 的 Mac 上，首次运行 `mobile_doctor` 时调用本机 `swiftc` 编译生成本地可执行缓存（如 `~/.mobile-use/bin/ios-usb-bridge`）；
  3. 运行时通过 `dlopen` / `dlsym` 动态加载用户本机合法安装的 `/Library/Developer/PrivateFrameworks/CoreDevice.framework`，并调用系统公开框架（`CoreMediaIO`、`AVFoundation`、`CoreBluetooth`）及系统自带 `xcrun devicectl`；
  4. **关于蓝牙 BLE HID**：遵循 Bluetooth SIG 公开的 HOGP（HID over GATT Profile, UUID `0x1812`）标准规范，基于 Apple 公开 API `CBPeripheralManager` 独立编写自有 MIT 代码，彻底避开 AGPL 第三方实现；
  5. **关于私有框架调用**：Apple 私有 API 限制仅适用于提交 App Store 审核的分发应用，本地开发调试工具动态加载本机 Xcode 框架属于业界标准合规实践（同 Meta `idb`、Sentry `XcodeBuildMCP`）。

---

## 4. 全景免签方案对比与选型

在确定主架构前，对所有潜在的真机免签技术路线评估如下：

| 路线 | 适用系统 | 原生 UI 树 | 任意坐标滑动 | 真机录屏 | 用户在设备端的操作 | 主要局限 |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| **A. CoreDevice `dtuhidd` + DDI** | iOS 27+ / Xcode 27+ | ✅ | ✅ | ✅ | USB 点信任 + 开开发者模式 | 旧版 iOS (<27) 的 DDI 无 `dtuhidd` |
| **B. DDI `axAuditDaemon` + `CoreMediaIO`** | iOS 17+ / Xcode 15+ | ✅ | ❌ (仅控件激活) | ✅ | USB 点信任 + 开开发者模式 | 无任意像素滑动手势与自绘 Canvas 点击 |
| **C. USB 采集 + Mac BLE HID 键鼠** | iOS 13+ | ➕ (可叠路线B) | ✅ | ✅ | USB 点信任 + 蓝牙点一次配对 + 开辅助触控 | 首次需手动蓝牙配对，指针需做边界校准 |
| **D. macOS `iPhone Mirroring.app` 操控** | iOS 18+ / macOS 15+ | ❌ (仅视觉/OCR) | ✅ | ✅ | 同 Apple ID 确认镜像 + Mac 辅助功能权限 | 强绑同一 Apple ID，且占用 Mac 前台焦点窗口 |

**最终选型结论**：排除抢占 Mac 前台且强绑同账号的路线 D，采用 **路线 A（iOS 27+ 主路径） + 路线 B/C（iOS 18~26 自动降级/增强路径）** 的统一架构。

---

## 5. 技术架构设计

### 5.1 分层架构图

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                         AI Client / GitHub Copilot                      │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ MCP over stdio
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│         Node.js MCP Server (MultiPlatformMobileService 统一契约)         │
│  - 复用现有 Target Token 生命周期、Observation 120s 时效与 Screen Guard   │
│  - 新增 CoreDeviceIosService (替代或并列于原 WdaClient 后端)               │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ 本地长连接 NDJSON (stdio / Unix Socket)
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             ios-usb-bridge (自研轻量 Swift 驻留守护进程, MIT)              │
├──────────────────────┬─────────────────────────┬────────────────────────┤
│ 1. 屏幕与录屏模块      │ 2. UI 树与设备应用模块    │ 3. 自适应输入注入模块     │
│ - CoreMediaIO USB 采集│ - DDI axAuditDaemon     │ - [iOS 27+] CoreDevice │
│   (公开 API, iOS 17+) │   读取前台 AX 控件树     │   UniversalHID dtuhidd │
│ - 60fps PNG 帧提取    │ - AXAction-2010 语义点击 │ - [iOS 18~26]          │
│ - AVAssetWriter 录屏  │ - xcrun devicectl       │   CoreBluetooth BLE    │
│   输出无声 MP4        │   设备发现/App启停/剪贴板 │   HID + AX 语义点击     │
└──────────────────────┴─────────────────────────┴────────────────────────┘
                                     │ USB 数据线 (iOS 18~26 滑动可选配 BLE)
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    物理 iPhone / iPad (无需安装任何 IPA)                  │
└─────────────────────────────────────────────────────────────────────────┘
```

### 5.2 关键子系统实现细节

1. **连接与隧道保活（为什么需要驻留 `ios-usb-bridge` 进程）**
   - `CoreDevice` 隧道在最后一个客户端退出约 15 秒后会自动休眠断开；若每次 CLI 调用都重连，冷启动延迟高达 1~2 秒。
   - 通过单实例驻留进程持有 `RemoteDevice` 会话，可将单次 `observe + tap` 往返耗时稳定控制在 **150ms ~ 300ms**。

2. **统一跨版本画面采集与录屏（`CoreMediaIO`）**
   - 开启 macOS 公开属性 `kCMIOHardwarePropertyAllowScreenCaptureDevices` 后，任何通过 USB 连接且已点击「信任」的 iPhone（iOS 13 ~ iOS 27+）都会作为标准 `AVCaptureDevice` 暴露 60fps 屏幕流（与 QuickTime Player 录屏同源）。
   - 该方案不仅 100% 使用公开稳定 API，还顺带为 iOS 真机解锁了此前缺失的 **`mobile_screen_recording`（无声 MP4 录制）** 能力。
   - 备选兜底：在 iOS 27+ 上也可走 `CoreDevice` 的 `com.apple.coredevice.displayservice`（RTP H.264 硬解）或 `xcrun devicectl` 单张截图。

3. **无障碍 UI 树采集与归一化（`axAuditDaemon`）**
   - 手机开启开发者模式并由 Xcode / `devicectl` 自动挂载官方 DDI 后，通过隧道连接 `com.apple.accessibility.axAuditDaemon.remoteserver` 获取当前前台应用的无障碍节点树（含 `label`、`identifier`、`value`、`traits`、逻辑点 `frame`）。
   - 在 Node 层将其归一化为现有 `ScreenElement` 结构（逻辑点乘屏幕 `scale` 转为截图物理像素），并严格过滤密码输入控件（Secure Text Field），保持与现有安全边界一致。

4. **自适应触控与手势路由**
   - **当检测到真机为 iOS 27+ 且宿主为 Xcode 27+**：连接 `com.apple.coredevice.hid.universalhidservice`（`dtuhidd`），通过 `UniversalHID` 发送标准 `DigitizerReport`：
     - `tap` / `double_tap` / `long_press`：按坐标下发接触点按下与抬起序列；
     - `swipe`：按 `durationMs` 插值发送连续移动帧；
     - `HOME`：从屏幕底边发起上滑边缘手势（Edge Swipe）。
   - **当检测到真机为 iOS 18 ~ iOS 26**：
     - 若未配对蓝牙（`ax-semantic-only` 档位）：`elementRef` 点击直接通过 `axAuditDaemon` 发送 `AXAction-2010`（Activate）完成纯 USB 控件点击；`swipe` 明确返回需启用 BLE 增强档位；
     - 若已配对蓝牙（`hybrid-ble-hid` 档位）：通过 `CBPeripheralManager` 广播的 BLE HID 指针与键盘注入任意坐标点击、拖拽滑动，并用键盘快捷键 `Cmd+H` 实现回桌面。

5. **跨语种高可靠文本输入（解决物理 HID 键位错乱与中文输入难题）**
   - 物理 HID 键盘报告强依赖手机当前硬件键盘布局（如美式/法式/德式键位差异），且无法直接发送中文或 Emoji。
   - **统一混合输入策略**：
     - 纯 ASCII 且键盘布局明确时可直接发 HID Keycode；
     - 含非 ASCII（中文、Emoji 等）时，先通过聚焦校验确认目标输入框未变化，随后调用 `xcrun devicectl device pasteboard copy` 将文本写入手机剪贴板（按需备份原内容），再由 HID 发送 `Cmd+V` 粘贴到当前光标处（不附加回车提交）。

---

## 6. MCP Tooling 演进设计

完全兼容仓库现有的 `mobile_*` 工具命名与安全护栏（Screen Guard），但大幅精简 iOS 初始化链路：

| MCP 工具名 | 免签新架构下的行为与演进点 |
| :--- | :--- |
| `mobile_doctor` | 校验 macOS、Xcode/`devicectl`、`CoreDevice` 版本，自动按需编译并健康检查 `ios-usb-bridge`。 |
| `mobile_list_devices` | 通过 `devicectl` 枚举 USB 连接的 iPhone（`ios:usb:<UDID>`），返回配对状态、开发者模式/DDI 状态及输入能力档位。 |
| `mobile_select_device` | 直接绑定 USB `UDID` 并拉起隧道与视频流保活；**不再需要旧版 `mobile_ios_runtime` 的 `installRunner` / `confirm_trust` 多步状态机**，返回精确的 `capabilities`。 |
| `mobile_observe` | 组合 `CoreMediaIO` 帧截图与 `axAuditDaemon` UI 树，输出标准 `observationId`、`elements` 与可选 PNG。 |
| `mobile_tap` | 支持 `elementRef` 或像素坐标（带 `target.bounds` 视觉护栏），底层自动路由 `dtuhidd` / `axAuditDaemon` / BLE HID，无需 `prepare` 步骤。 |
| `mobile_swipe` | iOS 27+ 走 `dtuhidd` 触控轨迹；iOS 18~26 走 BLE HID 拖拽轨迹。 |
| `mobile_input_text` | 校验聚焦非密码输入框未发生偏移后，通过 HID / `devicectl` 剪贴板协同输入 1~256 字符（绝不自动回车提交）。 |
| `mobile_press_key` | 支持 `HOME`（底部上滑或 `Cmd+H`）与 `ENTER`（HID Return，`BACK` 仍保持显式不支持）。 |
| `mobile_app_management` | 基于 `xcrun devicectl` 原生支持 `list`、`foreground`、`launch`、`terminate`（免签模式下无法安装未签名第三方 `.ipa`，对未签名包返回明确错误指引）。 |
| `mobile_screen_recording` | **iOS 新增支持**：基于 `CoreMediaIO` USB 帧流录制无声 MP4，对齐 Android 端 `start / status / stop` 契约。 |

> **向后兼容保留策略**：现有的 `WdaClient`（External WDA / Windows `go-ios` 托管模式）可通过环境变量 `MOBILE_USE_IOS_RUNTIME=wda` 保留作为跨平台（如 Windows 宿主）兜底；macOS 宿主默认启用免签 `coredevice` 驱动。

---

## 7. 用户端操作流程（Onboarding 体验）

### 7.1 主目标环境（Xcode 27+ & iOS 27+ 真机）
**全程仅需首次在手机上点击 2 次系统确认，后续永久插线即用**：
1. 用数据线将 iPhone 连接至 Mac，在手机弹窗点击 **「信任此电脑」** 并输入手机密码；
2. 打开手机 **「设置 › 隐私与安全性 › 开发者模式」** 开启开关并按提示重启一次（连接 Xcode/Mac 后系统自动挂载 Apple 官方签名 DDI）。
- **日常使用**：插上数据线并手动保持手机解锁，Copilot 即可直接通过 `mobile_list_devices` → `mobile_select_device` 开始观测与操控。

### 7.2 存量系统环境（iOS 18 ~ iOS 26 真机）
- **仅需看图 + 点常规按钮 + 管理应用**：同上 2 步即可，纯 USB 线工作。
- **需要任意滑动与文本输入**：额外在手机「设置 › 蓝牙」中点击一次连接 Mac 广播的虚拟外设，并开启「设置 › 辅助功能 › 触控 › 辅助触控（AssistiveTouch）」。

---

## 8. 已知技术边界与风险应对

1. **锁屏与系统安全界面不可自动化（物理安全边界）**
   - 锁屏状态下屏幕流为黑屏、`axAuditDaemon` 不返回节点，且 Face ID / 系统锁屏密码页拒绝外部注入。维持仓库现有安全规范：检测到锁屏返回 `MANUAL_UNLOCK_REQUIRED`，由用户手动解锁，绝不在对话中索要密码。
2. **`CoreDevice` 私有框架随 Xcode 大版本演进风险**
   - `UniversalHID` 与 `axAuditDaemon` 并非 Apple 承诺 ABI 稳定的公开 SDK（如 Xcode 26 到 Xcode 27 曾发生服务名变更）。
   - **缓解措施**：将所有私有符号加载收敛在单一 `CoreDevicePrivateAdapter.swift` 文件内，使用动态符号探测（`dlopen`/`dlsym` + 版本号前置校验）；即使未来某版 Xcode 调整了 `dtuhidd` 符号，也可自动平滑降级到 `CoreMediaIO + axAuditDaemon + BLE HID` 公开框架组合，保证核心功能不中断。
3. **Xcode 27 `Device Hub` 通道竞争**
   - 当宿主机打开了 Xcode 27 自带的 `Device Hub` 窗口并挂载同一台真机的 `dtuhidd` 时，后接入的 HID 客户端可能出现触控被忽略的情况。
   - **缓解措施**：在 `mobile_doctor` 与 `mobile_select_device` 中检测本机 `DeviceHub` / `dtuhidd` 占用状态，必要时给出明确提示（`IOS_RUNTIME_CONFLICT`）。
4. **未签名 IPA 的安装边界**
   - 免签操控针对的是**手机上已安装的任何应用**（系统应用、App Store 应用、TestFlight 应用、开发者用 Xcode 装好的应用）；iOS 内核 AMFI 机制决定了任何工具都无法在不签名的前提下往未越狱真机强行安装未签名的 `.ipa` 包。

---

## 9. 建议分阶段实施路线（Roadmap）

- **Phase 1（最小闭环 PoC — 纯 USB 观测 + iOS 27 触控）**：
  编写 MIT 协议的 `ios-usb-bridge` Swift 原型，打通 `devicectl` 设备发现、`CoreMediaIO` 截图、`axAuditDaemon` UI 树读取以及 iOS 27 `dtuhidd` 点击/滑动，在单台真机跑通端到端延迟与稳定性基线。
- **Phase 2（接入 `mobile-use` 服务层与安全护栏）**：
  实现 `CoreDeviceIosService` 对接 `MultiPlatformMobileService`，复用 `observationId` 重校验、Screen Guard 像素比对、剪贴板协同文本输入与 `mobile_screen_recording` 录屏。
- **Phase 3（iOS 18~26 向下兼容层）**：
  补齐 `axAuditDaemon` `AXAction-2010` 语义点击降级路径与可选的 `CoreBluetooth` BLE HID 扩展模块，完成跨版本真机验收测试。
