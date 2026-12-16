import { createHash } from "node:crypto";

/**
 * MIT-licensed Swift source for the local macOS `ios-usb-bridge` helper daemon.
 *
 * Compiled on demand on the user's Mac via `xcrun swiftc` against the locally
 * installed macOS SDK (`AVFoundation`, `CoreMediaIO`, `IOBluetooth`) and
 * dynamically loaded Xcode `CoreDevice` / `UniversalHID` frameworks (`dlopen`).
 *
 * Dual-tier signing-free hardware architecture:
 * - Tier A (iOS 27+ & Xcode 27+): USB `devicectl` + `CoreMediaIO` + DDI
 *   `accessibility` + `UniversalHID` (`dtuhidd`) direct USB HID injection.
 * - Tier B (iOS 18–26 & Xcode 16+): USB `devicectl` + `CoreMediaIO` + DDI
 *   `accessibility` + macOS `IOBluetooth` Composite HID Peripheral (Absolute
 *   Digitizer `[0..32767]`, Keyboard Usage Page `0x07`, Consumer `0x0C`).
 *
 * No Apple SDK binaries or frameworks are redistributed with `mobile-use`.
 */
export const COREDEVICE_BRIDGE_SWIFT_SOURCE = String.raw`// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// SPDX-License-Identifier: MIT

import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreMediaIO
import Darwin
import Foundation
import IOBluetooth
import ImageIO
import UniformTypeIdentifiers

private struct BridgeError: Error {
    let code: String
    let message: String
}

private final class RecordingJob {
    let recordingId: String
    let udid: String
    let stagingPath: String
    let timeLimitSeconds: Int?
    let session: AVCaptureSession
    let writer: AVAssetWriter
    let input: AVAssetWriterInput
    let delegate: FrameWriterDelegate
    var timer: DispatchSourceTimer?
    var state: String = "starting"
    var errorMessage: String?
    private let lock = NSLock()

    init(
        recordingId: String,
        udid: String,
        stagingPath: String,
        timeLimitSeconds: Int?,
        session: AVCaptureSession,
        writer: AVAssetWriter,
        input: AVAssetWriterInput,
        delegate: FrameWriterDelegate
    ) {
        self.recordingId = recordingId
        self.udid = udid
        self.stagingPath = stagingPath
        self.timeLimitSeconds = timeLimitSeconds
        self.session = session
        self.writer = writer
        self.input = input
        self.delegate = delegate
    }

    func updateState(_ next: String, error: String? = nil) {
        lock.lock()
        state = next
        if let error = error { errorMessage = error }
        lock.unlock()
    }

    func snapshot() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        var out: [String: Any] = [
            "recordingId": recordingId,
            "udid": udid,
            "state": state,
            "stagingPath": stagingPath,
        ]
        if let limit = timeLimitSeconds { out["timeLimitSeconds"] = limit }
        if let err = errorMessage { out["error"] = err }
        return out
    }
}

private final class FrameWriterDelegate: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let lock = NSLock()
    weak var job: RecordingJob?
    private var startedSession = false
    var latestImage: CGImage?
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }
        if let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) {
            let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
            if let cg = ciContext.createCGImage(ciImage, from: ciImage.extent) {
                lock.lock()
                latestImage = cg
                lock.unlock()
            }
        }
        guard let job = job else { return }
        lock.lock()
        defer { lock.unlock() }
        guard job.writer.status == .writing else {
            if job.writer.status == .failed {
                job.updateState("stopped-failed", error: job.writer.error?.localizedDescription ?? "AVAssetWriter failed")
            }
            return
        }
        if !startedSession {
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            job.writer.startSession(atSourceTime: pts)
            startedSession = true
            job.updateState("recording")
        }
        if job.input.isReadyForMoreMediaData {
            if !job.input.append(sampleBuffer) {
                job.updateState("stopped-failed", error: job.writer.error?.localizedDescription ?? "Failed appending video frame")
            }
        }
    }
}

private final class CoreMediaScreenManager {
    static let shared = CoreMediaScreenManager()
    private var enabled = false
    private let lock = NSLock()

    func enableScreenCaptureDevices() {
        lock.lock()
        defer { lock.unlock() }
        if enabled { return }
        var prop = CMIOObjectPropertyAddress(
            mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
            mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
            mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain)
        )
        var allow: UInt32 = 1
        CMIOObjectSetPropertyData(
            CMIOObjectID(kCMIOObjectSystemObject),
            &prop,
            0,
            nil,
            UInt32(MemoryLayout<UInt32>.size),
            &allow
        )
        enabled = true
    }

    func findCaptureDevice(udid: String, deviceName: String?) -> AVCaptureDevice? {
        enableScreenCaptureDevices()
        let normalizedUdid = udid.replacingOccurrences(of: "-", with: "").lowercased()
        let discovery = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.external],
            mediaType: .muxed,
            position: .unspecified
        )
        let videoDiscovery = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.external],
            mediaType: .video,
            position: .unspecified
        )
        let candidates = discovery.devices + videoDiscovery.devices
        for dev in candidates {
            let uid = dev.uniqueID.replacingOccurrences(of: "-", with: "").lowercased()
            let model = dev.modelID.lowercased()
            if uid.contains(normalizedUdid) || dev.uniqueID.lowercased().contains(udid.lowercased()) {
                return dev
            }
            if let name = deviceName, !name.isEmpty, dev.localizedName == name && (model.contains("ios") || model.contains("iphone") || model.contains("ipad")) {
                return dev
            }
        }
        return nil
    }

    func capturePngFrame(udid: String, deviceName: String?) throws -> (Data, Int, Int) {
        guard let device = findCaptureDevice(udid: udid, deviceName: deviceName) else {
            throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "CoreMediaIO USB screen capture device is unavailable for \(udid).")
        }
        let session = AVCaptureSession()
        session.sessionPreset = .high
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else {
            throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "Cannot attach CoreMediaIO capture input.")
        }
        session.addInput(input)

        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        let delegate = FrameWriterDelegate()
        let queue = DispatchQueue(label: "mobile-use.cmio.frame")
        output.setSampleBufferDelegate(delegate, queue: queue)
        guard session.canAddOutput(output) else {
            throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "Cannot attach CoreMediaIO video output.")
        }
        session.addOutput(output)
        session.startRunning()
        defer { session.stopRunning() }

        let deadline = Date().addingTimeInterval(3.0)
        while Date() < deadline {
            if let cgImage = delegate.latestImage {
                let data = NSMutableData()
                guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
                    throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "Failed creating PNG encoder.")
                }
                CGImageDestinationAddImage(dest, cgImage, nil)
                guard CGImageDestinationFinalize(dest) else {
                    throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "Failed encoding PNG screenshot.")
                }
                return (data as Data, cgImage.width, cgImage.height)
            }
            Thread.sleep(forTimeInterval: 0.02)
        }
        throw BridgeError(code: "CAPTURE_UNAVAILABLE", message: "Timed out waiting for USB screen frame from CoreMediaIO.")
    }
}

private final class CoreDeviceRuntimeLoader {
    static let shared = CoreDeviceRuntimeLoader()
    private var loaded = false
    private var coreDeviceAvailable = false
    private var universalHidAvailable = false
    private let lock = NSLock()

    func ensureLoaded() -> (coreDevice: Bool, universalHid: Bool) {
        lock.lock()
        defer { lock.unlock() }
        if loaded { return (coreDeviceAvailable, universalHidAvailable) }
        let coreCandidates = [
            "/Library/Developer/PrivateFrameworks/CoreDevice.framework/CoreDevice",
            "/System/Library/PrivateFrameworks/CoreDevice.framework/CoreDevice",
        ]
        let hidCandidates = [
            "/Library/Developer/PrivateFrameworks/UniversalHID.framework/UniversalHID",
            "/Applications/Xcode.app/Contents/SharedFrameworks/UniversalHID.framework/UniversalHID",
            "/Library/Developer/PrivateFrameworks/CoreDevice.framework/Frameworks/UniversalHID.framework/UniversalHID",
        ]
        for path in coreCandidates where FileManager.default.fileExists(atPath: path) {
            if dlopen(path, RTLD_LAZY | RTLD_GLOBAL) != nil {
                coreDeviceAvailable = true
                break
            }
        }
        for path in hidCandidates where FileManager.default.fileExists(atPath: path) {
            if dlopen(path, RTLD_LAZY | RTLD_GLOBAL) != nil {
                universalHidAvailable = true
                break
            }
        }
        loaded = true
        return (coreDeviceAvailable, universalHidAvailable)
    }
}

private final class BluetoothHidController: NSObject {
    static let shared = BluetoothHidController()

    // Composite HID Report Descriptor:
    // - Report ID 1: Standard Keyboard (Usage Page 0x07, 8 bytes)
    // - Report ID 2: Consumer Control (Usage Page 0x0C, 2 bytes: Home 0x0223, Power/Wake 0x0030)
    // - Report ID 3: Absolute Touch/Pointing Digitizer (Usage Page 0x0D, 5 bytes: tip+inRange, X 0..32767, Y 0..32767)
    private static let compositeReportDescriptor: [UInt8] = [
        // Report ID 1: Keyboard
        0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x85, 0x01,
        0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01,
        0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x95, 0x01, 0x75, 0x08, 0x81, 0x01,
        0x95, 0x06, 0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00,
        0xC0,
        // Report ID 2: Consumer Control
        0x05, 0x0C, 0x09, 0x01, 0xA1, 0x01, 0x85, 0x02,
        0x15, 0x00, 0x26, 0xFF, 0x03, 0x19, 0x00, 0x2A, 0xFF, 0x03,
        0x75, 0x10, 0x95, 0x01, 0x81, 0x00,
        0xC0,
        // Report ID 3: Absolute Digitizer / AssistiveTouch Pointer
        0x05, 0x0D, 0x09, 0x04, 0xA1, 0x01, 0x85, 0x03,
        0x09, 0x22, 0xA1, 0x02,
        0x09, 0x42, 0x09, 0x32, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x02, 0x81, 0x02,
        0x75, 0x06, 0x95, 0x01, 0x81, 0x03,
        0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x15, 0x00, 0x26, 0xFF, 0x7F,
        0x75, 0x10, 0x95, 0x02, 0x81, 0x02,
        0xC0, 0xC0,
    ]

    private let lock = NSLock()
    private var sdpPublished = false
    private var activeAddress: String?
    private var controlChannel: IOBluetoothL2CAPChannel?
    private var interruptChannel: IOBluetoothL2CAPChannel?

    private func configuredBtAddress() -> String? {
        guard let raw = ProcessInfo.processInfo.environment["MOBILE_USE_IOS_BT_ADDRESS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw.replacingOccurrences(of: ":", with: "-").lowercased()
    }

    func isBluetoothPoweredOn() -> Bool {
        guard let controller = IOBluetoothHostController.default() else { return false }
        return controller.powerState == kBluetoothHCIPowerStateON
    }

    func findPairedIphone(deviceName: String?) -> IOBluetoothDevice? {
        guard let paired = IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice] else {
            return nil
        }
        if let targetAddr = configuredBtAddress() {
            return paired.first {
                ($0.addressString ?? "").replacingOccurrences(of: ":", with: "-").lowercased() == targetAddr
            }
        }
        if let name = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            if let exact = paired.first(where: { ($0.name ?? "") == name }) {
                return exact
            }
            if let ci = paired.first(where: { ($0.name ?? "").caseInsensitiveCompare(name) == .orderedSame }) {
                return ci
            }
        }
        let iosCandidates = paired.filter {
            let label = ($0.name ?? "").lowercased()
            return label.contains("iphone") || label.contains("ipad")
        }
        return iosCandidates.count == 1 ? iosCandidates.first : nil
    }

    private func publishHidSdpRecordIfNeeded() {
        if sdpPublished { return }
        let sdpDict: [String: Any] = [
            "0001 - ServiceClassIDList": [Data([0x11, 0x24])],
            "0100 - ServiceName": "mobile-use Composite HID",
            "0206 - HIDDescriptorList": [[Data([0x22]), Data(Self.compositeReportDescriptor)]],
            "0209 - HIDBatteryPower": true,
            "020D - HIDNormallyConnectable": true,
            "020E - HIDBootDevice": false,
        ]
        _ = IOBluetoothSDPServiceRecord.publishedServiceRecord(with: sdpDict)
        sdpPublished = true
    }

    private func ensureInterruptChannel(deviceName: String?) throws -> IOBluetoothL2CAPChannel {
        lock.lock()
        defer { lock.unlock() }
        guard isBluetoothPoweredOn() else {
            throw BridgeError(
                code: "IOS_RUNTIME_NOT_READY",
                message: "macOS Bluetooth is powered off. Enable Bluetooth on this Mac for iOS 18–26 HID input compatibility."
            )
        }
        guard let device = findPairedIphone(deviceName: deviceName) else {
            throw BridgeError(
                code: "DEVICE_UNAUTHORIZED",
                message: "iOS 18–26 signing-free input requires one-time Bluetooth pairing between this Mac and the iPhone (and AssistiveTouch enabled on the iPhone), or MOBILE_USE_IOS_BT_ADDRESS."
            )
        }
        let addr = (device.addressString ?? "").lowercased()
        if let existing = interruptChannel, activeAddress == addr, device.isConnected() {
            return existing
        }
        publishHidSdpRecordIfNeeded()
        var ctrl: IOBluetoothL2CAPChannel?
        var intr: IOBluetoothL2CAPChannel?
        let ctrlStatus = device.openL2CAPChannelSync(&ctrl, withPSM: BluetoothL2CAPPSM(0x0011), delegate: self)
        let intrStatus = device.openL2CAPChannelSync(&intr, withPSM: BluetoothL2CAPPSM(0x0013), delegate: self)
        guard ctrlStatus == kIOReturnSuccess, intrStatus == kIOReturnSuccess, let openedIntr = intr else {
            throw BridgeError(
                code: "IOS_RUNTIME_NOT_READY",
                message: "Failed opening Bluetooth HID L2CAP channels (0x11/0x13) to \(device.name ?? addr). Ensure the iPhone is unlocked, paired with this Mac in Bluetooth settings, and AssistiveTouch is enabled."
            )
        }
        controlChannel = ctrl
        interruptChannel = openedIntr
        activeAddress = addr
        return openedIntr
    }

    private func sendInputReport(_ bytes: [UInt8], deviceName: String?) throws {
        let channel = try ensureInterruptChannel(deviceName: deviceName)
        var packet: [UInt8] = [0xA1] + bytes
        let status = packet.withUnsafeMutableBytes { raw -> IOReturn in
            guard let base = raw.baseAddress else { return kIOReturnBadArgument }
            return channel.writeSync(base, length: UInt16(raw.count))
        }
        if status != kIOReturnSuccess {
            lock.lock()
            interruptChannel = nil
            controlChannel = nil
            lock.unlock()
            throw BridgeError(code: "TRANSPORT_LOST", message: "Bluetooth HID report write failed with IOReturn \(status).")
        }
    }

    private func clampCoord(_ norm: Double) -> UInt16 {
        let clamped = min(1.0, max(0.0, norm))
        return UInt16((clamped * 32767.0).rounded())
    }

    private func sendTouch(touching: Bool, normX: Double, normY: Double, deviceName: String?) throws {
        let x = clampCoord(normX)
        let y = clampCoord(normY)
        let buttons: UInt8 = touching ? 0x03 : 0x02 // bit0=TipSwitch, bit1=InRange
        try sendInputReport([
            0x03,
            buttons,
            UInt8(x & 0xFF), UInt8((x >> 8) & 0xFF),
            UInt8(y & 0xFF), UInt8((y >> 8) & 0xFF),
        ], deviceName: deviceName)
    }

    func tap(normX: Double, normY: Double, deviceName: String?) throws {
        try sendTouch(touching: true, normX: normX, normY: normY, deviceName: deviceName)
        Thread.sleep(forTimeInterval: 0.045)
        try sendTouch(touching: false, normX: normX, normY: normY, deviceName: deviceName)
    }

    func doubleTap(normX: Double, normY: Double, delayMs: Int, deviceName: String?) throws -> Int {
        try tap(normX: normX, normY: normY, deviceName: deviceName)
        let gapStart = DispatchTime.now().uptimeNanoseconds
        Thread.sleep(forTimeInterval: Double(delayMs) / 1000.0)
        let actualGapMs = Int((DispatchTime.now().uptimeNanoseconds - gapStart) / 1_000_000)
        try tap(normX: normX, normY: normY, deviceName: deviceName)
        return max(1, actualGapMs)
    }

    func longPress(normX: Double, normY: Double, deviceName: String?) throws {
        try sendTouch(touching: true, normX: normX, normY: normY, deviceName: deviceName)
        Thread.sleep(forTimeInterval: 1.0)
        try sendTouch(touching: false, normX: normX, normY: normY, deviceName: deviceName)
    }

    func swipe(fromX: Double, fromY: Double, toX: Double, toY: Double, durationMs: Int, deviceName: String?) throws {
        let steps = max(6, min(120, durationMs / 16))
        let stepSleep = Double(durationMs) / 1000.0 / Double(steps)
        for i in 0...steps {
            let t = Double(i) / Double(steps)
            let curX = fromX + (toX - fromX) * t
            let curY = fromY + (toY - fromY) * t
            try sendTouch(touching: true, normX: curX, normY: curY, deviceName: deviceName)
            if i < steps { Thread.sleep(forTimeInterval: stepSleep) }
        }
        try sendTouch(touching: false, normX: toX, normY: toY, deviceName: deviceName)
    }

    func sendConsumerUsage(_ usage: UInt16, deviceName: String?) throws {
        try sendInputReport([0x02, UInt8(usage & 0xFF), UInt8((usage >> 8) & 0xFF)], deviceName: deviceName)
        Thread.sleep(forTimeInterval: 0.035)
        try sendInputReport([0x02, 0x00, 0x00], deviceName: deviceName)
    }

    func sendKeyUsage(modifier: UInt8, keycode: UInt8, deviceName: String?) throws {
        try sendInputReport([0x01, modifier, 0x00, keycode, 0x00, 0x00, 0x00, 0x00, 0x00], deviceName: deviceName)
        Thread.sleep(forTimeInterval: 0.018)
        try sendInputReport([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], deviceName: deviceName)
        Thread.sleep(forTimeInterval: 0.012)
    }

    private func asciiToHidUsage(_ scalar: UnicodeScalar) -> (UInt8, UInt8)? {
        let v = scalar.value
        if v >= 0x61 && v <= 0x7A { return (0x00, UInt8(0x04 + (v - 0x61))) } // a-z
        if v >= 0x41 && v <= 0x5A { return (0x02, UInt8(0x04 + (v - 0x41))) } // A-Z (Left Shift)
        if v >= 0x31 && v <= 0x39 { return (0x00, UInt8(0x1E + (v - 0x31))) } // 1-9
        if v == 0x30 { return (0x00, 0x27) } // 0
        if v == 0x60 { return (0x00, 0x35) } // grave accent (backtick)
        switch Character(scalar) {
        case " ": return (0x00, 0x2C)
        case "-": return (0x00, 0x2D)
        case "_": return (0x02, 0x2D)
        case "=": return (0x00, 0x2E)
        case "+": return (0x02, 0x2E)
        case "[": return (0x00, 0x2F)
        case "{": return (0x02, 0x2F)
        case "]": return (0x00, 0x30)
        case "}": return (0x02, 0x30)
        case "\\": return (0x00, 0x31)
        case "|": return (0x02, 0x31)
        case ";": return (0x00, 0x33)
        case ":": return (0x02, 0x33)
        case "'": return (0x00, 0x34)
        case "\"": return (0x02, 0x34)
        case "~": return (0x02, 0x35)
        case ",": return (0x00, 0x36)
        case "<": return (0x02, 0x36)
        case ".": return (0x00, 0x37)
        case ">": return (0x02, 0x37)
        case "/": return (0x00, 0x38)
        case "?": return (0x02, 0x38)
        case "!": return (0x02, 0x1E)
        case "@": return (0x02, 0x1F)
        case "#": return (0x02, 0x20)
        case "$": return (0x02, 0x21)
        case "%": return (0x02, 0x22)
        case "^": return (0x02, 0x23)
        case "&": return (0x02, 0x24)
        case "*": return (0x02, 0x25)
        case "(": return (0x02, 0x26)
        case ")": return (0x02, 0x27)
        default: return nil
        }
    }

    func typeText(_ text: String, deviceName: String?) throws {
        var usages: [(UInt8, UInt8)] = []
        for scalar in text.unicodeScalars {
            guard let mapped = asciiToHidUsage(scalar) else {
                throw BridgeError(
                    code: "UNSUPPORTED_OPERATION",
                    message: "Non-ASCII Unicode text input over signing-free Bluetooth HID on iOS 18–26 is unsupported without clipboard modification; use printable ASCII on iOS 18–26 or upgrade to iOS 27+ with Xcode 27 UniversalHID."
                )
            }
            usages.append(mapped)
        }
        for (modifier, keycode) in usages {
            try sendKeyUsage(modifier: modifier, keycode: keycode, deviceName: deviceName)
        }
    }
}

private func runCommand(_ executable: String, _ args: [String], timeoutSeconds: Double = 20.0) throws -> (Int32, Data, Data) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = args
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe
    try process.run()

    let group = DispatchGroup()
    var outData = Data()
    var errData = Data()
    group.enter()
    DispatchQueue.global().async {
        outData = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
        group.leave()
    }
    group.enter()
    DispatchQueue.global().async {
        errData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
        group.leave()
    }

    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while process.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.02)
    }
    if process.isRunning {
        process.terminate()
        throw BridgeError(code: "IOS_RUNTIME_FAILED", message: "Command timed out: \(executable) \(args.joined(separator: " "))")
    }
    group.wait()
    return (process.terminationStatus, outData, errData)
}

private func runDevicectlJson(_ subcommandArgs: [String], timeoutSeconds: Double = 20.0) throws -> [String: Any] {
    let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent("mobile-use-devicectl-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempUrl) }
    let fullArgs = ["devicectl"] + subcommandArgs + ["--json-output", tempUrl.path, "--quiet"]
    let (status, _, stderrData) = try runCommand("/usr/bin/xcrun", fullArgs, timeoutSeconds: timeoutSeconds)
    if let jsonBytes = try? Data(contentsOf: tempUrl),
       let parsed = try? JSONSerialization.jsonObject(with: jsonBytes) as? [String: Any] {
        if let errorDict = parsed["error"] as? [String: Any] {
            let message = (errorDict["localizedDescription"] as? String)
                ?? (errorDict["description"] as? String)
                ?? "devicectl command failed"
            throw BridgeError(code: "IOS_RUNTIME_FAILED", message: message)
        }
        return parsed
    }
    let stderrText = String(data: stderrData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    throw BridgeError(
        code: status == 0 ? "IOS_RUNTIME_FAILED" : "TRANSPORT_LOST",
        message: stderrText.isEmpty ? "xcrun devicectl failed with status \(status)" : stderrText
    )
}

private final class BridgeDaemon {
    private var recordings: [String: RecordingJob] = [:]
    private let lock = NSLock()

    func handle(method: String, params: [String: Any]) throws -> [String: Any] {
        switch method {
        case "ping":
            let loaded = CoreDeviceRuntimeLoader.shared.ensureLoaded()
            return [
                "coreDeviceLoaded": loaded.coreDevice,
                "universalHidLoaded": loaded.universalHid,
                "bluetoothPoweredOn": BluetoothHidController.shared.isBluetoothPoweredOn(),
            ]
        case "list_devices":
            return try listDevices()
        case "context":
            return try readDeviceContext(params)
        case "hierarchy":
            return try readHierarchy(params)
        case "screenshot":
            return try captureScreenshot(params)
        case "tap", "double_tap", "long_press", "swipe", "home", "enter", "type_text", "wake":
            return try performInput(method: method, params: params)
        case "list_apps":
            return try listApps(params)
        case "launch_app":
            return try launchApp(params)
        case "terminate_app":
            return try terminateApp(params)
        case "install_app":
            return try installApp(params)
        case "uninstall_app":
            return try uninstallApp(params)
        case "recording_capabilities":
            return try recordingCapabilities(params)
        case "recording_start":
            return try recordingStart(params)
        case "recording_status":
            return try recordingStatus(params)
        case "recording_stop":
            return try recordingStop(params)
        default:
            throw BridgeError(code: "UNSUPPORTED_OPERATION", message: "Unknown bridge method: \(method)")
        }
    }

    private func requireString(_ params: [String: Any], _ key: String) throws -> String {
        guard let value = params[key] as? String, !value.isEmpty else {
            throw BridgeError(code: "INVALID_INPUT", message: "Missing required string parameter: \(key)")
        }
        return value
    }

    private func listDevices() throws -> [String: Any] {
        let json = try runDevicectlJson(["list", "devices"])
        let result = json["result"] as? [String: Any]
        let rawDevices = (result?["devices"] as? [[String: Any]]) ?? []
        var devices: [[String: Any]] = []
        for entry in rawDevices {
            let hardware = entry["hardwareProperties"] as? [String: Any]
            let connection = entry["connectionProperties"] as? [String: Any]
            let deviceProps = entry["deviceProperties"] as? [String: Any]
            let reality = (hardware?["reality"] as? String ?? "physical").lowercased()
            if reality.contains("simulator") || reality.contains("virtual") { continue }
            let platform = (hardware?["platform"] as? String ?? "iOS").lowercased()
            if !platform.contains("ios") && !platform.contains("ipados") { continue }
            guard let udid = (hardware?["udid"] as? String) ?? (entry["identifier"] as? String), !udid.isEmpty else {
                continue
            }
            let coreDeviceId = (entry["identifier"] as? String) ?? udid
            let transport = (connection?["transportType"] as? String ?? "unknown").lowercased()
            let pairingState = (connection?["pairingState"] as? String ?? "unpaired").lowercased()
            let tunnelState = (connection?["tunnelState"] as? String ?? "disconnected").lowercased()
            let devMode = (deviceProps?["developerModeStatus"] as? String ?? "disabled").lowercased()
            let ddiAvailable = (deviceProps?["ddiServicesAvailable"] as? Bool) ?? false
            let osVersion = (deviceProps?["osVersionNumber"] as? String) ?? ""
            let name = (deviceProps?["name"] as? String) ?? ""
            let model = (hardware?["marketingName"] as? String)
                ?? (hardware?["productType"] as? String)
                ?? "iPhone"
            let btPaired = BluetoothHidController.shared.findPairedIphone(deviceName: name) != nil
            devices.append([
                "udid": udid,
                "coreDeviceId": coreDeviceId,
                "name": name,
                "model": model,
                "iosVersion": osVersion,
                "transport": transport,
                "pairingState": pairingState,
                "tunnelState": tunnelState,
                "developerMode": devMode,
                "ddiServicesAvailable": ddiAvailable,
                "btPaired": btPaired,
            ])
        }
        return ["devices": devices]
    }

    private func readDeviceContext(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let deviceName = params["deviceName"] as? String
        let displayInfoJson = try? runDevicectlJson(["device", "info", "displays", "--device", udid])
        let procsJson = try runDevicectlJson(["device", "info", "processes", "--device", udid])
        let lockJson = try? runDevicectlJson(["device", "info", "lockState", "--device", udid])

        var locked = false
        if let lockResult = lockJson?["result"] as? [String: Any] {
            if let passcodeLocked = lockResult["passcodeRequired"] as? Bool, passcodeLocked {
                locked = true
            }
            if let isLocked = lockResult["isLocked"] as? Bool, isLocked {
                locked = true
            }
            if let screenLocked = lockResult["screenLocked"] as? Bool, screenLocked {
                locked = true
            }
        }

        var width = 1179
        var height = 2556
        var scale = 3
        var rotation = 0
        if let dispResult = displayInfoJson?["result"] as? [String: Any],
           let displays = dispResult["displays"] as? [[String: Any]],
           let primary = displays.first {
            if let w = primary["width"] as? Int, w > 0 { width = w }
            if let h = primary["height"] as? Int, h > 0 { height = h }
            if let s = primary["scale"] as? Double, s >= 1.0 { scale = Int(s.rounded()) }
            if let r = primary["rotation"] as? Int { rotation = r }
        } else if let (_, w, h) = try? CoreMediaScreenManager.shared.capturePngFrame(udid: udid, deviceName: deviceName) {
            width = w
            height = h
        }

        var foregroundBundleId = "com.apple.springboard"
        var foregroundPid = 1
        if let procResult = procsJson["result"] as? [String: Any],
           let running = procResult["runningProcesses"] as? [[String: Any]] {
            for proc in running {
                let isApp = (proc["isApplication"] as? Bool) ?? false
                let fg = (proc["foreground"] as? Bool) ?? false
                if isApp && fg, let bid = proc["bundleIdentifier"] as? String ?? extractBundleId(proc) {
                    foregroundBundleId = bid
                    foregroundPid = (proc["processIdentifier"] as? Int) ?? 1
                    break
                }
            }
        }

        return [
            "locked": locked,
            "display": [
                "width": width,
                "height": height,
                "scale": scale,
                "rotation": rotation,
            ],
            "app": [
                "bundleId": foregroundBundleId,
                "pid": foregroundPid,
            ],
        ]
    }

    private func extractBundleId(_ proc: [String: Any]) -> String? {
        if let bid = proc["bundleIdentifier"] as? String, !bid.isEmpty { return bid }
        if let urlStr = proc["executable"] as? String, urlStr.contains(".app/") {
            let comps = urlStr.components(separatedBy: "/")
            if let appComp = comps.first(where: { $0.hasSuffix(".app") }) {
                return String(appComp.dropLast(4))
            }
        }
        return nil
    }

    private func readHierarchy(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let loaded = CoreDeviceRuntimeLoader.shared.ensureLoaded()
        guard loaded.coreDevice else {
            throw BridgeError(
                code: "HIERARCHY_UNAVAILABLE",
                message: "Xcode 16+ CoreDevice framework is unavailable on this host for DDI accessibility inspection."
            )
        }
        let axJson = try runDevicectlJson(["device", "info", "accessibility", "--device", udid])
        guard let result = axJson["result"] as? [String: Any],
              let root = result["rootElement"] as? [String: Any] else {
            throw BridgeError(
                code: "HIERARCHY_UNAVAILABLE",
                message: "DDI accessibility tree (axAuditDaemon) is unavailable for \(udid). Ensure Developer Mode is enabled and the device is unlocked."
            )
        }
        return ["root": root]
    }

    private func captureScreenshot(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let deviceName = params["deviceName"] as? String
        let (pngData, width, height) = try CoreMediaScreenManager.shared.capturePngFrame(udid: udid, deviceName: deviceName)
        return [
            "pngBase64": pngData.base64EncodedString(),
            "width": width,
            "height": height,
        ]
    }

    private func parseIosMajor(_ version: String?) -> Int {
        guard let raw = version?.trimmingCharacters(in: .whitespacesAndNewlines),
              let first = raw.split(separator: ".").first,
              let major = Int(first) else {
            return 0
        }
        return major
    }

    private func performInput(method: String, params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let deviceName = params["deviceName"] as? String
        let iosMajor = parseIosMajor(params["iosVersion"] as? String)
        let loaded = CoreDeviceRuntimeLoader.shared.ensureLoaded()
        let useUsbUniversalHid = loaded.coreDevice && loaded.universalHid && iosMajor >= 27

        if !useUsbUniversalHid {
            return try performBluetoothInput(method: method, params: params, udid: udid, deviceName: deviceName)
        }

        switch method {
        case "tap":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            _ = try runDevicectlJson(["device", "hid", "tap", "--device", udid, "--x", String(x), "--y", String(y)])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "double_tap":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            let delayMs = (params["delayMs"] as? Int) ?? 100
            _ = try runDevicectlJson(["device", "hid", "tap", "--device", udid, "--x", String(x), "--y", String(y)])
            let gapStart = DispatchTime.now().uptimeNanoseconds
            Thread.sleep(forTimeInterval: Double(delayMs) / 1000.0)
            let actualGapMs = Int((DispatchTime.now().uptimeNanoseconds - gapStart) / 1_000_000)
            _ = try runDevicectlJson(["device", "hid", "tap", "--device", udid, "--x", String(x), "--y", String(y)])
            return ["dispatched": true, "actualGapMs": max(1, actualGapMs), "backend": "usb-uhid"]
        case "long_press":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            _ = try runDevicectlJson(["device", "hid", "press", "--device", udid, "--x", String(x), "--y", String(y), "--duration", "1.0"])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "swipe":
            guard let fromX = params["fromNormX"] as? Double,
                  let fromY = params["fromNormY"] as? Double,
                  let toX = params["toNormX"] as? Double,
                  let toY = params["toNormY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized swipe endpoints.")
            }
            let durationMs = (params["durationMs"] as? Int) ?? 400
            let durationSec = Double(durationMs) / 1000.0
            _ = try runDevicectlJson([
                "device", "hid", "swipe", "--device", udid,
                "--from-x", String(fromX), "--from-y", String(fromY),
                "--to-x", String(toX), "--to-y", String(toY),
                "--duration", String(durationSec),
            ])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "home":
            _ = try runDevicectlJson(["device", "hid", "button", "--device", udid, "--name", "home"])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "enter":
            _ = try runDevicectlJson(["device", "hid", "key", "--device", udid, "--usage-page", "7", "--usage", "40"])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "type_text":
            let text = try requireString(params, "text")
            _ = try runDevicectlJson(["device", "hid", "text", "--device", udid, "--string", text])
            return ["dispatched": true, "backend": "usb-uhid"]
        case "wake":
            _ = try runDevicectlJson(["device", "hid", "button", "--device", udid, "--name", "wake"])
            if (params["dismissSwipe"] as? Bool) == true {
                Thread.sleep(forTimeInterval: 0.25)
                _ = try? runDevicectlJson([
                    "device", "hid", "swipe", "--device", udid,
                    "--from-x", "0.5", "--from-y", "0.92",
                    "--to-x", "0.5", "--to-y", "0.25",
                    "--duration", "0.25",
                ])
            }
            return ["dispatched": true, "backend": "usb-uhid"]
        default:
            throw BridgeError(code: "UNSUPPORTED_OPERATION", message: "Unsupported input method: \(method)")
        }
    }

    private func performBluetoothInput(
        method: String,
        params: [String: Any],
        udid: String,
        deviceName: String?
    ) throws -> [String: Any] {
        _ = udid
        let bt = BluetoothHidController.shared
        switch method {
        case "tap":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            try bt.tap(normX: x, normY: y, deviceName: deviceName)
            return ["dispatched": true, "backend": "bt-hid"]
        case "double_tap":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            let delayMs = (params["delayMs"] as? Int) ?? 100
            let actualGapMs = try bt.doubleTap(normX: x, normY: y, delayMs: delayMs, deviceName: deviceName)
            return ["dispatched": true, "actualGapMs": actualGapMs, "backend": "bt-hid"]
        case "long_press":
            guard let x = params["normX"] as? Double, let y = params["normY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized coordinates.")
            }
            try bt.longPress(normX: x, normY: y, deviceName: deviceName)
            return ["dispatched": true, "backend": "bt-hid"]
        case "swipe":
            guard let fromX = params["fromNormX"] as? Double,
                  let fromY = params["fromNormY"] as? Double,
                  let toX = params["toNormX"] as? Double,
                  let toY = params["toNormY"] as? Double else {
                throw BridgeError(code: "INVALID_INPUT", message: "Missing normalized swipe endpoints.")
            }
            let durationMs = (params["durationMs"] as? Int) ?? 400
            try bt.swipe(fromX: fromX, fromY: fromY, toX: toX, toY: toY, durationMs: durationMs, deviceName: deviceName)
            return ["dispatched": true, "backend": "bt-hid"]
        case "home":
            try bt.sendConsumerUsage(0x0223, deviceName: deviceName) // AC Home
            return ["dispatched": true, "backend": "bt-hid"]
        case "enter":
            try bt.sendKeyUsage(modifier: 0x00, keycode: 0x28, deviceName: deviceName) // Keyboard Return (ENTER)
            return ["dispatched": true, "backend": "bt-hid"]
        case "type_text":
            let text = try requireString(params, "text")
            if let _ = try? runDevicectlJson(["device", "info", "accessibility", "--device", udid, "--insert-text", text]) {
                return ["dispatched": true, "backend": "ddi-ax"]
            }
            try bt.typeText(text, deviceName: deviceName)
            return ["dispatched": true, "backend": "bt-hid"]
        case "wake":
            try bt.sendConsumerUsage(0x0030, deviceName: deviceName) // Power / Wake
            if (params["dismissSwipe"] as? Bool) == true {
                Thread.sleep(forTimeInterval: 0.25)
                try? bt.swipe(fromX: 0.5, fromY: 0.92, toX: 0.5, toY: 0.25, durationMs: 250, deviceName: deviceName)
            }
            return ["dispatched": true, "backend": "bt-hid"]
        default:
            throw BridgeError(code: "UNSUPPORTED_OPERATION", message: "Unsupported input method: \(method)")
        }
    }

    private func listApps(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let json = try runDevicectlJson(["device", "info", "apps", "--device", udid])
        let result = json["result"] as? [String: Any]
        let apps = (result?["apps"] as? [[String: Any]]) ?? []
        let bundleIds = apps.compactMap { $0["bundleIdentifier"] as? String }
        return ["bundleIds": bundleIds]
    }

    private func launchApp(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let bundleId = try requireString(params, "bundleId")
        _ = try runDevicectlJson(["device", "process", "launch", "--device", udid, bundleId])
        return ["launched": true]
    }

    private func terminateApp(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        guard let pid = params["pid"] as? Int, pid > 1 else {
            throw BridgeError(code: "APP_TERMINATE_FAILED", message: "Target application PID is not running.")
        }
        _ = try runDevicectlJson(["device", "process", "terminate", "--device", udid, "--pid", String(pid)])
        return ["terminated": true]
    }

    private func installApp(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let ipaPath = try requireString(params, "ipaPath")
        _ = try runDevicectlJson(["device", "install", "app", "--device", udid, ipaPath], timeoutSeconds: 120.0)
        return ["installed": true]
    }

    private func uninstallApp(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let bundleId = try requireString(params, "bundleId")
        _ = try runDevicectlJson(["device", "uninstall", "app", "--device", udid, bundleId], timeoutSeconds: 60.0)
        return ["uninstalled": true]
    }

    private func recordingCapabilities(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let deviceName = params["deviceName"] as? String
        guard CoreMediaScreenManager.shared.findCaptureDevice(udid: udid, deviceName: deviceName) != nil else {
            throw BridgeError(
                code: "RECORDING_CAPABILITIES_UNAVAILABLE",
                message: "CoreMediaIO USB video capture stream is unavailable for \(udid)."
            )
        }
        return ["available": true]
    }

    private func recordingStart(_ params: [String: Any]) throws -> [String: Any] {
        let udid = try requireString(params, "udid")
        let recordingId = try requireString(params, "recordingId")
        let stagingPath = try requireString(params, "stagingPath")
        let deviceName = params["deviceName"] as? String
        let timeLimitSeconds = params["timeLimitSeconds"] as? Int

        guard let device = CoreMediaScreenManager.shared.findCaptureDevice(udid: udid, deviceName: deviceName) else {
            throw BridgeError(code: "RECORDING_FAILED", message: "CoreMediaIO USB capture device is unavailable for \(udid).")
        }
        let (_, width, height) = try CoreMediaScreenManager.shared.capturePngFrame(udid: udid, deviceName: deviceName)
        let stagingUrl = URL(fileURLWithPath: stagingPath)
        let writer = try AVAssetWriter(outputURL: stagingUrl, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 4_000_000,
            ],
        ]
        let writerInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        writerInput.expectsMediaDataInRealTime = true
        guard writer.canAdd(writerInput) else {
            throw BridgeError(code: "RECORDING_FAILED", message: "Cannot configure H.264 MP4 video writer.")
        }
        writer.add(writerInput)

        let session = AVCaptureSession()
        session.sessionPreset = .high
        let captureInput = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(captureInput) else {
            throw BridgeError(code: "RECORDING_FAILED", message: "Cannot attach USB video input for recording.")
        }
        session.addInput(captureInput)

        let delegate = FrameWriterDelegate()
        let videoOutput = AVCaptureVideoDataOutput()
        videoOutput.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        let queue = DispatchQueue(label: "mobile-use.recording.\(recordingId)")
        videoOutput.setSampleBufferDelegate(delegate, queue: queue)
        guard session.canAddOutput(videoOutput) else {
            throw BridgeError(code: "RECORDING_FAILED", message: "Cannot attach USB video output for recording.")
        }
        session.addOutput(videoOutput)

        guard writer.startWriting() else {
            throw BridgeError(code: "RECORDING_FAILED", message: writer.error?.localizedDescription ?? "Failed starting MP4 writer.")
        }

        let job = RecordingJob(
            recordingId: recordingId,
            udid: udid,
            stagingPath: stagingPath,
            timeLimitSeconds: timeLimitSeconds,
            session: session,
            writer: writer,
            input: writerInput,
            delegate: delegate
        )
        delegate.job = job
        if let limit = timeLimitSeconds, limit > 0 {
            let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global())
            timer.schedule(deadline: .now() + .seconds(limit))
            timer.setEventHandler { [weak self, weak job] in
                guard let self = self, let job = job else { return }
                self.finishRecordingJob(job, markCompletedUnsaved: true)
            }
            job.timer = timer
            timer.resume()
        }

        lock.lock()
        recordings[recordingId] = job
        lock.unlock()

        session.startRunning()
        Thread.sleep(forTimeInterval: 0.08)
        return job.snapshot()
    }

    private func finishRecordingJob(_ job: RecordingJob, markCompletedUnsaved: Bool) {
        job.timer?.cancel()
        job.timer = nil
        if job.session.isRunning {
            job.session.stopRunning()
        }
        if job.writer.status == .writing {
            job.input.markAsFinished()
            let sema = DispatchSemaphore(value: 0)
            job.writer.finishWriting {
                sema.signal()
            }
            _ = sema.wait(timeout: .now() + 10.0)
        }
        if job.writer.status == .completed {
            if markCompletedUnsaved {
                job.updateState("completed-unsaved")
            }
        } else {
            job.updateState("stopped-failed", error: job.writer.error?.localizedDescription ?? "MP4 writer did not complete cleanly.")
        }
    }

    private func recordingStatus(_ params: [String: Any]) throws -> [String: Any] {
        let recordingId = try requireString(params, "recordingId")
        lock.lock()
        let job = recordings[recordingId]
        lock.unlock()
        guard let job = job else {
            throw BridgeError(code: "RECORDING_NOT_FOUND", message: "Unknown recording ID.")
        }
        return job.snapshot()
    }

    private func recordingStop(_ params: [String: Any]) throws -> [String: Any] {
        let recordingId = try requireString(params, "recordingId")
        lock.lock()
        let job = recordings.removeValue(forKey: recordingId)
        lock.unlock()
        guard let job = job else {
            throw BridgeError(code: "RECORDING_NOT_FOUND", message: "Unknown recording ID.")
        }
        finishRecordingJob(job, markCompletedUnsaved: true)
        let snap = job.snapshot()
        if (snap["state"] as? String) == "stopped-failed" {
            throw BridgeError(
                code: "RECORDING_STOP_FAILED",
                message: (snap["error"] as? String) ?? "Failed finalizing MP4 recording."
            )
        }
        return snap
    }
}

private let daemon = BridgeDaemon()
private let stdoutLock = NSLock()

private func writeJsonLine(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var text = String(data: data, encoding: .utf8) else { return }
    text.append("\n")
    stdoutLock.lock()
    FileHandle.standardOutput.write(Data(text.utf8))
    stdoutLock.unlock()
}

while let line = readLine(strippingNewline: true) {
    if line.isEmpty { continue }
    guard let raw = line.data(using: .utf8),
          let req = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
          let id = req["id"] as? String,
          let method = req["method"] as? String else {
        writeJsonLine([
            "id": "",
            "ok": false,
            "error": ["code": "INVALID_INPUT", "message": "Malformed NDJSON bridge request."],
        ])
        continue
    }
    let params = (req["params"] as? [String: Any]) ?? [:]
    do {
        let result = try daemon.handle(method: method, params: params)
        writeJsonLine(["id": id, "ok": true, "result": result])
    } catch let err as BridgeError {
        writeJsonLine([
            "id": id,
            "ok": false,
            "error": ["code": err.code, "message": err.message],
        ])
    } catch {
        writeJsonLine([
            "id": id,
            "ok": false,
            "error": ["code": "IOS_RUNTIME_FAILED", "message": error.localizedDescription],
        ])
    }
}
`;

export const COREDEVICE_BRIDGE_SOURCE_SHA256 = createHash("sha256")
  .update(COREDEVICE_BRIDGE_SWIFT_SOURCE, "utf8")
  .digest("hex");
