/*
 * VIVA v21.3 + ThingsBoard telemetry and OTA, single-file Arduino sketch.
 *
 * 空白板第一次装机：选择实际 ESP32-C3 / ESP32-S3 板型，设 installOnThisUpload = true，
 * 填写机台、IP 尾号、实际穴数和余量。参数保存到原有 Preferences network。
 * 通用升级包：保持 installOnThisUpload = false、安装值为空/0。USB 升级保留 NVS。
 * ThingsBoard OTA：上传应用 .bin（不是 merged.bin），包标题用 VIVA-C3 或 VIVA-S3，
 * 包版本和 thingsBoardFirmwareVersion 一致，使用 SHA-256，先给单台分配。
 * 台架示例 CM12A 的 ip 尾号是 139；CM24B 是 154。先核对地址、穴数和接线。
 *
 * 保留原生产 Wi-Fi、MQTT、串口、扫码、写屏和 JSON 报文。
 * ThingsBoard 使用单独 MQTT 客户端。tb6 起设备名 = VB- + 出厂 MAC（12 位大写），
 * 第一次连接时用设备类型“VIVA板子”的预配置密钥自动注册，token 由 MAC 推算，
 * 板子存储被清空后也能重新连上。ThingsBoard 主机必须是板子可达的内网地址。
 *
 * 远程配置（tb6）：在 ThingsBoard 设备的“共享属性”里设
 *   machine / ip（尾号）/ cavity / remaining_alarm
 * 板子收到后写入 Preferences network；换机台或 IP 会自动重启。新 IP 5 分钟内
 * 连不上任何服务器，自动改回旧 IP，并拒绝这个 IP。
 * 没有配置的新板子进入“未绑定”模式：DHCP 上网，只连 ThingsBoard，等待共享属性。
 * 解绑：共享属性 machine 设为空字符串，板子清掉机台和工单后重启成未绑定。
 * 一般不用手填，在“VIVA 板子管理”的板子详情页用“板子绑定”面板操作。
 * 远程命令（RPC）：reboot。
 * tb8：每分钟读一次触摸屏的 table 编号（4320H，FC03），上报为 table；
 *      只有读到 65535（MONITOUCH 没选表）才写 0（FC06），最多每分钟一次，写完马上再读一次确认。
 *      读到其他值、异常码或没有回复都不写。上报 table_fix_total（写成功次数）和 table_fix_last。
 * 删掉停用的网页上传升级、:5000 自动升级、mDNS 和 pingServer。升级只用 ThingsBoard 或 USB。
 * tb1（新编号）：代码和 tb8 相同，只改了版本号。所有板子用出厂 MAC。
 *      thingsBoardHost 改成正式服务器 172.21.83.28（Docker，端口 1886），和生产 MQTT 同一台机器。
 *
 * 上线检查：CM12A 最新遥测看 status, ip, rssi, read_status, read_last_error。
 * 打开 http://<板子IP>:443/webserial，输入 diag 可取状态快照。
 * 这条诊断在板子的 WebSerial 仍可访问时也能帮助排查 ThingsBoard 连接失败。
 * OTA 支持本地 ThingsBoard 上传的固件包。机台/IP 由首次装板人员配置。
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClient.h>
#include <AsyncTCP.h>
#include <ESPAsyncWebServer.h>
#include <WebSerial.h>
#include <Preferences.h>
#include <HardwareSerial.h>
#include <SoftwareSerial.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <cppQueue.h>
#include <esp_system.h>
#include <esp_timer.h>
#include <esp_random.h>
#include <esp_app_format.h>
#include <esp_ota_ops.h>
#include <mbedtls/sha256.h>
#include <mbedtls/md.h>
#include <esp_mac.h>
#include <freertos/semphr.h>
#include <atomic>

namespace BoardConfig {
// Leave these defaults for a normal upgrade that keeps the board's saved settings.
// For one board being installed, enter its exact production machine name and IP
// last octet. On a new assignment also enter the actual cavity count and alarm threshold.
// tb6: normally keep this false and assign the machine remotely in ThingsBoard.
constexpr bool installOnThisUpload = false;
constexpr char installMachine[] = "";
constexpr int installIpLastOctet = 0;
constexpr char installCavity[] = "";
constexpr char installRemainingAlarm[] = "";

// ThingsBoard host, not the board's address or the production MQTT broker.
constexpr bool thingsBoardEnabled = true;
constexpr char thingsBoardHost[] = "172.21.83.28";
constexpr unsigned short thingsBoardPort = 1886;
constexpr char thingsBoardFirmwareVersion[] = "v21.3-tb1";
constexpr bool thingsBoardOtaEnabled = true;
// Device provisioning key/secret of device profile "VIVA板子" (same for every board).
constexpr char tbProvisionKey[] = "9461a09c4ea5992bb53caaf8f98b18";
constexpr char tbProvisionSecret[] = "085efddc5fa9f899dfdf130a71e2d9";

}

namespace BoardProvisioning {
#if CONFIG_IDF_TARGET_ESP32C3
constexpr char hardwareType[] = "C3";
#elif CONFIG_IDF_TARGET_ESP32S3
constexpr char hardwareType[] = "S3";
#else
#error Select ESP32-C3 or ESP32-S3 to match the VIVA board.
#endif

inline bool validMachine(const String& name) {
  if (name.isEmpty() || name.length() > 30 || name.endsWith(" ")) {
    return false;
  }
  for (size_t i = 0; i < name.length(); ++i) {
    const char letter = name[i];
    const bool alphanumeric = (letter >= 'A' && letter <= 'Z') ||
                              (letter >= 'a' && letter <= 'z') ||
                              (letter >= '0' && letter <= '9');
    if (!alphanumeric && (i == 0 || (letter != ' ' && letter != '-' && letter != '_'))) {
      return false;
    }
  }
  return true;
}

inline bool numericSetting(const String& value, bool allowZero) {
  if (value.isEmpty() || value.length() > 9) {
    return false;
  }
  for (size_t i = 0; i < value.length(); ++i) {
    if (value[i] < '0' || value[i] > '9') {
      return false;
    }
  }
  return allowZero || value.toInt() > 0;
}

inline bool validIpLastOctet(const String& value) {
  return value.length() <= 3 && numericSetting(value, false) &&
         value.toInt() <= 254 && value.toInt() != 251;
}

inline bool save(Preferences& preferences, const char* key, const String& value) {
  return preferences.getString(key, "") == value ||
         preferences.putString(key, value) == value.length();
}

inline bool load(Preferences& preferences) {
  const String installedMachine(BoardConfig::installMachine);
  const String cavity(BoardConfig::installCavity);
  const String alarm(BoardConfig::installRemainingAlarm);
  const bool installRequested = BoardConfig::installOnThisUpload;
  const bool installPending = preferences.getBool("install_pending", false);
  const String savedMachine = preferences.getString("machine", "");
  if (!installRequested) {
    const String savedHardware = preferences.getString("board_type", hardwareType);
    return !installPending && validMachine(savedMachine) &&
           validIpLastOctet(preferences.getString("ip", "")) && savedHardware == hardwareType;
  }

  const String ip(BoardConfig::installIpLastOctet);
  const bool machineChanged = installedMachine != savedMachine;
  if (!validMachine(installedMachine) || !validIpLastOctet(ip) ||
      ((machineChanged || !cavity.isEmpty()) && !numericSetting(cavity, false)) ||
      ((machineChanged || !alarm.isEmpty()) && !numericSetting(alarm, true))) {
    return false;
  }
  const String stamp = installedMachine + "|" + ip + "|" + hardwareType + "|" + cavity + "|" + alarm;
  if (!installPending && !machineChanged && ip == preferences.getString("ip", "") &&
      preferences.getString("board_type", "") == hardwareType &&
      preferences.getString("install_stamp", "") == stamp) {
    return true;
  }

  // A reset during installation must not boot with only half of a new assignment.
  if (!preferences.putBool("install_pending", true)) {
    return false;
  }
  if (machineChanged) {
    for (const char* key : {"index", "qty", "prev_idx", "prev_qty"}) {
      if (preferences.isKey(key) && !preferences.remove(key)) {
        return false;
      }
    }
  }
  if (!save(preferences, "ip", ip) || !save(preferences, "board_type", hardwareType) ||
      (!cavity.isEmpty() && !save(preferences, "cavity", cavity)) ||
      (!alarm.isEmpty() && !save(preferences, "remaining_alarm", alarm)) ||
      !save(preferences, "machine", installedMachine) || !save(preferences, "install_stamp", stamp)) {
    return false;
  }
  return preferences.remove("install_pending");
}
}

namespace BoardDiagnostics {
enum class ReadPath : uint8_t { none, rs232, modbus };
enum class ReadError : uint8_t { none, noReply, rs232Bcc, modbusCrc, badFrame, missingCounter, modbusException };

struct Snapshot {
  uint64_t lastGoodUs = 0;
  uint32_t counter = 0;
  uint8_t modbusExceptionCode = 0;
  uint64_t tableUs = 0;          // last answer about the table number, 0 = never
  uint16_t table = 0;
  uint8_t tableException = 0;    // HMI refused to tell the table (Modbus exception), 0 = none
  uint32_t tableFixes = 0;       // table 0 writes the HMI acknowledged
  int16_t tableFixLast = -1;     // last table 0 write: -1 never, 0 ok, 256 no reply, else exception code
  uint32_t reads = 0;
  uint32_t errors = 0;
  uint32_t streak = 0;
  uint32_t wifiDrops = 0;
  uint32_t tbConnectFailures = 0;
  uint32_t tbPublishFailures = 0;
  ReadPath path = ReadPath::none;
  ReadError error = ReadError::none;
  int legacyMqttState = -1;
  int tbMqttState = -1;
  bool legacyConnected = false;
  bool tbConnected = false;
};

static portMUX_TYPE stateLock = portMUX_INITIALIZER_UNLOCKED;
static Snapshot state;
static bool pollStarted = false;
static bool eventSincePoll = false;

inline Snapshot snapshot() {
  portENTER_CRITICAL(&stateLock);
  const Snapshot copy = state;
  portEXIT_CRITICAL(&stateLock);
  return copy;
}

inline void failureWhileLocked(ReadError error) {
  state.error = error;
  ++state.errors;
  ++state.streak;
  eventSincePoll = true;
}

inline void readFailed(ReadError error) {
  portENTER_CRITICAL(&stateLock);
  failureWhileLocked(error);
  portEXIT_CRITICAL(&stateLock);
}

// The HMI answered with a Modbus exception (02 = illegal address: usually the wrong table).
inline void modbusException(uint8_t code) {
  portENTER_CRITICAL(&stateLock);
  failureWhileLocked(ReadError::modbusException);
  state.modbusExceptionCode = code;
  portEXIT_CRITICAL(&stateLock);
}

// Answer to the table-number read. It never counts as a machine read, good or bad.
inline void tableReply(uint16_t table, uint8_t exception) {
  const uint64_t now = esp_timer_get_time();
  portENTER_CRITICAL(&stateLock);
  state.tableUs = now;
  state.table = table;
  state.tableException = exception;
  portEXIT_CRITICAL(&stateLock);
}

// Result of writing table 0: 0 = acknowledged, 256 = no reply, otherwise the Modbus exception code.
constexpr int16_t tableFixNoReply = 256;
inline void tableFix(int16_t result) {
  portENTER_CRITICAL(&stateLock);
  state.tableFixLast = result;
  state.tableFixes += result == 0;
  portEXIT_CRITICAL(&stateLock);
}

// Latest values of one complete read cycle, copied from the production JSON in loop().
struct Readings {
  uint64_t atUs = 0;
  char a73[16]{}, c305[16]{}, c2[16]{}, c314[16]{}, t300[16]{};
  char index[32]{}, qty[16]{}, cavity[8]{}, alarm[8]{};
  bool qrMissing = false;
};
static Readings readings;

inline void copyText(char* target, size_t size, JsonVariantConst value) {
  String text = value.isNull() ? String() : value.as<String>();
  text.trim();
  strlcpy(target, text.c_str(), size);
}

inline void setReadings(const JsonDocument& production, const String& alarm) {
  Readings next;
  next.atUs = esp_timer_get_time();
  copyText(next.a73, sizeof(next.a73), production["A73"]);
  copyText(next.c305, sizeof(next.c305), production["C305"]);
  copyText(next.c2, sizeof(next.c2), production["C2"]);
  copyText(next.c314, sizeof(next.c314), production["C314"]);
  copyText(next.t300, sizeof(next.t300), production["T300"]);
  copyText(next.index, sizeof(next.index), production["index"]);
  copyText(next.qty, sizeof(next.qty), production["quantity"]);
  copyText(next.cavity, sizeof(next.cavity), production["cavities"]);
  strlcpy(next.alarm, alarm.c_str(), sizeof(next.alarm));
  next.qrMissing = production["qr_missing"] | false;
  portENTER_CRITICAL(&stateLock);
  readings = next;
  portEXIT_CRITICAL(&stateLock);
}

inline Readings readingsSnapshot() {
  portENTER_CRITICAL(&stateLock);
  const Readings copy = readings;
  portEXIT_CRITICAL(&stateLock);
  return copy;
}

inline void readCounter(ReadPath path, String value) {
  value.trim();
  uint32_t counter = 0;
  if (value.isEmpty()) {
    readFailed(ReadError::missingCounter);
    return;
  }
  for (size_t i = 0; i < value.length(); ++i) {
    const char digit = value[i];
    if (digit < '0' || digit > '9' || counter > (UINT32_MAX - (digit - '0')) / 10U) {
      readFailed(ReadError::missingCounter);
      return;
    }
    counter = counter * 10U + (digit - '0');
  }

  const uint64_t now = esp_timer_get_time();
  portENTER_CRITICAL(&stateLock);
  state.lastGoodUs = now;
  state.counter = counter;
  state.path = path;
  state.streak = 0;
  ++state.reads;
  eventSincePoll = true;
  portEXIT_CRITICAL(&stateLock);
}

// Observe the existing polling cadence. Either protocol can satisfy a poll,
// so a board that reads Modbus normally does not log an RS232 timeout first.
// countNext = false: the next request is the table number, so its silence is not a read failure.
inline void nextPoll(bool countNext = true) {
  portENTER_CRITICAL(&stateLock);
  if (state.legacyConnected) {
    if (pollStarted && !eventSincePoll) {
      failureWhileLocked(ReadError::noReply);
    }
    pollStarted = countNext;
    eventSincePoll = false;
  }
  portEXIT_CRITICAL(&stateLock);
}

inline void legacyMqtt(bool connected, int code) {
  portENTER_CRITICAL(&stateLock);
  state.legacyConnected = connected;
  state.legacyMqttState = code;
  if (!connected) {
    pollStarted = false;
    eventSincePoll = false;
  }
  portEXIT_CRITICAL(&stateLock);
}

inline void thingsBoardMqtt(bool connected, int code, bool connectFailure = false, bool publishFailure = false) {
  portENTER_CRITICAL(&stateLock);
  state.tbConnected = connected;
  state.tbMqttState = code;
  state.tbConnectFailures += connectFailure;
  state.tbPublishFailures += publishFailure;
  portEXIT_CRITICAL(&stateLock);
}

inline void wifiLost() {
  portENTER_CRITICAL(&stateLock);
  ++state.wifiDrops;
  portEXIT_CRITICAL(&stateLock);
}

inline const char* errorName(ReadError error) {
  switch (error) {
    case ReadError::noReply: return "no_reply";
    case ReadError::rs232Bcc: return "rs232_bcc";
    case ReadError::modbusCrc: return "modbus_crc";
    case ReadError::badFrame: return "bad_frame";
    case ReadError::missingCounter: return "missing_c307";
    case ReadError::modbusException: return "modbus_exception";
    default: return "none";
  }
}

inline uint32_t readAgeSeconds(const Snapshot& sample) {
  return static_cast<uint32_t>((esp_timer_get_time() - sample.lastGoodUs) / 1000000);
}

inline bool freshCounter(const Snapshot& sample) {
  return sample.lastGoodUs != 0 && readAgeSeconds(sample) <= 120;
}

inline void append(JsonDocument& doc, const Snapshot& sample) {
  doc["legacy_mqtt_connected"] = sample.legacyConnected;
  doc["legacy_mqtt_state"] = sample.legacyMqttState;
  doc["tb_mqtt_connected"] = sample.tbConnected;
  doc["tb_mqtt_state"] = sample.tbMqttState;
  doc["tb_connect_failures"] = sample.tbConnectFailures;
  doc["tb_publish_failures"] = sample.tbPublishFailures;
  doc["wifi_drops"] = sample.wifiDrops;
  doc["read_status"] = !sample.legacyConnected ? "paused_legacy_mqtt" :
      (sample.streak >= 3 || (sample.lastGoodUs && !freshCounter(sample))) ? "failed" :
      sample.lastGoodUs ? "ok" : "waiting";
  doc["read_fail_streak"] = sample.streak;
  doc["read_ok_total"] = sample.reads;
  doc["read_error_total"] = sample.errors;
  doc["read_last_error"] = errorName(sample.error);
  if (sample.error == ReadError::modbusException) {
    doc["modbus_exception_code"] = sample.modbusExceptionCode;
  }
  if (sample.tableUs && esp_timer_get_time() - sample.tableUs <= 180000000ULL) {
    if (sample.tableException) {
      doc["table"] = String("异常码 ") + sample.tableException;
    } else {
      doc["table"] = String(sample.table);
    }
  }
  if (sample.tableFixLast >= 0) {
    doc["table_fix_total"] = sample.tableFixes;
    doc["table_fix_last"] = sample.tableFixLast == 0 ? String("ok") :
        sample.tableFixLast == tableFixNoReply ? String("无回复") :
        String("异常码 ") + sample.tableFixLast;
  }
  if (sample.lastGoodUs) {
    doc["last_read_age_s"] = readAgeSeconds(sample);
    doc["read_protocol"] = sample.path == ReadPath::modbus ? "modbus" : "rs232";
  }
  doc["free_heap"] = ESP.getFreeHeap();
  doc["min_free_heap"] = ESP.getMinFreeHeap();
  doc["reset_reason"] = String(static_cast<int>(esp_reset_reason()));
}

// One summary code for colours and alarm rules; details stay in the other keys.
//   0 正常  1 等待读数/未绑定  2 读不到机器  3 网络或上传异常
constexpr int weakRssi = -75;
inline int statusCode(const Snapshot& sample, bool bound, int rssi) {
  if (!bound) { return 1; }
  if (!sample.legacyConnected || rssi < weakRssi) { return 3; }
  if (sample.streak >= 3 || (sample.lastGoodUs && !freshCounter(sample))) { return 2; }
  return sample.lastGoodUs ? 0 : 1;
}

inline const char* statusText(int code, bool bound) {
  switch (code) {
    case 0: return "正常";
    case 1: return bound ? "等待读数" : "未绑定";
    case 2: return "读不到机器";
    default: return "网络或上传异常";
  }
}
}

// Remote configuration from ThingsBoard shared attributes. The ThingsBoard task
// only queues values here; loop() validates and writes them to Preferences.
namespace BoardRemoteConfig {
constexpr char sharedKeys[] = "machine,cavity,remaining_alarm,ip";

struct Pending {
  bool any = false, hasMachine = false, hasIp = false, hasCavity = false, hasAlarm = false;
  String machine, ip, cavity, alarm;
};

static SemaphoreHandle_t lock = nullptr;
static Pending pending;
static char lastError[96] = "";
static uint32_t version = 0;

inline void init() {
  if (!lock) { lock = xSemaphoreCreateMutex(); }
}

inline String text(JsonVariantConst value) {
  String result = value.as<String>();
  result.trim();
  return result;
}

// Called from the ThingsBoard task with a shared-attribute object.
inline void offer(JsonObjectConst attributes) {
  if (!lock || attributes.isNull()) { return; }
  Pending next;
  if (!attributes["machine"].isNull()) { next.hasMachine = true; next.machine = text(attributes["machine"]); }
  if (!attributes["ip"].isNull()) { next.hasIp = true; next.ip = text(attributes["ip"]); }
  if (!attributes["cavity"].isNull()) { next.hasCavity = true; next.cavity = text(attributes["cavity"]); }
  if (!attributes["remaining_alarm"].isNull()) { next.hasAlarm = true; next.alarm = text(attributes["remaining_alarm"]); }
  if (!(next.hasMachine || next.hasIp || next.hasCavity || next.hasAlarm)) { return; }
  xSemaphoreTake(lock, portMAX_DELAY);
  if (next.hasMachine) { pending.hasMachine = true; pending.machine = next.machine; }
  if (next.hasIp) { pending.hasIp = true; pending.ip = next.ip; }
  if (next.hasCavity) { pending.hasCavity = true; pending.cavity = next.cavity; }
  if (next.hasAlarm) { pending.hasAlarm = true; pending.alarm = next.alarm; }
  pending.any = true;
  xSemaphoreGive(lock);
}

inline bool take(Pending& out) {
  if (!lock) { return false; }
  xSemaphoreTake(lock, portMAX_DELAY);
  const bool any = pending.any;
  if (any) { out = pending; pending = Pending(); }
  xSemaphoreGive(lock);
  return any;
}

inline void setError(const String& message) {
  if (!lock) { return; }
  xSemaphoreTake(lock, portMAX_DELAY);
  strlcpy(lastError, message.c_str(), sizeof(lastError));
  xSemaphoreGive(lock);
  if (message.length()) { Serial.println("[Config] " + message); }
}

inline void setVersion(uint32_t value) {
  if (!lock) { return; }
  xSemaphoreTake(lock, portMAX_DELAY);
  version = value;
  xSemaphoreGive(lock);
}

inline void append(JsonDocument& doc) {
  if (!lock) { return; }
  xSemaphoreTake(lock, portMAX_DELAY);
  doc["config_version"] = version;
  doc["config_error"] = lastError;
  xSemaphoreGive(lock);
}
}

namespace ThingsBoardOta {
constexpr char attrTopic[] = "v1/devices/me/attributes";
constexpr char attrResponse[] = "v1/devices/me/attributes/response/+";
constexpr char chunkResponse[] = "v2/fw/response/+/chunk/+";
constexpr char stateTopic[] = "v1/devices/me/telemetry";
constexpr char attributeRequestPayload[] =
    R"({"sharedKeys":"fw_title,fw_version,fw_size,fw_checksum,fw_checksum_algorithm,fw_url,machine,cavity,remaining_alarm,ip"})";
constexpr char rpcRequest[] = "v1/devices/me/rpc/request/+";
constexpr char rpcRequestPrefix[] = "v1/devices/me/rpc/request/";
constexpr uint32_t chunkSize = 1024;
constexpr uint32_t requestTimeoutMs = 6000;
constexpr uint8_t maxAttempts = 4;
#if CONFIG_IDF_TARGET_ESP32C3
constexpr char firmwareTitle[] = "VIVA-C3";
constexpr esp_chip_id_t expectedChip = ESP_CHIP_ID_ESP32C3;
#elif CONFIG_IDF_TARGET_ESP32S3
constexpr char firmwareTitle[] = "VIVA-S3";
constexpr esp_chip_id_t expectedChip = ESP_CHIP_ID_ESP32S3;
#endif
static std::atomic<bool> restartRequested{false};

class Receiver {
 public:
  explicit Receiver(PubSubClient& mqtt) : mqtt(mqtt) {}

  void connected() {
    if (!online) {
      online = true;
      subscribed = false;
      needsAttributes = true;
      pendingRequest = false;
      reportRuntime = phase != Phase::restart;
      lastSubscribe = millis() - requestTimeoutMs;
    }
  }

  void disconnected() {
    if (!online) {
      return;
    }
    online = false;
    pendingRequest = false;
    if (phase == Phase::receiving || phase == Phase::verify || phase == Phase::select) {
      closeFlash();
      phase = Phase::idle;
      pendingState = nullptr;
    }
  }

  bool transferActive() const { return phase == Phase::receiving; }

  void service() {
    if (!online) {
      return;
    }
    if (!subscribed) {
      if (millis() - lastSubscribe < requestTimeoutMs) {
        return;
      }
      lastSubscribe = millis();
      subscribed = mqtt.subscribe(attrTopic, 1) && mqtt.subscribe(attrResponse, 1) &&
          mqtt.subscribe(chunkResponse, 1) && mqtt.subscribe(rpcRequest, 1);
      if (!subscribed) {
        return;
      }
    }
    if (reportRuntime) {
      announceRuntime();
      return;
    }
    if (pendingState) {
      if (publishState(pendingState, pendingError)) {
        pendingState = nullptr;
        pendingError = nullptr;
      }
      return;
    }
    switch (phase) {
      case Phase::receiving: requestChunk(); return;
      case Phase::verify: verifyImage(); return;
      case Phase::select: selectImage(); return;
      case Phase::restart: restartRequested.store(true); return;
      case Phase::idle: requestAttributes(); return;
    }
  }

  void message(const char* topic, const uint8_t* payload, size_t length) {
    if (phase == Phase::receiving && waitingChunk && strcmp(topic, expectedChunk) == 0) {
      receiveChunk(payload, length);
      return;
    }
    if (strncmp(topic, rpcRequestPrefix, sizeof(rpcRequestPrefix) - 1) == 0) {
      handleRpc(topic + sizeof(rpcRequestPrefix) - 1, payload, length);
      return;
    }
    if (strcmp(topic, attrTopic) == 0) {
      JsonDocument doc;
      const bool parsed = !deserializeJson(doc, payload, length);
      if (parsed) {
        BoardRemoteConfig::offer(doc.as<JsonObjectConst>());
      }
      if (parsed && BoardConfig::thingsBoardOtaEnabled && changesFirmware(doc.as<JsonObjectConst>())) {
        if (phase == Phase::receiving || phase == Phase::verify || phase == Phase::select) {
          closeFlash();
          phase = Phase::idle;
          pendingState = nullptr;
          pendingError = nullptr;
        }
        needsAttributes = true;
        pendingRequest = false;
      }
      return;
    }
    if (phase != Phase::idle || !pendingRequest || strcmp(topic, expectedAttributes) != 0) {
      return;
    }
    pendingRequest = false;
    JsonDocument doc;
    if (deserializeJson(doc, payload, length)) {
      needsAttributes = true;
      return;
    }
    JsonObjectConst root = doc.as<JsonObjectConst>();
    JsonObjectConst shared = root["shared"].as<JsonObjectConst>();
    BoardRemoteConfig::offer(shared.isNull() ? root : shared);
    if (BoardConfig::thingsBoardOtaEnabled) {
      acceptManifest(shared.isNull() ? root : shared);
    }
  }

 private:
  // Two-way RPC from a dashboard button. Only "reboot" for now; the restart
  // waits in loop() until no RS232 reply or HMI write is in progress.
  void handleRpc(const char* requestId, const uint8_t* payload, size_t length) {
    JsonDocument request;
    String method;
    if (!deserializeJson(request, payload, length)) {
      method = request["method"] | "";
    }
    JsonDocument reply;
    if (method == "reboot") {
      reply["result"] = "rebooting";
      restartRequested.store(true);
      Serial.println("[ThingsBoard] Reboot requested from ThingsBoard.");
    } else {
      reply["error"] = "unknown method";
    }
    char topic[64], body[96];
    snprintf(topic, sizeof(topic), "v1/devices/me/rpc/response/%s", requestId);
    const size_t size = serializeJson(reply, body, sizeof(body));
    mqtt.publish(topic, reinterpret_cast<const uint8_t*>(body), size);
  }

  enum class Phase { idle, receiving, verify, select, restart };
  PubSubClient& mqtt;
  Phase phase = Phase::idle;
  const esp_partition_t* target = nullptr;
  esp_ota_handle_t handle = 0;
  mbedtls_sha256_context sha;
  bool flashOpen = false;
  bool shaOpen = false;
  bool online = false;
  bool subscribed = false;
  bool reportRuntime = false;
  bool pendingRequest = false;
  bool needsAttributes = false;
  bool waitingChunk = false;
  const char* pendingState = nullptr;
  const char* pendingError = nullptr;
  uint32_t lastSubscribe = 0, attributeSent = 0, chunkSent = 0;
  uint32_t requestId = 0, packageId = 0, chunkIndex = 0, bytesWritten = 0, total = 0;
  uint8_t attempts = 0;
  char expectedAttributes[58]{}, expectedChunk[59]{};
  String updateVersion, checksum, rejected;

  static bool firmwareKey(const char* key) {
    return key && strncmp(key, "fw_", 3) == 0;
  }

  static bool changesFirmware(JsonObjectConst attributes) {
    for (JsonPairConst pair : attributes) {
      if (firmwareKey(pair.key().c_str())) {
        return true;
      }
    }
    for (JsonVariantConst removed : attributes["deleted"].as<JsonArrayConst>()) {
      if (firmwareKey(removed.as<const char*>())) {
        return true;
      }
    }
    return false;
  }

  bool publishState(const char* state, const char* error = nullptr) {
    JsonDocument packet;
    packet["current_fw_title"] = firmwareTitle;
    packet["current_fw_version"] = BoardConfig::thingsBoardFirmwareVersion;
    if (state) {
      packet["fw_state"] = state;
    }
    if (error) {
      packet["fw_error"] = error;
    }
    char body[384];
    const size_t expected = measureJson(packet);
    if (expected >= sizeof(body)) {
      return false;
    }
    const size_t written = serializeJson(packet, body, sizeof(body));
    return written == expected && mqtt.publish(stateTopic, reinterpret_cast<const uint8_t*>(body), written);
  }

  void announceRuntime() {
    Preferences prefs;
    if (!prefs.begin("tbota", true)) {
      reportRuntime = !publishState(nullptr);
      return;
    }
    const String saved = prefs.getString("pending", "");
    prefs.end();
    if (saved.isEmpty()) {
      reportRuntime = !publishState(nullptr);
      return;
    }
    JsonDocument marker;
    const esp_partition_t* running = esp_ota_get_running_partition();
    const bool parsed = !deserializeJson(marker, saved);
    const bool bootedTarget = parsed && running &&
        marker["address"].as<uint32_t>() == running->address &&
        strcmp(marker["version"] | "", BoardConfig::thingsBoardFirmwareVersion) == 0;
    if (bootedTarget) {
      esp_ota_img_states_t state;
      if (esp_ota_get_state_partition(running, &state) == ESP_OK && state == ESP_OTA_IMG_PENDING_VERIFY &&
          esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) {
        reportRuntime = !publishState("FAILED", "Could not confirm the new boot slot");
        return;
      }
    } else if (parsed) {
      rejected = marker["key"].as<String>();
    }
    if (publishState(bootedTarget ? "UPDATED" : "FAILED",
                     bootedTarget ? nullptr : "Expected firmware did not boot")) {
      if (prefs.begin("tbota", false)) {
        prefs.remove("pending");
        prefs.end();
      }
      reportRuntime = false;
    }
  }

  void requestAttributes() {
    const uint32_t now = millis();
    if (pendingRequest && now - attributeSent >= requestTimeoutMs) {
      pendingRequest = false;
      needsAttributes = true;
    }
    if (!needsAttributes || pendingRequest) {
      return;
    }
    ++requestId;
    char topic[58];
    snprintf(topic, sizeof(topic), "v1/devices/me/attributes/request/%lu", (unsigned long)requestId);
    snprintf(expectedAttributes, sizeof(expectedAttributes), "v1/devices/me/attributes/response/%lu", (unsigned long)requestId);
    attributeSent = now;
    pendingRequest = mqtt.publish(topic, attributeRequestPayload);
    needsAttributes = !pendingRequest;
  }

  String packageKey() const { return updateVersion + ":" + checksum; }

  void acceptManifest(JsonObjectConst data) {
    const char* title = data["fw_title"] | "";
    const char* version = data["fw_version"] | "";
    if (!title[0] || !version[0] || strcmp(title, firmwareTitle) != 0 ||
        strcmp(version, BoardConfig::thingsBoardFirmwareVersion) == 0) {
      return;
    }
    updateVersion = version;
    checksum = data["fw_checksum"] | "";
    checksum.toLowerCase();
    if (packageKey() == rejected) {
      return;
    }
    if ((data["fw_url"] | "")[0]) {
      fail("Use a binary uploaded to ThingsBoard, not an external URL");
      return;
    }
    String algorithm = data["fw_checksum_algorithm"] | "";
    algorithm.toUpperCase();
    algorithm.replace("-", "");
    bool checksumValid = checksum.length() == 64;
    for (size_t i = 0; i < checksum.length() && checksumValid; ++i) {
      const char c = checksum[i];
      checksumValid = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
    }
    if (updateVersion.length() > 64 || algorithm != "SHA256" || !checksumValid ||
        !data["fw_size"].is<uint32_t>()) {
      fail("OTA package needs a version, file size, and SHA-256 checksum");
      return;
    }
    total = data["fw_size"].as<uint32_t>();
    target = esp_ota_get_next_update_partition(nullptr);
    if (!target || total < sizeof(esp_image_header_t) || total > target->size) {
      fail("Image does not fit an inactive OTA app partition");
      return;
    }
    packageId = esp_random() & 0x7fffffffU;
    if (!packageId) { packageId = 1; }
    bytesWritten = 0;
    chunkIndex = 0;
    attempts = 0;
    waitingChunk = false;
    phase = Phase::receiving;
    pendingState = "DOWNLOADING";
  }

  void requestChunk() {
    const uint32_t now = millis();
    if (waitingChunk && now - chunkSent < requestTimeoutMs) {
      return;
    }
    if (attempts == maxAttempts) {
      fail("OTA chunk request timed out");
      return;
    }
    char topic[59], payload[12];
    snprintf(topic, sizeof(topic), "v2/fw/request/%lu/chunk/%lu", (unsigned long)packageId, (unsigned long)chunkIndex);
    snprintf(expectedChunk, sizeof(expectedChunk), "v2/fw/response/%lu/chunk/%lu", (unsigned long)packageId, (unsigned long)chunkIndex);
    snprintf(payload, sizeof(payload), "%lu", (unsigned long)chunkSize);
    ++attempts;
    chunkSent = now;
    mqtt.publish(topic, payload);
    waitingChunk = true;
  }

  void receiveChunk(const uint8_t* payload, size_t length) {
    const size_t expected = min(chunkSize, total - bytesWritten);
    if (length != expected) {
      fail("Unexpected OTA chunk size");
      return;
    }
    if (bytesWritten == 0) {
      esp_image_header_t header;
      memcpy(&header, payload, sizeof(header));
      if (header.magic != ESP_IMAGE_HEADER_MAGIC || header.chip_id != expectedChip) {
        fail("Incorrect ESP32 chip or invalid application image");
        return;
      }
      if (esp_ota_begin(target, OTA_WITH_SEQUENTIAL_WRITES, &handle) != ESP_OK) {
        fail("Could not open the inactive OTA app partition");
        return;
      }
      flashOpen = true;
      mbedtls_sha256_init(&sha);
      shaOpen = true;
      if (mbedtls_sha256_starts(&sha, 0) != 0) {
        fail("Could not initialize SHA-256 verification");
        return;
      }
    }
    if (esp_ota_write(handle, payload, length) != ESP_OK ||
        mbedtls_sha256_update(&sha, payload, length) != 0) {
      fail("Flash write or SHA-256 calculation failed");
      return;
    }
    bytesWritten += length;
    ++chunkIndex;
    attempts = 0;
    waitingChunk = false;
    if (bytesWritten == total) {
      phase = Phase::verify;
      pendingState = "DOWNLOADED";
    }
  }

  void verifyImage() {
    uint8_t digest[32];
    const int error = mbedtls_sha256_finish(&sha, digest);
    mbedtls_sha256_free(&sha);
    shaOpen = false;
    char calculated[65];
    for (size_t i = 0; i < sizeof(digest); ++i) {
      if (error == 0) {
        snprintf(calculated + 2*i, 3, "%02x", (unsigned int)digest[i]);
      }
    }
    if (error != 0 || checksum != calculated) {
      fail("SHA-256 checksum does not match");
      return;
    }
    const esp_err_t result = esp_ota_end(handle);
    flashOpen = false;
    if (result != ESP_OK) {
      fail("ESP32 rejected the firmware image");
      return;
    }
    phase = Phase::select;
    pendingState = "VERIFIED";
  }

  void selectImage() {
    Preferences prefs;
    JsonDocument marker;
    marker["version"] = updateVersion;
    marker["address"] = target->address;
    marker["key"] = packageKey();
    String serialized;
    serializeJson(marker, serialized);
    if (!prefs.begin("tbota", false)) {
      fail("Could not open persisted OTA status");
      return;
    }
    const bool saved = prefs.putString("pending", serialized) == serialized.length();
    if (!saved || esp_ota_set_boot_partition(target) != ESP_OK) {
      prefs.remove("pending");
      prefs.end();
      fail("Could not activate the verified OTA partition");
      return;
    }
    prefs.end();
    phase = Phase::restart;
    pendingState = "UPDATING";
  }

  void closeFlash() {
    if (flashOpen) {
      esp_ota_abort(handle);
      flashOpen = false;
    }
    if (shaOpen) {
      mbedtls_sha256_free(&sha);
      shaOpen = false;
    }
    waitingChunk = false;
  }

  void fail(const char* error) {
    closeFlash();
    rejected = packageKey();
    phase = Phase::idle;
    pendingState = "FAILED";
    pendingError = error;
    Serial.printf("[ThingsBoard OTA] %s\n", error);
  }
};
}

namespace ThingsBoardTelemetry {
constexpr char topic[] = "v1/devices/me/telemetry";
constexpr char provisionRequest[] = "/provision/request";
constexpr char provisionResponse[] = "/provision/response";
constexpr uint32_t heartbeatMs = 60000;
constexpr uint32_t initialRetryMs = 5000;
constexpr uint32_t maxRetryMs = 60000;
constexpr uint32_t provisionWaitMs = 6000;

// Copied before starting the task. The ThingsBoard task owns its TCP and MQTT
// objects and never uses the legacy client.
//   deviceName: VB- + factory (eFuse) MAC, so it never changes with machine or IP.
//   token: HMAC-SHA256(provision secret, deviceName), first 20 hex characters.
//          The board can always work it out again, even after its storage is erased.
struct Identity {
  char machine[31];
  char deviceName[16];
  char mac[18];
  char token[21];
  bool bound;
};

// Provisioning reply, written by the MQTT callback in the same task.
static int provisionResult = 0;  // 0 waiting, 1 success, -1 failure
static char provisionMessage[96] = "";

inline void makeIdentity(Identity& identity, const String& machine, bool bound) {
  uint8_t mac[6] = {};
  esp_efuse_mac_get_default(mac);
  snprintf(identity.deviceName, sizeof(identity.deviceName), "VB-%02X%02X%02X%02X%02X%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  snprintf(identity.mac, sizeof(identity.mac), "%02X:%02X:%02X:%02X:%02X:%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  uint8_t digest[32] = {};
  const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  mbedtls_md_hmac(sha256,
                  reinterpret_cast<const unsigned char*>(BoardConfig::tbProvisionSecret), strlen(BoardConfig::tbProvisionSecret),
                  reinterpret_cast<const unsigned char*>(identity.deviceName), strlen(identity.deviceName), digest);
  for (size_t i = 0; i < 10; ++i) {
    snprintf(identity.token + 2 * i, 3, "%02x", static_cast<unsigned int>(digest[i]));
  }
  machine.toCharArray(identity.machine, sizeof(identity.machine));
  identity.bound = bound;
}

// First connection of a new board: ask ThingsBoard to create device "VB-<MAC>"
// in profile "VIVA板子" with the board's own token. Returns true on success.
inline bool provision(PubSubClient& mqtt, WiFiClient& socket, const Identity& identity) {
  socket.stop();
  provisionResult = 0;
  provisionMessage[0] = '\0';
  if (!mqtt.connect(identity.deviceName, "provision", nullptr)) {
    snprintf(provisionMessage, sizeof(provisionMessage), "provision connect failed (%d)", mqtt.state());
    return false;
  }
  mqtt.subscribe(provisionResponse);
  JsonDocument request;
  request["deviceName"] = identity.deviceName;
  request["provisionDeviceKey"] = BoardConfig::tbProvisionKey;
  request["provisionDeviceSecret"] = BoardConfig::tbProvisionSecret;
  request["credentialsType"] = "ACCESS_TOKEN";
  request["token"] = identity.token;
  char body[256];
  const size_t size = serializeJson(request, body, sizeof(body));
  mqtt.publish(provisionRequest, reinterpret_cast<const uint8_t*>(body), size);
  const uint32_t started = millis();
  while (provisionResult == 0 && millis() - started < provisionWaitMs && mqtt.loop()) {
    vTaskDelay(pdMS_TO_TICKS(50));
  }
  mqtt.disconnect();
  socket.stop();
  if (provisionResult == 0) {
    strlcpy(provisionMessage, "no provisioning reply", sizeof(provisionMessage));
  }
  Serial.printf("[ThingsBoard] Provisioning %s: %s\n", identity.deviceName,
                provisionResult > 0 ? "registered" : provisionMessage);
  return provisionResult > 0;
}

inline void provisionReply(const uint8_t* payload, size_t length) {
  JsonDocument reply;
  if (deserializeJson(reply, payload, length)) {
    provisionResult = -1;
    strlcpy(provisionMessage, "unreadable provisioning reply", sizeof(provisionMessage));
    return;
  }
  const char* status = reply["status"] | "";
  provisionResult = strcmp(status, "SUCCESS") == 0 ? 1 : -1;
  strlcpy(provisionMessage, reply["errorMsg"] | status, sizeof(provisionMessage));
}

inline void addText(JsonDocument& doc, const char* key, const char* value) {
  if (value && value[0]) { doc[key] = value; }
}

inline bool publish(PubSubClient& mqtt, const Identity& identity, uint32_t& reportedReads) {
  JsonDocument telemetry;
  const int rssi = WiFi.RSSI();
  const auto sample = BoardDiagnostics::snapshot();
  const int code = BoardDiagnostics::statusCode(sample, identity.bound, rssi);
  telemetry["status"] = code;
  telemetry["status_text"] = BoardDiagnostics::statusText(code, identity.bound);
  telemetry["bound"] = identity.bound;
  telemetry["device_name"] = identity.deviceName;
  telemetry["machine"] = identity.machine;
  telemetry["ip"] = WiFi.localIP().toString();
  telemetry["rssi"] = rssi;
  telemetry["bssid"] = WiFi.BSSIDstr();
  telemetry["mac"] = identity.mac;
  telemetry["board_type"] = BoardProvisioning::hardwareType;
  telemetry["fw_version"] = BoardConfig::thingsBoardFirmwareVersion;
  telemetry["uptime"] = static_cast<uint32_t>(esp_timer_get_time() / 1000000);
  BoardDiagnostics::append(telemetry, sample);
  BoardRemoteConfig::append(telemetry);
  const bool includeCounter = sample.reads != reportedReads && BoardDiagnostics::freshCounter(sample);
  if (includeCounter) {
    telemetry["C307"] = sample.counter;
  }
  // The other values of the last complete read cycle, while it is recent.
  const auto values = BoardDiagnostics::readingsSnapshot();
  if (values.atUs && esp_timer_get_time() - values.atUs <= 120000000ULL) {
    addText(telemetry, "A73", values.a73);
    addText(telemetry, "C305", values.c305);
    addText(telemetry, "C2", values.c2);
    addText(telemetry, "C314", values.c314);
    addText(telemetry, "T300", values.t300);
    addText(telemetry, "index", values.index);
    addText(telemetry, "qty", values.qty);
    addText(telemetry, "cavity", values.cavity);
    addText(telemetry, "remaining_alarm", values.alarm);
    telemetry["qr_missing"] = values.qrMissing;
  }
  char body[1536];
  const size_t expected = measureJson(telemetry);
  if (expected >= sizeof(body)) {
    return false;
  }
  const size_t size = serializeJson(telemetry, body, sizeof(body));
  if (size != expected || !mqtt.publish(topic, reinterpret_cast<const uint8_t*>(body), size)) {
    return false;
  }
  if (includeCounter) {
    reportedReads = sample.reads;
  }
  return true;
}

inline void runSession(const Identity& identity) {
  WiFiClient socket;
  socket.setConnectionTimeout(1200);
  PubSubClient mqtt(socket);
  ThingsBoardOta::Receiver ota(mqtt);
  mqtt.setCallback([&ota](char* topic, uint8_t* payload, unsigned int length) {
    if (strcmp(topic, provisionResponse) == 0) {
      provisionReply(payload, length);
      return;
    }
    ota.message(topic, payload, length);
  });
  mqtt.setServer(BoardConfig::thingsBoardHost, BoardConfig::thingsBoardPort);
  mqtt.setSocketTimeout(2);
  mqtt.setKeepAlive(30);
  if (!mqtt.setBufferSize(1700)) {
    Serial.println("[ThingsBoard] Cannot allocate MQTT buffer.");
    BoardDiagnostics::thingsBoardMqtt(false, mqtt.state(), false, true);
    return;
  }

  uint32_t lastAttempt = 0;
  uint32_t retryDelay = 0;
  uint32_t backoff = initialRetryMs;
  uint32_t lastPublish = 0;
  uint32_t reportedReads = 0;
  bool publishNow = true;
  for (;;) {
    const uint32_t now = millis();
    if (WiFi.status() != WL_CONNECTED) {
      if (mqtt.connected()) {
        socket.stop();
        mqtt.connected();
      }
      ota.disconnected();
      BoardDiagnostics::thingsBoardMqtt(false, mqtt.state());
      retryDelay = 0;
      backoff = initialRetryMs;
    } else {
      if (!mqtt.connected() && now - lastAttempt >= retryDelay) {
        bool connected = mqtt.connect(identity.deviceName, identity.token, nullptr);
        // 4 = bad credentials, 5 = not authorized: the device does not exist yet.
        if (!connected && (mqtt.state() == MQTT_CONNECT_BAD_CREDENTIALS || mqtt.state() == MQTT_CONNECT_UNAUTHORIZED) &&
            provision(mqtt, socket, identity)) {
          connected = mqtt.connect(identity.deviceName, identity.token, nullptr);
        }
        if (connected) {
          ota.connected();
          publishNow = true;
          BoardDiagnostics::thingsBoardMqtt(true, mqtt.state());
          retryDelay = initialRetryMs;
          backoff = initialRetryMs;
          Serial.printf("[ThingsBoard] MQTT connected as %s.\n", identity.deviceName);
        } else {
          BoardDiagnostics::thingsBoardMqtt(false, mqtt.state(), true);
          retryDelay = backoff;
          backoff = min(backoff * 2, maxRetryMs);
          Serial.printf("[ThingsBoard] MQTT connect failed (%d).\n", mqtt.state());
        }
        lastAttempt = millis();
      }
      if (mqtt.connected() && mqtt.loop()) {
        ota.service();
        if (publishNow || now - lastPublish >= heartbeatMs) {
          if (publish(mqtt, identity, reportedReads)) {
            lastPublish = millis();
            publishNow = false;
          } else {
            // Reconnect with delay rather than spinning on a broken transport.
            socket.stop();
            mqtt.connected();
            ota.disconnected();
            BoardDiagnostics::thingsBoardMqtt(false, mqtt.state(), false, true);
            lastAttempt = millis();
            retryDelay = initialRetryMs;
          }
        }
      } else {
        ota.disconnected();
        BoardDiagnostics::thingsBoardMqtt(false, mqtt.state());
      }
    }
    vTaskDelay(pdMS_TO_TICKS(ota.transferActive() ? 15 : 250));
  }
}

inline void run(void* context) {
  runSession(*static_cast<const Identity*>(context));
  vTaskDelete(nullptr);
}

static Identity identity;

inline void begin(const String& machine, bool bound) {
  makeIdentity(identity, machine, bound);
  if (!BoardConfig::thingsBoardEnabled) {
    return;
  }
  if (xTaskCreate(run, "thingsboard", 8192, &identity, 1, nullptr) != pdPASS) {
    Serial.println("[ThingsBoard] Cannot start telemetry task.");
  }
}
}

// ==========================================
// 1. CONFIGURATION
// ==========================================
const char* versionNum = "2026-09-18 Ver 21.2";


/* Development Network Info */
// dev: uncomment line 1613&1655 ip preference and staticIP
// const char* ssid = "VMWMS";
// const char* password = "VivaWMS0622";
/* Production Network Info */
const char* ssid = "VREADER";
const char* password = "%hBk+364y5";
bool offlineMode = false; // DO NOT COMMENT
static bool productionConfigured = false;
// tb6 remote configuration state
static bool unboundMode = false;         // no machine assignment yet: ThingsBoard only
static bool unboundPreferences = false;  // Preferences opened while unbound
static bool ipTrial = false;             // running on an IP set remotely, not yet confirmed
const unsigned long ipTrialTimeoutMs = 5UL * 60UL * 1000UL;
void setupUnbound(bool preferencesOpen);
void applyRemoteConfig();
void checkIpTrial(bool legacyConnected);

/* Development MQTT Broker */
// const char* mqtt_broker = "172.21.83.28";
// const char* board_value_topic = "viva/dev";
// const char* topic = "viva/bot/dev";
/* Production MQTT Broker */
const char* mqtt_broker = "172.21.83.28";
const char* board_value_topic = "viva/testing";
const char* topic = "viva/bot";
const int mqtt_port = 1883; // DO NOT COMMENT

// ==========================================
// 2. GLOBAL OBJECTS & VARIABLES
// ==========================================
#define ELEMENT_SIZE  10
#define QUEUE_SIZE    5000
#define rs485         Serial0
// RS485 is UART0. With "USB CDC On Boot" disabled, Serial is also UART0, so every debug
// print goes onto the RS485 line and the touch screen never answers. Refuse to build that way.
#if !ARDUINO_USB_CDC_ON_BOOT
#error "Arduino IDE: Tools > USB CDC On Boot must be Enabled (Serial would share UART0 with RS485)."
#endif
/* Define pins for RS485 */
int DE_PIN;  // Data Enable pin for RS485

Preferences preferences;

unsigned long startTime;
unsigned long boardStartTime;
unsigned long previousMillisScanner = 0;
unsigned long previousMillisScanner1 = 0;
const unsigned long interval = 5UL * 60UL * 1000UL; // 5 minutes in milliseconds
unsigned long lastWiFiCheck = 0;
const long checkInterval = 5000; // Check every 5 seconds
const long checkScanInterval = 20000;

byte sendCmd[] = {
  0x7E, 0x00, 
  0x08, 
  0x01, 
  0x00, 0x02, 
  0x01, 
  0x02, 0xDA   // No CRC check sum
};

// ESP.restart()

// Modbus variables
// Buffer for incoming data
byte receivedData[256];
int dataIndex = 0;
// Create a JsonDocument to hold the parsed JSON
JsonDocument ModbusJson;

// Global variables for timing and state
unsigned long lastSendTime = 0;
unsigned long lastReceiveTime = 0;
bool messageInProgress = false;

String ModbusMessage = "";

// Modbus command structures
struct ModbusCmd {
    byte address;
    byte function;
    byte data[20];  // Buffer for command data
    byte length;    // Total length including address and function
};

ModbusCmd commands_485 = {0x01, 0x03, {0x80, 0x00, 0x00, 0x0A}, 6}; // Read 10 holding registers from 0x8000.

// MONITOUCH: 4320H holds the number of the Modbus memory table in use. FC03, read only.
ModbusCmd commandTable = {0x01, 0x03, {0x43, 0x20, 0x00, 0x01}, 6};
static bool tablePending = false;          // the last RS485 request was the table number
static uint8_t pollsSinceTable = 10;       // first table read shortly after boot
constexpr uint8_t pollsPerTableRead = 12;  // 12 x 5 s = once a minute
// 65535 = no table selected. Only then select table 0 (FC06), at most once a minute;
// any other number is left alone and only reported.
ModbusCmd commandTableZero = {0x01, 0x06, {0x43, 0x20, 0x00, 0x00}, 6};
constexpr uint16_t tableNotSelected = 0xFFFF;
static bool tableZeroDue = false;          // send the write at the next poll slot
static bool tableZeroPending = false;      // the last RS485 request was the write
static unsigned long tableZeroSentMs = 0;
static bool tableZeroEverSent = false;

// WiFi and MQTT clients
WiFiClient espClient;
PubSubClient client(espClient);

// Variables and JSON document
String originalResponse1 = "";
JsonDocument im_data;
String commands[] = { "A73", "C307", "T300", "C305", "C2", "C314" };
int currentCommandIndex = 0;

// Last values sent for "C307", "A73", and "index"
String lastC307Value = "";
String lastA73Value = "";
String lastIndexValue = "";
String lastC305Value = "";
String lastC2Value = "";
String lastC314Value = "";
String currentC305Value = "";
String SavedCavity;
String newC2;
String SavedCavityStartMeter;
String SavedRXTX;
String SavedMachineNum;
String SavedIndexNum = "";
String SavedQTY;
String SavedRemainingAlarm;
String storedIP;
char* endptr;
int remaining_shots;
int msgDuplicate = 0;
bool newOrderWritingFlag = false;
String machineDivision;
bool newOrderFlag = false;
bool newOrderNotificationFlag = false;
bool prodEndAlertSent = false;
bool prodEndNotificationSent = false;
bool A73ChangeFlag = false;
bool qr_missing = false;


// MQTT reconnection backoff state
unsigned long mqttLastAttempt = 0;
unsigned long mqttReconnectDelay = 1000;  // Start at 1 second, doubles up to 30 seconds
const unsigned long mqttMaxDelay = 30000; // Maximum backoff: 30 seconds
unsigned long mqttDownSince = 0;          // 0 = MQTT connected

// WiFi watchdog state
unsigned long wifiDownSince = 0;          // 0 = WiFi connected
unsigned long wifiLastAttempt = 0;
unsigned long wifiLastRssiCheck = 0;
int weakRssiCount = 0;
const unsigned long wifiRetryInterval = 10000;       // WiFi.reconnect() every 10 s while down
const unsigned long wifiRescanInterval = 60000;      // full disconnect + begin (rescan for strongest AP) every 60 s while down
const unsigned long wifiRestartTimeout = 600000;     // restart board after 10 min without WiFi
const unsigned long mqttForceWifiTimeout = 180000;   // WiFi up but MQTT down for 3 min -> force WiFi reconnect
const unsigned long mqttRestartTimeout = 600000;     // WiFi up but MQTT down for 10 min -> restart board
const unsigned long rssiCheckInterval = 60000;
const int weakRssiThreshold = -78;                   // dBm
const int weakRssiChecksBeforeRoam = 3;              // weak for 3 consecutive minutes -> look for a stronger AP
const int roamMinGainDb = 8;                         // only switch AP if at least 8 dB stronger

// Instantiate queue (with possible overwriting to ensure treatment of EOT_CHAR even if message longer than queue)
cppQueue commandQueue(ELEMENT_SIZE, QUEUE_SIZE, FIFO);

#pragma region MQTT

void clearJsonData() {
  im_data.clear();
}

void setupMQTT() {
  client.setServer(mqtt_broker, mqtt_port);
  client.setCallback(callback);
  // Default socket timeout is 15 s, which freezes loop() on a weak link.
  client.setSocketTimeout(5);
  client.setBufferSize(512);
  // Keepalive: 60 seconds so broker detects ghost sessions quickly.
  // Previously was 10000 (seconds!) which caused stale sessions to linger
  // and block new connections from the same client ID.
  client.setKeepAlive(60);

  if (!offlineMode && !client.connected()) {
    String client_id = "esp32-client-";
    client_id += String(WiFi.macAddress());
    Serial.printf("The client %s connects to the MQTT broker\n", client_id.c_str());

    // cleanSession=true: broker discards any old session for this client ID,
    // preventing the "already connected, closing old connection" storm.
    if (client.connect(client_id.c_str(), NULL, NULL, NULL, 0, false, NULL, true)) {
      Serial.println("MQTT broker connected");
      mqttReconnectDelay = 1000;  // Reset backoff on successful connect
      client.subscribe(topic);
    } else {
      Serial.print("MQTT connect failed with state ");
      Serial.println(client.state());
    }
  }
}

// Reconnects to MQTT with exponential backoff to avoid hammering the broker.
// Call this from loop() instead of setupMQTT() when the connection is lost.
void reconnectMQTT() {
  if (client.connected()) return;
  if (offlineMode) return;
  if (WiFi.status() != WL_CONNECTED) return;  // Wait for WiFi first

  unsigned long now = millis();
  if (now - mqttLastAttempt < mqttReconnectDelay) return;  // Respect backoff

  mqttLastAttempt = now;

  String client_id = "esp32-client-";
  client_id += String(WiFi.macAddress());
  Serial.printf("Attempting MQTT reconnect as %s (backoff %lums)...\n",
                client_id.c_str(), mqttReconnectDelay);

  // cleanSession=true prevents duplicate-ID conflicts on the broker
  if (client.connect(client_id.c_str(), NULL, NULL, NULL, 0, false, NULL, true)) {
    Serial.println("MQTT reconnected successfully");
    mqttReconnectDelay = 1000;  // Reset backoff
    client.subscribe(topic);
  } else {
    Serial.print("MQTT reconnect failed, state=");
    Serial.println(client.state());
    // Exponential backoff: double the delay, cap at mqttMaxDelay
    mqttReconnectDelay = min(mqttReconnectDelay * 2, mqttMaxDelay);
    Serial.print("Next attempt in ms: ");
    Serial.println(mqttReconnectDelay);
  }
}

void callback(char* topic, byte* payload, unsigned int length) {
  Serial.print("Message arrived in topic: ");
  Serial.println(topic);
  Serial.print("Message: ");
  for (int i = 0; i < length; i++) {
    Serial.print((char)payload[i]);
  }
  Serial.println();
  Serial.println("-----------------------");
  String topicStr = String(topic);

  if (topicStr == "VIVA/Bot") {
    Serial.println("topic == VIVA/Bot");
    // Handle message from VIVA/Bot
    String msg = "";
    for (int i = 0; i < length; i++) {
      msg += (char)payload[i];
    }
    // Variables to hold extracted values
    String machine_value;
    String cavity_value;
    String index_value;
    String quantity_value;
    String qty_value;

    // Find the start positions of the "Machine:" and "Cavity:" values
    int machineStart = msg.indexOf("Machine: ") + 9;  // 9 is the length of "Machine: "
    int machineEnd = msg.indexOf(",", machineStart);  // Find the comma after the Machine value

    int cavityStart = msg.indexOf("Cavity: ") + 8;  // 8 is the length of "Cavity: "
    int cavityEnd = msg.length();                   // Find the closing brace after the Cavity value

    int indexStart = msg.indexOf("Index: ") + 7;    // 7 is the length of "Index: "
    int indexEnd = msg.length();                    // Find the closing brace after the Index value

    // int qtyStart = msg.indexOf("Quantity: ") + 10;    // 10 is the length of "Quantity: "
    // int qtyEnd = msg.length();        

    Serial.print("cavityStart: ");
    Serial.println(cavityStart);

    Serial.print("indexStart: ");
    Serial.println(indexStart);

    // Serial.print("qtyStart: ");
    // Serial.println(qtyStart);


    // Extract the values using substring
    if (machineStart != 8) {  // If not found, indexOf will be -1. However, the value will be added 9 nevertheless
      machine_value = msg.substring(machineStart, machineEnd);
    }

    if (cavityStart != 7) {
        cavity_value = msg.substring(cavityStart, cavityEnd);

        // Print the extracted values
        Serial.print("Machine: ");
        Serial.println(machine_value);
        Serial.print("Cavity: ");
        Serial.println(cavity_value);

      if (machine_value == SavedMachineNum) {
        calculate_shots_remaining(cavity_value);
        preferences.putString("cavity", cavity_value);
        preferences.putString("cavitySmeter", lastC307Value);  // Record the start meter of the new cavity
        SavedCavity = cavity_value;
        newOrderFlag = false; 
      }
    }
    
    if (indexStart != 6) {
      index_value = msg.substring(indexStart, indexEnd);

      if (machine_value == SavedMachineNum) {
        if (SavedIndexNum != index_value) {
          // Print the extracted values
          Serial.print("Machine: ");
          Serial.println(machine_value);
          Serial.print("New Index: ");
          Serial.println(index_value);

          // write into ROM
          newIndexChangesNotification(SavedIndexNum, index_value);
          preferences.putString("prev_idx", preferences.getString("index", ""));
          SavedIndexNum = index_value;
          preferences.putString("index", index_value);
        } else {
          Serial.println("SavedIndexNum == index_value");
        }
      }
    }

	/*
    if (qtyStart != 10) {
      qty_value = msg.substring(qtyStart, qtyEnd);

        // Print the extracted values
        Serial.print("Machine: ");
        Serial.println(machine_value);
        Serial.print("Quantity: ");
        Serial.println(qty_value);

      if (machine_value == SavedMachineNum) {
        unsigned long startTime = millis();
        while (!Serial1.available() && millis() - startTime < 8000) {
          // Wait for response or timeout (8 second)
        }
        update_quantity(qty_value);
        // Update ram's quantity
        SavedQTY = qty_value;
      }
    }
	*/
  }
}

String cleanResult(String result) {
  result.trim();
  String cleanedResult = "";
  for (int i = 0; i < result.length(); i++) {
    char c = result.charAt(i);
    if (isdigit(c) || c == '.' || c == '-') {
      cleanedResult += c;
    }
  }

  if (cleanedResult.toFloat()) {
    float resultValue = cleanedResult.toFloat();

    if (resultValue == static_cast<int>(resultValue)) {
      return String(static_cast<int>(resultValue));
    } else {
      char resultBuffer[10];
      dtostrf(resultValue, 5, 2, resultBuffer);
      return resultBuffer;
    }
  } else {
    return cleanedResult;
  }
}

enum class Rs232Result { pending, frame, noReply, badFrame };
Rs232Result pollRs232();

constexpr uint32_t rs232RequestGapMs = 50;
constexpr uint32_t rs232ReplyTimeoutMs = 1000;
constexpr uint32_t rs232MaxTransactionMs = 2000;
constexpr size_t rs232MaxFrameBytes = 256;
static bool rs232Waiting = false;
static bool rs232Overflow = false;
static uint32_t rs232SentAt = 0;
static uint32_t rs232LastByteAt = 0;
static uint32_t rs232FinishedAt = 0;

void finishRs232Poll(uint32_t now) {
  rs232Waiting = false;
  rs232FinishedAt = now;
}

Rs232Result pollRs232() {
  const uint32_t now = millis();
  if (!rs232Waiting) {
    if (now - rs232FinishedAt < rs232RequestGapMs) {
      return Rs232Result::pending;
    }
    originalResponse1.remove(0);
    rs232Overflow = false;
    sendCommand(commands[currentCommandIndex].c_str());
    rs232SentAt = millis();
    rs232LastByteAt = rs232SentAt;
    rs232Waiting = true;
    return Rs232Result::pending;
  }

  // Limit work per loop pass so a noisy UART cannot monopolize the loop.
  for (size_t received = 0; received < 32 && Serial1.available(); ++received) {
    const int next = Serial1.read();
    if (next < 0) {
      break;
    }
    rs232LastByteAt = now;
    if (next == '\n') {
      finishRs232Poll(now);
      return rs232Overflow ? Rs232Result::badFrame : Rs232Result::frame;
    }
    if (originalResponse1.length() < rs232MaxFrameBytes && !rs232Overflow) {
      if (!originalResponse1.concat(static_cast<char>(next))) {
        rs232Overflow = true;
      }
    } else {
      rs232Overflow = true;
    }
  }

  const bool idleTimedOut = now - rs232LastByteAt >= rs232ReplyTimeoutMs;
  if (idleTimedOut || now - rs232SentAt >= rs232MaxTransactionMs) {
    finishRs232Poll(now);
    if (rs232Overflow || !idleTimedOut) {
      return Rs232Result::badFrame;
    }
    // Preserve the old parser's handling of a checksum-valid, unterminated reply.
    return originalResponse1.isEmpty() ? Rs232Result::noReply : Rs232Result::frame;
  }
  return Rs232Result::pending;
}

void handleRs232Reply() {
  String trimedResponse = originalResponse1;

  trimedResponse.replace((char)0x02, ' ');
  trimedResponse.replace((char)0x03, ' ');
  trimedResponse.replace((char)0x04, ' ');
  trimedResponse.trim();

  int spaceIndex = trimedResponse.indexOf(' ');
  String command = trimedResponse.substring(0, spaceIndex);
  String result = trimedResponse.substring(spaceIndex + 1);
  const int responseLength = originalResponse1.length();
  const bool hasChecksum = responseLength >= 3;
  const char checksum = hasChecksum ? originalResponse1[responseLength - 2] : 0;

  // calculate checksum
  byte bcc1 = 0;  // BCC initialization

  for (int i = 1; i < responseLength - 3; i++) {
    if (originalResponse1[i] != (char)0x02 || originalResponse1[i] != (char)0x04) {
      bcc1 ^= originalResponse1[i];
    }
  }

  bcc1 ^= 0x03;



  // compare checksum (ASCII to char)
  if (hasChecksum && bcc1 == int(checksum)) {
    result = cleanResult(result);
    im_data[command] = result;
    currentCommandIndex++;
  } else {
    BoardDiagnostics::readFailed(hasChecksum ? BoardDiagnostics::ReadError::rs232Bcc
                                              : BoardDiagnostics::ReadError::badFrame);
  }
}

void loop_mqtt() {
  client.loop();

  if (currentCommandIndex < sizeof(commands) / sizeof(commands[0])) {
    switch (pollRs232()) {
    case Rs232Result::frame:
      handleRs232Reply();
      break;
    case Rs232Result::noReply:
      readModbusData();
      processModbusMessage();
      break;
    case Rs232Result::badFrame:
      BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
      break;
    case Rs232Result::pending:
      break;
    }
  }

  if (currentCommandIndex >= sizeof(commands) / sizeof(commands[0])) {
    String jsonData;
    JsonDocument tempJson;                                       // Temporary JSON document to reorder keys
    tempJson["machine"] = preferences.getString("machine", "");  // Add the "machine" key
    String index = preferences.getString("index", "");           // Add the "index" key
    if (index.length() > 0) {
      index += '#';
      if (SavedMachineNum == "T21")
        index += 'C';
      else
        index += preferences.getString("machine").charAt(0);
    }
    tempJson["index"] = index;
    tempJson["quantity"] = preferences.getString("qty", "");     // Add the "QTY" key
    tempJson["cavities"] = preferences.getString("cavity", "");  // Add the "cavities" key
    tempJson["qr_missing"] = qr_missing;  // Add the "qr_missing" key

    // Add the rest of the data to the temporary JSON document
    for (JsonPair kv : im_data.as<JsonObject>()) {
      tempJson[kv.key()] = kv.value();
    }

    serializeJson(tempJson, jsonData);
    Serial.println("JSON Data:");
    Serial.println(jsonData);
    BoardDiagnostics::setReadings(tempJson, SavedRemainingAlarm);

    // Compare only "C307", "A73", and "index"
    String currentC307Value = im_data["C307"].as<String>();
    BoardDiagnostics::readCounter(BoardDiagnostics::ReadPath::rs232, currentC307Value);
    String currentA73Value = im_data["A73"].as<String>();
    String currentIndexValue = im_data["index"].as<String>();
    currentC305Value = im_data["C305"].as<String>();
    lastC2Value = im_data["C2"].as<String>();
    lastC314Value = im_data["C314"].as<String>();  // Alert on remaining xx shots

    if (currentA73Value != lastA73Value) {
      A73ChangeFlag = true;
    }

    if (currentC307Value != lastC307Value || currentA73Value != lastA73Value || currentIndexValue != lastIndexValue || currentC305Value != lastC305Value) {  // Compare with last values
      client.publish(board_value_topic, jsonData.c_str());
      lastC307Value = currentC307Value;  // Update the last values sent
      Serial.print("lastC307Value = ");
      Serial.println(lastC307Value);
      lastA73Value = currentA73Value;
      lastIndexValue = currentIndexValue;
      lastC305Value = currentC305Value;
      msgDuplicate = 0;
    } else {
      if (msgDuplicate%4 == 0) {
        client.publish(board_value_topic, jsonData.c_str());
        Serial.print("JSON data is the same as last time. Publishing message: ");
        Serial.println(jsonData.c_str());
        msgDuplicate = 0;
      }
      Serial.print("JSON data is the same as last time. Message duplicate counter: ");
      Serial.println(msgDuplicate);
      // print("JSON data is the same as last time. Message duplicate counter: ");
      // println(String(msgDuplicate));
      msgDuplicate++;
    }
    clearJsonData();
    currentCommandIndex = 0;
  }
}
#pragma endregion

AsyncWebServer asyncserver(443);

#pragma region OTA

/*
 * Login page
 */

#pragma endregion

SoftwareSerial* mySerial;

String originalResponse = "";  // Variable to store the original response

#pragma region QR_Code_Scanner

void sendHexCommand(const String& command, const String& value) {
  print("Sending: ");  // Start printing the sending string

  Serial1.write(0x02);  // STX (Start of Text)
  print("02 ");         // Print STX to Serial Monitor in hex

  byte bcc = 0;  // BCC initialization

  // Send the command as hexadecimal values and update BCC
  for (size_t i = 0; i < command.length(); i++) {
    Serial1.write(command[i]);
    print(String(command[i], HEX));  // Print each character to Serial Monitor in hex
    print(" ");
    bcc ^= command[i];  // Update BCC with XOR of the character
  }

  // Add spaces and update BCC
  Serial1.write(' ');  // Space
  print("20 ");        // Print space in hex
  bcc ^= ' ';          // Update BCC with XOR of the space
  Serial1.write(' ');  // Another space
  print("20 ");        // Print another space in hex
  bcc ^= ' ';          // Update BCC with XOR of the space

  // Send the value as hexadecimal values and update BCC
  for (size_t i = 0; i < value.length(); i++) {
    Serial1.write(value[i]);
    print(String(value[i], HEX));  // Print each character to Serial Monitor in hex
    print(" ");
    bcc ^= value[i];  // Update BCC with XOR of the character
  }

  Serial1.write(0x03);  // ETX (End of Text)
  print("03 ");         // Print ETX to Serial Monitor in hex
  bcc ^= 0x03;          // Update BCC with XOR of ETX

  // Send BCC
  Serial1.write(bcc);       // BCC
  print(String(bcc, HEX));  // Print BCC to Serial Monitor in hex

  Serial.println();  // New line for the next send
  if (!offlineMode) {
    WebSerial.println();
  }

  // Wait for the response
  delay(1);  // Adjust delay as necessary for device response time

  // unsigned long startTime_1 = millis();
  // while (!Serial1.available() && millis() - startTime_1 < 1000) {
  //   // Wait for response or timeout (1 second)
  // }

  // Read the response if available
  if (Serial1.available()) {
    originalResponse = Serial1.readStringUntil('\n');  // Read until newline or timeout
    println("Received: " + originalResponse);          // Print the response to Serial Monitor
  }
}

void setup_qrCodeScanner() {
  // Serial.begin(9600);                     // Initialize the USB Serial port for debugging
  // Serial1.begin(9600, SERIAL_8E1, 1, 0);  // Initialize Serial1 for RS232 communication
  if (SavedRXTX == "S3") {
    // if (SavedMachineNum == "C10")
    //   mySerial = new SoftwareSerial(44, 43);
    // else
      mySerial = new SoftwareSerial(43, 44);
  } else
    mySerial = new SoftwareSerial(21, 20);

  mySerial->begin(9600);  // Start software serial at 9600 baud
}

void loop_qrCodeScanner() {
  if (!commandQueue.isEmpty()) {
    Serial.println("Command queue not empty, skipping scan.");
    return;
  }
  Serial.println("Sending camera scan command to ADL615...");
  Serial1.write(sendCmd, sizeof(sendCmd));
  Serial.println("Send command sent!");
  delay(500);
  if (mySerial->available()) {
    // Get Machine#
    print("Machine#: ");
    println(SavedMachineNum);
    // Check if there is data on the UART's RX line
    String data = mySerial->readString();  // Read the data
    // String data = "setval://C2,6524;C100,1;C322,1;C314,12;C317,1;K801,C3519;K803,27198;K804,D35;K802,C11B;;";
    data.trim();  // Remove leading/trailing whitespace

    // Extract only the first complete QR payload (up to ';;')
    // This handles the case where the scanner fires twice and both
    // scans get concatenated in the serial buffer.
    int endMarker = data.indexOf(";;");
    if (endMarker == -1) {
      Serial.println("WARNING: Incomplete QR data (no ';;' end marker), discarding:");
      Serial.println(data);
      // Flush remaining bytes from buffer
      while (mySerial->available()) { mySerial->read(); }
      return;
    }
    // Keep only the first complete payload (including the ';;')
    if (endMarker + 2 < (int)data.length()) {
      Serial.println("NOTE: Extra data after ';;' discarded (likely double-scan).");
    }
    data = data.substring(0, endMarker + 2);

    // Flush any remaining bytes from the serial buffer
    while (mySerial->available()) { mySerial->read(); }

    println(data);  // Print the data to the built-in serial monitor

    if (data.startsWith("setval://")) {
      newOrderWritingFlag = true;

      data.remove(0, 9);  // Remove the "setval://" part

      int semicolonIndex = 0;
      while ((semicolonIndex = data.indexOf(';')) != -1) {
        String pair = data.substring(0, semicolonIndex);
        data.remove(0, semicolonIndex + 1);

        int commaIndex = pair.indexOf(',');
        if (commaIndex != -1) {
          String command = pair.substring(0, commaIndex);
          String value = pair.substring(commaIndex + 1);
          if ((command == "index") || (command == "K803")) {
            qr_missing = false;
            
            println("index value");
            println(value);

			/*
            // Send MQTT msg, get latest (MIS) qty
            // {'Machine: C99, Index: 00000'}
            String tempMsg = "Machine: ";
            tempMsg += SavedMachineNum;
            tempMsg += ", Index: ";
            tempMsg += value;
            Serial.println("MQTT msg published, checking MIS for updated quantity");
            client.publish("VIVA/ProdMISQuery", tempMsg.c_str());
			*/
            if (value != SavedIndexNum) {
              newOrderFlag = true;
              newOrderNotificationFlag = true;
              prodEndAlertSent = false;
              prodEndNotificationSent = false;

              preferences.putString("cavitySmeter", lastC307Value);  // Record the start meter of the new cavity
              if (machineDivision == "C") {
                preferences.putString("cavity", "16");  // new order of cap machine, set cavity to 16
                // SavedCavity = "16";                     // Record new cavity in RAM
              }

              // Read prev_idx before overwriting it
              const String prevIdx = preferences.getString("prev_idx", "");
              preferences.putString("prev_idx", preferences.getString("index", ""));  

              SavedIndexNum = value;
              preferences.putString("index", value);

              // Only reset non-defect counter for a genuinely new index
              // (skip if the scanned index matches the previous index before manual change)
              Serial.print("DEBUG prevIdx=");
              Serial.println(prevIdx);
              Serial.print("DEBUG value=");
              Serial.println(value);
              if (value != prevIdx) {
                println("Reset non-defect to zero");
                currentC305Value = "0";  // Set non-defect value equal zero in RAM
                // Reset non-defect to zero
                String val1 = "C305";
                String val2 = "0";
                commandQueue.push(&val1);
                commandQueue.push(&val2);
              } else {
                println("Same index as prev_idx, skipping C305 reset");
              }
            } else {
              println("value == SavedIndexNum");
              newOrderFlag == false;
            }
          } else {
            if (newOrderFlag) {
              if (command == "QTY") {
              SavedQTY = value;
              lastC2Value = value;  // Set qty to index qty in RAM
              preferences.putString("prev_qty", preferences.getString("qty", ""));
              preferences.putString("qty", SavedQTY);
              println("QTY: " + SavedQTY);
              // const int previous_cavity = (preferences.getString("cavity", "")).toInt();
              // newC2 = String((value.toInt() + previous_cavity - 1) / previous_cavity);
              // String val1 = "C2";
              // commandQueue.push(&val1);
              // commandQueue.push(&newC2);
              // println("C2(QTY / " + String(previous_cavity) + "): " + newC2);
            }
            commandQueue.push(&command);
            commandQueue.push(&value);
            }
          }
        }
        if (newOrderNotificationFlag) {
          newOrderScannedNotification(preferences.getString("prev_idx", ""), SavedIndexNum, preferences.getString("prev_qty", ""), SavedQTY);  // oldIndex, newIndex, oldQTY, newQTY
          newOrderNotificationFlag = false;
        }
      }

      if (newOrderFlag) {
        // Update total shots after making sure index is updated (Cuz format QTY, index)
        const int previous_cavity = (preferences.getString("cavity", "")).toInt();
        newC2 = String((lastC2Value.toInt() + previous_cavity - 1) / previous_cavity);
        String val7 = "C2";
        commandQueue.push(&val7);
        commandQueue.push(&newC2);
        println("C2(QTY / " + String(previous_cavity) + "): " + newC2);

        if (machineDivision == "C") {
          String val1 = "C314";
          String val2 = "30";  // Warning on last 30 shots
          commandQueue.push(&val1);
          commandQueue.push(&val2);
        } else {
          String val1 = "C314";
          commandQueue.push(&val1);
          commandQueue.push(&SavedRemainingAlarm);
        }

        String val1 = "C100";  // Total product counter on /off
        String val2 = "1";
        commandQueue.push(&val1);
        commandQueue.push(&val2);
        String val3 = "C317";  // Product End on /off
        String val4 = "1";
        commandQueue.push(&val3);
        commandQueue.push(&val4);
        String val5 = "C322";  // Product end warning on /off
        String val6 = "1";
        commandQueue.push(&val5);
        commandQueue.push(&val6);

        newOrderWritingFlag = false;
      }
    } else if (data.startsWith("cavity://")) {
      data.remove(0, 9);  // Remove the "cavity://" part
      data.remove(data.length() - 2, data.length());
      const String NewCavity = data;
      Serial.print("New Cavity: ");
      Serial.println(NewCavity);

      if ((NewCavity != SavedCavity) || (newOrderFlag)) {
        cavityChangedAlert(NewCavity, SavedCavity);

        unsigned long startTime_1 = millis();
        while (!newOrderWritingFlag && millis() - startTime_1 < 1000) {
          // Wait for response or timeout (1 second)
        }

        calculate_shots_remaining(NewCavity);
        preferences.putString("cavitySmeter", lastC307Value);  // Record the start meter of the new cavity
        preferences.putString("cavity", NewCavity);
        SavedCavity = NewCavity;  // Record new cavity in RAM
        newOrderFlag = false;
      } else {
        Serial.println("Cavity unchanged");
      }
    }
  }

  if (Serial.available()) {
    String input = Serial.readStringUntil('\n');  // Read input from Serial Monitor
    input.trim();                                 // Remove leading/trailing whitespace

    if (input.startsWith("setval://")) {
      input.remove(0, 9);  // Remove the "setval://" part

      int semicolonIndex = 0;
      while ((semicolonIndex = input.indexOf(';')) && semicolonIndex != input.length() - 1 && semicolonIndex != input.length() - 2) {  // Extract string when semicolon does not appear in the ending 2 charater
        String pair = input.substring(0, semicolonIndex);
        input.remove(0, semicolonIndex + 1);

        int commaIndex = pair.indexOf(',');
        if (commaIndex != -1) {
          String command = pair.substring(0, commaIndex);
          String value = pair.substring(commaIndex + 1);
          commandQueue.push(&command);
          commandQueue.push(&value);
        }
      }
    }
  }
  delay(10);  // Delay before the next iteration
}

void calculate_shots_remaining(String NewCavity) {
  int produced = 0;

  if ((newOrderFlag) && (machineDivision == "C")) {
    preferences.putString("cavity", "16");  // new order of cap machine, set cavity to 16
    SavedCavity = "16";                     // Record new cavity in RAM
  }

  if ((newOrderFlag) && (currentC305Value.toInt() <= 10)) {
    remaining_shots = ((SavedQTY.toInt() + NewCavity.toInt()) - 1) / NewCavity.toInt();
  } else {
    produced = currentC305Value.toInt() * SavedCavity.toInt();
    remaining_shots = ((((lastC2Value.toInt() * SavedCavity.toInt()) - produced) + NewCavity.toInt()) - 1) / NewCavity.toInt();  // Round up shots (q = (x + y - 1) / y;)
  }

  Serial.print("lastC2Value = ");
  Serial.println(lastC2Value);
  Serial.print("currentC305Value = ");
  Serial.println(currentC305Value);
  Serial.print("preferences.cavity = ");
  Serial.println(preferences.getString("cavity", ""));
  Serial.print("produced = ");
  Serial.println(produced);
  Serial.print("SavedQTY = ");
  Serial.println(SavedQTY);
  Serial.print("NewCavity = ");
  Serial.println(NewCavity);
  Serial.print("remaining_shots = ");
  Serial.println(remaining_shots);

  println("Reset non-defect to zero");
  // Reset non-defect to zero
  String val1 = "C305";
  String val2 = "0";
  commandQueue.push(&val1);
  commandQueue.push(&val2);
  // Update remaining shots
  String remaining_shots_str = String(remaining_shots);
  String val3 = "C2";
  commandQueue.push(&val3);
  commandQueue.push(&remaining_shots_str);
}

/*
void update_quantity(String qty_value) {
      String newC2 = String(qty_value.toInt() / (preferences.getString("cavity", "")).toInt());
      
      Serial.println("Received MQTT msg, updating shots by MIS quantity...");
      Serial.print("MIS quantity: ");
      Serial.println(qty_value);
      Serial.print("Required shots: ");
      Serial.println(newC2);

      if (newC2 != lastC2Value && qty_value != "None") {
        commandQueue.push("C2");
        commandQueue.push(&newC2);
        SavedQTY = qty_value;
        preferences.putString("qty", qty_value);
        quantity_updated_notification(qty_value, newC2);
      }
}
*/

#pragma endregion

#pragma region BoardHealthCheck
unsigned long previousMillis = 0;
void loop_boardHealthCheck() {
  const long interval = 60000;
  unsigned long currentMillis = millis();

  if (currentMillis - previousMillis >= interval) {
    // save the last time sending a health msg
    previousMillis = currentMillis;

    // String jsonData = "{\"machine\":\"TEST\", \"status\":\"0\"}";
    String jsonData = "{\"machine\":\"" + SavedMachineNum + "\", \"status\":\"0\", \"rssi\":\"" + String(WiFi.RSSI()) + "\", \"bssid\":\"" + WiFi.BSSIDstr() + "\", \"uptime\":\"" + String(millis() / 1000) + "\"}";

    client.publish("VIVA/BoardStatus", jsonData.c_str());
  }
}
#pragma endregion

#pragma region Production End MQTT Notification
void cavityChangedAlert(String newCavity, String oldCavity) {
  String msg = "#" + SavedMachineNum + " \nCavity change by QR code \nNew Cavity: " + newCavity + " \nOld Cavity" + oldCavity;
  client.publish("VIVA/PRODMsg", msg.c_str());
}

void machineStopAlert() {
  if (A73ChangeFlag) {
    A73ChangeFlag = false;

    if (lastA73Value.toInt() == 1) {
      String msg = "#" + SavedMachineNum + " Starts auto running";
      client.publish("VIVA/PRODMsg", msg.c_str());
    }

    if (lastA73Value.toInt() == 2 || lastA73Value.toInt() == 3) {
      String msg = "#" + SavedMachineNum + " Stops \nStatus: " + lastA73Value;
      client.publish("VIVA/PRODMsg", msg.c_str());
    }
  }
}

void prodEndAlert() {
  if (lastC305Value.toInt() == 0 && lastC2Value.toInt() == 0)
    return;

  if (!prodEndAlertSent && lastC305Value.toInt() + lastC314Value.toInt() >= lastC2Value.toInt()) {
    if (lastC305Value.toInt() * SavedCavity.toInt() > SavedQTY.toInt() * 1.1 && lastC314Value.toInt() <= 500)
      return;

    prodEndAlertSent = true;
    String msg = "Production nearly complete on Machine #" + SavedMachineNum + "\n" + lastC314Value + " shots remaining";
    client.publish("VIVA/PRODMsg", msg.c_str());
  }
}

void prodEndNotification() {
  if (lastC305Value.toInt() == 0 && lastC2Value.toInt() == 0)
    return;

  if (!prodEndNotificationSent && lastC305Value.toInt() >= lastC2Value.toInt()) {
    if (lastC305Value.toInt() * SavedCavity.toInt() > SavedQTY.toInt() * 1.1)
      return;

    prodEndNotificationSent = true;
    String msg = "Production finished on Machine #" + SavedMachineNum + "\nIndex: " + SavedIndexNum + "\nOrder Quantity: " + SavedQTY + "\nActual Quantity: " + String(lastC305Value.toInt() * SavedCavity.toInt());
    client.publish("VIVA/PRODMsg", msg.c_str());
  }
}

void newOrderScannedNotification(String oldIndex, String newIndex, String oldQty, String newQty) {
  prodEndNotificationSent = false;
  prodEndAlertSent = false;

  String msg = "New Order Scanned \n\nMachine: " + SavedMachineNum + "\nOldIdx: " + oldIndex + "\nOld QTY: " + oldQty + "\n\nNewIdx: " + newIndex + "\nNew QTY: " + newQty;
  client.publish("VIVA/PRODMsg", msg.c_str());
}

void newIndexChangesNotification(String oldIndex, String newIndex) {
  String msg = "#" + SavedMachineNum + "\nIndex changed on Wechat \nOld Index: " + oldIndex + "\nNew Index: " + newIndex;
  client.publish("VIVA/PRODMsg", msg.c_str());
}

/*
void quantity_updated_notification(String newQty, String newCalShots) {
  String msg = "#" + SavedMachineNum + "\nUpdated with quantity on MIS \nNew Quantity: " + newQty + "\nNew Calculated Shots: " + newCalShots;
  client.publish("VIVA/PRODMsg", msg.c_str());
}
*/
#pragma endregion

#pragma region webSerialReceive
void onWebSerialData(uint8_t* data, size_t len) {
  String receivedData = "";
  for (size_t i = 0; i < len; i++) {
    receivedData += (char)data[i];
  }
  println("Received: " + receivedData);
  // Serial.println("Received: " + receivedData);

  // Read-only snapshot. Existing WebSerial commands keep their original handling.
  if (receivedData == "diag" || receivedData == "diag\n" || receivedData == "diag\r\n") {
    JsonDocument diagnostics;
    const auto sample = BoardDiagnostics::snapshot();
    BoardDiagnostics::append(diagnostics, sample);
    diagnostics["machine"] = SavedMachineNum;
    diagnostics["device_name"] = ThingsBoardTelemetry::identity.deviceName;
    diagnostics["bound"] = ThingsBoardTelemetry::identity.bound;
    BoardRemoteConfig::append(diagnostics);
    diagnostics["ip"] = WiFi.localIP().toString();
    diagnostics["wifi_connected"] = WiFi.status() == WL_CONNECTED;
    diagnostics["rssi"] = WiFi.RSSI();
    diagnostics["bssid"] = WiFi.BSSIDstr();
    diagnostics["board_type"] = BoardProvisioning::hardwareType;
    diagnostics["fw_version"] = BoardConfig::thingsBoardFirmwareVersion;
    diagnostics["tb_enabled"] = BoardConfig::thingsBoardEnabled;
    diagnostics["tb_host"] = BoardConfig::thingsBoardHost;
    diagnostics["tb_port"] = BoardConfig::thingsBoardPort;
    if (BoardDiagnostics::freshCounter(sample)) {
      diagnostics["C307"] = sample.counter;
    }
    String message;
    serializeJson(diagnostics, message);
    println(message);
  } else if (receivedData == "version") {
    print("Current version: ");
    println(versionNum);
  } else if (receivedData == "ip") {
    print("Current IP address: ");
    println(WiFi.localIP().toString());
  } else if (receivedData == "restart") {
    print("Restarting...");
    ESP.restart();
  } else if (receivedData == "index") {
    print("Current Index: ");
    println(SavedIndexNum);
  } else if (receivedData == "qty") {
    print("Current Quantity: ");
    println(SavedQTY);
  } else if (receivedData == "cav") {
    print("Current Cavities: ");
    println(SavedCavity);
  } else if (receivedData.substring(0, 7) == "index: ") {
    String index_ = receivedData.substring(7, receivedData.length());

    if (index_ == SavedIndexNum) {
      println("Same index, no action performed.");
    } else {
      // Replace current saved index
      print("New Index: ");
      println(index_);

      // write into ROM
      newIndexChangesNotification(SavedIndexNum, index_);
      preferences.putString("prev_idx", preferences.getString("index", ""));
      SavedIndexNum = index_;
      preferences.putString("index", index_);
      print("New Index setted: ");
      println(index_);
    }
  } else if (receivedData.substring(0,5) == "qty: ") {
    String qty_ = receivedData.substring(5, receivedData.length());
    // Replace current saved qty
    print("Current quantity: ");
    println(SavedQTY);

    // Send new qty command to machine
    if (qty_ == SavedQTY) {
      println("Same quantity, no action performed.");
    } else {
      // Replace current saved index
      print("New quantity: ");
      println(qty_);

      // write into ROM
      preferences.putString("prev_qty", preferences.getString("qty", ""));
      SavedQTY = qty_;
      preferences.putString("qty", qty_);
      print("New quantity setted: ");
      println(qty_);
    }
  } else if (receivedData.substring(0,5) == "cav: ") {
    String cav_ = receivedData.substring(5, receivedData.length());
    // Replace current saved qty
    print("Current cavities: ");
    println(SavedCavity);

    // Send new qty command to machine
    if (cav_ == SavedCavity) {
      println("Same cavities, no action performed.");
    } else {
      // Replace current saved index
      print("New cavities: ");
      println(cav_);

      // write into ROM
      cavityChangedAlert(cav_, SavedCavity);
      SavedCavity = cav_;
      preferences.putString("cavity", cav_);

      // Send command to machine
      calculate_shots_remaining(cav_);
      print("New cavities setted: ");
      println(cav_);
    }
  }
}
#pragma endregion

#pragma region Modbus
void setup_modbus() {
  pinMode(DE_PIN, OUTPUT);
  digitalWrite(DE_PIN, LOW);  // Start in receive mode
  
  Serial.println("RS485 Modbus RTU initialized");
  Serial.println("Sending messages every 5 seconds...");
}

// Calculate Modbus RTU CRC
uint16_t calculateCRC(byte* buffer, int length) {
    uint16_t crc = 0xFFFF;
    
    for (int pos = 0; pos < length; pos++) {
        crc ^= (uint16_t)buffer[pos];
        
        for (int i = 8; i != 0; i--) {
            if ((crc & 0x0001) != 0) {
                crc >>= 1;
                crc ^= 0xA001;
            } else {
                crc >>= 1;
            }
        }
    }
    return crc;
}

void printModbusMessageAsJson(byte* buffer, int length) {
    // Check if it's a valid response
    if (length < 5) {
        BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
        Serial.println("{\"error\": \"Message too short\"}");
        return;
    }

    // Verify CRC
    uint16_t receivedCRC = (buffer[length-1] << 8) | buffer[length-2];
    uint16_t calculatedCRC = calculateCRC(buffer, length-2);
    
    if (receivedCRC != calculatedCRC) {
        BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::modbusCrc);
        Serial.println("{\"error\": \"CRC check failed\"}");
        return;
    }

    if (buffer[1] == 0x03 && (buffer[2] < 2 || buffer[2] % 2 != 0 || length != 5 + buffer[2])) {
        BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
        return;
    }

    // Start JSON object and print the opening brace
    Serial.print("{");
    ModbusMessage = "";
    ModbusMessage += "{";

    if (buffer[1] == 0x03) {  // Read Holding Registers response
        byte byteCount = buffer[2];
        int registerCount = byteCount / 2;
        
        // Process each register
        for (int i = 0; i < registerCount; i++) {
            int dataIndex = 3 + (i * 2);
            uint16_t registerValue = (buffer[dataIndex] << 8) | buffer[dataIndex + 1];
            
            // Print register address in format "8000H"
            Serial.print("\"");
            Serial.print(0x8000 + i, HEX);
            Serial.print("H\":\"");
            ModbusMessage += "\"";
            // Format the register address as a string and append it
            char registerAddressStr[6];  // Array to hold the resulting string
            sprintf(registerAddressStr, "%04XH", 0x8000 + i);  // Format the address as 8000H, 8100H, etc.
            ModbusMessage += registerAddressStr;
            ModbusMessage += "\":\"";

            // Print the value
            Serial.print(registerValue);
            Serial.print("\"");
            ModbusMessage += registerValue;
            ModbusMessage += "\"";
            
            // Add comma if not last register
            if (i < registerCount - 1) {
                Serial.print(",");
                ModbusMessage += ",";
            }
        }
    }
    
    // Close JSON object
    Serial.println("}");
    ModbusMessage += "}";
    // Serial.println(ModbusMessage);

    // Deserialize the JSON string into the document
    DeserializationError error = deserializeJson(ModbusJson, ModbusMessage);
    // Check if deserialization was successful
    if (error) {
      BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
      Serial.print("Deserialization failed: ");
      Serial.println(error.f_str());
      return;
    }

    sendMQTTMessage();
    // Serial.println(ModbusJson["8000H"].as<String>());
    // Serial.println(ModbusJson["8001H"].as<String>());
    // Serial.println(ModbusJson["8002H"].as<String>()); 
    // Serial.println(ModbusJson["8003H"].as<String>());
}

void sendMQTTMessage() {
  String jsonData;
  JsonDocument tempJson;                                       // Temporary JSON document to reorder keys
  tempJson["machine"] = preferences.getString("machine", "");  // Add the "machine" key
  String index = preferences.getString("index", "");           // Add the "index" key
  if (index.length() > 0) {
    index += '#';
    if (SavedMachineNum == "T21")
      index += 'C';
    else
      index += machineDivision;
  }
  tempJson["index"] = index;
  tempJson["quantity"] = preferences.getString("qty", "");     // Add the "QTY" key
  tempJson["cavities"] = preferences.getString("cavity", "");  // Add the "cavities" key
  tempJson["C307"] = ModbusJson["8000H"].as<String>();
  tempJson["A73"] = ModbusJson["8001H"].as<String>();
  tempJson["C305"] = ModbusJson["8002H"].as<String>();
  tempJson["C2"] = ModbusJson["8003H"].as<String>();
  tempJson["C314"] = ModbusJson["8004H"].as<String>();
  tempJson["T300"] = String((ModbusJson["8005H"].as<String>()).toDouble() / 10);
  tempJson["qr_missing"] = qr_missing;

  serializeJson(tempJson, jsonData);
  Serial.println("JSON Data:");
  Serial.println(jsonData);

  BoardDiagnostics::setReadings(tempJson, SavedRemainingAlarm);

  // Compare only "C307", "A73", and "index"
  String currentC307Value = ModbusJson["8000H"].as<String>();
  BoardDiagnostics::readCounter(BoardDiagnostics::ReadPath::modbus, currentC307Value);
  String currentA73Value = ModbusJson["8001H"].as<String>();
  String currentIndexValue = im_data["index"].as<String>();
  currentC305Value = ModbusJson["8002H"].as<String>();;
  lastC2Value = ModbusJson["8003H"].as<String>();
  lastC314Value = ModbusJson["8004H"].as<String>();  // Alert on remaining xx shots

  if (currentA73Value != lastA73Value) {
    A73ChangeFlag = true;
  }

  if (currentC307Value != lastC307Value || currentA73Value != lastA73Value || currentIndexValue != lastIndexValue || currentC305Value != lastC305Value) {  // Compare with last values
    client.publish(board_value_topic, jsonData.c_str());
    lastC307Value = currentC307Value;  // Update the last values sent
    Serial.print("lastC307Value = ");
    Serial.println(lastC307Value);
    lastA73Value = currentA73Value;
    lastIndexValue = currentIndexValue;
    lastC305Value = currentC305Value;
    msgDuplicate = 0;
  } else {
    if (msgDuplicate%4 == 0) {
      client.publish(board_value_topic, jsonData.c_str());
      Serial.print("JSON data is the same as last time. Publishing message: ");
      // Serial.println(String("HealthCheckUpdate") + jsonData.c_str());
      Serial.println(jsonData.c_str());
      msgDuplicate = 0;
    }
    Serial.print("JSON data is the same as last time. Message duplicate counter: ");
    Serial.println(msgDuplicate);
    print("JSON data is the same as last time. Message duplicate counter: ");
    println(String(msgDuplicate));
    msgDuplicate++;
  }
  clearJsonData();
}

void sendModbusCommand(ModbusCmd& cmd) {
    byte buffer[24];  // Temporary buffer for complete message
    int idx = 0;
    
    // Build message
    buffer[idx++] = cmd.address;
    buffer[idx++] = cmd.function;
    
    // Add data
    for(int i = 0; i < cmd.length - 2; i++) {
        buffer[idx++] = cmd.data[i];
    }
    
    // Calculate and add CRC
    uint16_t crc = calculateCRC(buffer, idx);
    buffer[idx++] = crc & 0xFF;
    buffer[idx++] = (crc >> 8) & 0xFF;
    
    // Enable transmission
    digitalWrite(DE_PIN, HIGH);
    delayMicroseconds(500);
    
    // Send the command
    rs485.write(buffer, idx);
    
    // Wait for transmission to complete
    rs485.flush();
    delayMicroseconds(500);
    
    // Disable transmission
    digitalWrite(DE_PIN, LOW);
    
    // Debug output
    Serial.print("Sent command: ");
    for(int i = 0; i < idx; i++) {
        if(buffer[i] < 0x10) Serial.print("0");
        Serial.print(buffer[i], HEX);
        Serial.print(" ");
    }
    Serial.println();
}

// Function to check if it's time to send the next command
void checkAndSendCommand() {
    if (millis() - lastSendTime >= 5000) {
        if (tableZeroPending) {  // 5 s and no answer to the write
            BoardDiagnostics::tableFix(BoardDiagnostics::tableFixNoReply);
            tableZeroPending = false;
        }
        if (tableZeroDue) {
            tableZeroDue = false;
            tableZeroPending = true;
            tablePending = false;
            tableZeroEverSent = true;
            tableZeroSentMs = millis();
            pollsSinceTable = pollsPerTableRead - 1;  // read the table again at the next slot
            BoardDiagnostics::nextPoll(false);
            Serial.println("\nHMI has no table selected: writing table 0");
            sendModbusCommand(commandTableZero);
            lastSendTime = millis();
            return;
        }
        tablePending = ++pollsSinceTable >= pollsPerTableRead;
        if (tablePending) { pollsSinceTable = 0; }
        BoardDiagnostics::nextPoll(!tablePending);
        Serial.println("\nSending command...");
        sendModbusCommand(tablePending ? commandTable : commands_485);
        lastSendTime = millis();
    }
}

// Function to read incoming data
void readModbusData() {
    while (rs485.available()) {
        byte inByte = rs485.read();
        // Only start recording if we get the correct slave address
        if (dataIndex == 0 && inByte != 0x01) {
            continue;  // Skip until we get the correct starting byte
        }
        receivedData[dataIndex] = inByte;
        lastReceiveTime = millis();
        messageInProgress = true;
        dataIndex++;
        
        if (dataIndex >= 256) {
            BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
            dataIndex = 0;
            messageInProgress = false;
            Serial.println("{\"error\": \"Buffer overflow\"}");
        }
    }
}

// Function to process complete messages
void processModbusMessage() {
    // Wait a bit longer for complete message (10ms instead of 4ms)
    if (messageInProgress && (millis() - lastReceiveTime) > 10) {
        // For function code 0x03 (read registers), expect response length to be:
        // 1 byte addr + 1 byte func + 1 byte count + data + 2 bytes CRC
        if (dataIndex > 4 && receivedData[1] == 0x03) {
            byte byteCount = receivedData[2];
            int expectedLength = 5 + byteCount;  // total frame length
            
            // Only process if we have the complete message
            if (dataIndex >= expectedLength && byteCount == 2) {
                const uint16_t crc = (receivedData[6] << 8) | receivedData[5];
                if (tablePending && crc == calculateCRC(receivedData, 5)) {
                    const uint16_t table = (receivedData[3] << 8) | receivedData[4];
                    BoardDiagnostics::tableReply(table, 0);
                    Serial.printf("HMI table %u\n", static_cast<unsigned int>(table));
                    tablePending = false;
                    if (table == tableNotSelected &&
                        (!tableZeroEverSent || millis() - tableZeroSentMs >= 60000UL)) {
                        tableZeroDue = true;
                    }
                }
                dataIndex = 0;
                messageInProgress = false;
            }
            else if (dataIndex >= expectedLength) {
                printModbusMessageAsJson(receivedData, expectedLength);
                dataIndex = 0;
                messageInProgress = false;
            }
        }
        // Exception reply (function | 0x80, code): the HMI rejected the address/table.
        else if (dataIndex >= 5 && (receivedData[1] & 0x80)) {
            if (tableZeroPending) {
                BoardDiagnostics::tableFix(receivedData[2]);
                tableZeroPending = false;
            } else if (tablePending) {
                BoardDiagnostics::tableReply(0, receivedData[2]);
                tablePending = false;
            } else {
                BoardDiagnostics::modbusException(receivedData[2]);
            }
            Serial.printf("Modbus exception %u\n", static_cast<unsigned int>(receivedData[2]));
            dataIndex = 0;
            messageInProgress = false;
        }
        // FC06 answer: the HMI echoes the write (8 bytes). Only the table 0 write uses FC06.
        else if (receivedData[1] == 0x06) {
            const bool echo = dataIndex >= 8 &&
                memcmp(receivedData + 2, commandTableZero.data, 4) == 0 &&
                ((receivedData[7] << 8) | receivedData[6]) == calculateCRC(receivedData, 6);
            if (tableZeroPending && echo) {
                BoardDiagnostics::tableFix(0);
                tableZeroPending = false;
                Serial.println("HMI table 0 write acknowledged");
            }
            dataIndex = 0;
            messageInProgress = false;
        }
        // If we haven't received enough data after timeout, reset
        else if (dataIndex < 5) {
            BoardDiagnostics::readFailed(BoardDiagnostics::ReadError::badFrame);
            dataIndex = 0;
            messageInProgress = false;
        }
    }
}
#pragma endregion

void sendCommand(const char* command) {
  Serial1.write(0x04);  // EOT (End of Transmission)
  Serial1.write(reinterpret_cast<const uint8_t*>(command), strlen(command));
  Serial1.write(0x05);  // ENQ (Enquiry)
  Serial1.write(' ');   // Space character
}

void print(String str) {
  Serial.print(str);
  if (!offlineMode)
    WebSerial.print(str);
  delay(50);
}

void println(String str) {
  Serial.println(str);
  if (!offlineMode)
    WebSerial.println(str);
  delay(50);
}

void loop_commandQueue() {
  // Check if there are any commands in the queue
  if (!commandQueue.isEmpty()) {
    // Get the command at the front of the queue
    char key[ELEMENT_SIZE];
    char value[ELEMENT_SIZE];

    commandQueue.pop(&key);
    commandQueue.pop(&value);

    // Execute the command
    sendHexCommand(key, value);
  }
}

/*
 * setup function
 */
void setup(void) {
  Serial.begin(9600);
  delay(1000);
  Serial.println(versionNum);

  unsigned long boardStartTime = millis();
  BoardRemoteConfig::init();

  const bool preferencesOpen = preferences.begin("network", false);
  if (!preferencesOpen || !BoardProvisioning::load(preferences)) {
    Serial.println("[VIVA] No valid machine assignment. Starting unbound: assign it in ThingsBoard.");
    setupUnbound(preferencesOpen);
    return;
  }
  BoardRemoteConfig::setVersion(preferences.getUInt("cfg_ver", 0));
  ipTrial = preferences.getBool("ip_trial", false);

  SavedCavity = preferences.getString("cavity", "");
  SavedRXTX = BoardProvisioning::hardwareType;
  SavedMachineNum = preferences.getString("machine", "");
  if ((SavedMachineNum.substring(0,2) == "CM") || (SavedMachineNum.substring(0,2) == "SH") || (SavedMachineNum.substring(0,2) == "FM"))
    machineDivision = preferences.getString("machine", "").substring(0,2);
  else
    machineDivision = preferences.getString("machine", "")[0];
  SavedIndexNum = preferences.getString("index", "");
  SavedQTY = preferences.getString("qty", "");
  SavedRemainingAlarm = preferences.getString("remaining_alarm", "");
  storedIP = preferences.getString("ip", "");
  Serial.println(storedIP);
  Serial.println(SavedMachineNum);

  if (SavedMachineNum == "C9") {
    startTime = millis();
    Serial.println("ESP32 started. Will restart in 15 minutes.");
  }

  if (SavedRXTX == "C3") {
    Serial1.begin(9600, SERIAL_8E1, 1, 0);
    rs485.begin(9600, SERIAL_8N1, 3, 10);
    DE_PIN = 5;
  }
  else if (SavedRXTX == "S3") {
    Serial1.begin(9600, SERIAL_8E1, 42, 41);  // Initialize Serial1 for RS232 communication
    rs485.begin(9600, SERIAL_8N1, 2, 3);
    DE_PIN = 4;
  }

  // IPAddress staticIP(172, 21, 71, storedIP.toInt());  // ESP32 static IP  172.21.71.31
  // IPAddress gateway(172, 21, 81, 251);                // IP Address of your network gateway (router)  
  IPAddress staticIP(172, 21, 83, storedIP.toInt());  // ESP32 static IP  172.21.71.31
  // IPAddress staticIP(172, 21, 81, storedIP.toInt());  // ESP32 static IP  172.21.71.31
  IPAddress gateway(172, 21, 83, 251);                // IP Address of your network gateway (router)
  IPAddress subnet(255, 255, 255, 0);                 // Subnet mask
  IPAddress primaryDNS(192, 168, 221, 8);               // Primary DNS (optional)
  IPAddress secondaryDNS(192, 168, 221, 7);           // Secondary DNS (optional) 192.168.221.7

  WiFi.mode(WIFI_STA);
  // Modem sleep drops beacons/packets on marginal links.
  WiFi.setSleep(false);
  // With several APs broadcasting VREADER, scan every channel and join the strongest one
  // instead of the first one found.
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  WiFi.setAutoReconnect(true);

  if (!WiFi.config(staticIP, gateway, subnet, primaryDNS, secondaryDNS)) {
    Serial.println("Failed to configure Static IP");
  } else {
    Serial.println("Static IP configured!");
  }

  // Connect to WiFi network
  WiFi.begin(ssid, password);
  
  Serial.println("");

  // Wait for connection
  unsigned long wifiStart = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - wifiStart < 15000) {
    delay(500);
    Serial.print(".");
  }
  if (!offlineMode) {
    Serial.println("");
    if (WiFi.status() == WL_CONNECTED) {
      Serial.print("Connected to ");
      Serial.println(ssid);
      Serial.print("IP address: ");
      Serial.println(WiFi.localIP());
      Serial.print("RSSI: ");
      Serial.println(WiFi.RSSI());
      Serial.print("BSSID: ");
      Serial.println(WiFi.BSSIDstr());
    } else {
      Serial.println("WiFi not connected yet, loop() will keep retrying");
      wifiDownSince = millis();
    }

    // WebSerial is accessible at "<IP Address>/webserial" in browser
    WebSerial.begin(&asyncserver);
    WebSerial.onMessage(onWebSerialData);
    println("WebSerial is accessible at "+WiFi.localIP().toString()+"/webserial");
    asyncserver.begin();

    setupMQTT();  // Start MQTT
  }

  setup_modbus();
  setup_qrCodeScanner();
  productionConfigured = true;
  if (!offlineMode) {
    ThingsBoardTelemetry::begin(SavedMachineNum, true);
  }
}

// A board without a machine assignment: DHCP Wi-Fi and ThingsBoard only, no
// production traffic, until a machine/ip/cavity arrive as shared attributes.
void setupUnbound(bool preferencesOpen) {
  unboundMode = true;
  unboundPreferences = preferencesOpen;
  if (preferencesOpen) {
    BoardRemoteConfig::setVersion(preferences.getUInt("cfg_ver", 0));
  } else {
    BoardRemoteConfig::setError("板子存储打不开，无法保存配置");
  }
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN);
  WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  WiFi.setAutoReconnect(true);
  WiFi.begin(ssid, password);
  const unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 15000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("Unbound board online (DHCP), IP " + WiFi.localIP().toString());
  } else {
    wifiDownSince = millis();
  }
  ThingsBoardTelemetry::begin("", false);
  Serial.printf("[VIVA] Waiting for assignment of %s in ThingsBoard.\n", ThingsBoardTelemetry::identity.deviceName);
}

// Validates a remote assignment from ThingsBoard and writes it the same way the
// USB install does. Machine or IP changes restart the board.
void applyRemoteConfig() {
  BoardRemoteConfig::Pending update;
  if (!BoardRemoteConfig::take(update)) {
    return;
  }
  if (unboundMode && !unboundPreferences) {
    return;
  }
  const String savedMachine = unboundMode ? String() : SavedMachineNum;
  const String savedIp = unboundMode ? String() : storedIP;
  const String machine = update.hasMachine ? update.machine : savedMachine;
  String ip = update.hasIp ? update.ip : savedIp;
  const String cavity = update.hasCavity ? update.cavity : SavedCavity;
  const String alarm = update.hasAlarm ? update.alarm : SavedRemainingAlarm;

  if (unboundMode && machine.isEmpty()) {
    return;  // still waiting for a machine
  }
  // Unbind from ThingsBoard: shared attribute machine = "" -> forget the machine
  // and restart unbound (Wi-Fi + ThingsBoard only, no production traffic).
  if (!unboundMode && update.hasMachine && update.machine.isEmpty()) {
    bool cleared = true;
    for (const char* key : {"machine", "index", "qty", "prev_idx", "prev_qty", "ip_prev", "ip_trial", "install_stamp"}) {
      if (preferences.isKey(key)) { cleared = preferences.remove(key) && cleared; }
    }
    if (!cleared) {
      BoardRemoteConfig::setError("解绑时清除板子存储失败");
      return;
    }
    preferences.putUInt("cfg_ver", preferences.getUInt("cfg_ver", 0) + 1);
    Serial.println("[Config] Unbound from " + SavedMachineNum + " by ThingsBoard, restarting.");
    ThingsBoardOta::restartRequested.store(true);
    return;
  }
  if (ip != savedIp && ip == preferences.getString("ip_rejected", "")) {
    BoardRemoteConfig::setError("IP 尾号 " + ip + " 上次 5 分钟内连不上服务器，已拒绝");
    ip = savedIp;
  }
  if (!BoardProvisioning::validMachine(machine)) {
    BoardRemoteConfig::setError("机台名不合规：" + machine);
    return;
  }
  if (!BoardProvisioning::validIpLastOctet(ip)) {
    BoardRemoteConfig::setError(ip.isEmpty() ? String("缺少 IP 尾号（共享属性 ip）") : "IP 尾号不合规：" + ip);
    return;
  }
  if (!BoardProvisioning::numericSetting(cavity, false)) {
    BoardRemoteConfig::setError(cavity.isEmpty() ? String("缺少穴数（共享属性 cavity）") : "穴数不合规：" + cavity);
    return;
  }
  const String safeAlarm = alarm.isEmpty() ? String("0") : alarm;
  if (!BoardProvisioning::numericSetting(safeAlarm, true)) {
    BoardRemoteConfig::setError("余量报警不合规：" + alarm);
    return;
  }

  const bool machineChanged = machine != savedMachine;
  const bool ipChanged = ip != savedIp;
  const bool changed = machineChanged || ipChanged || cavity != SavedCavity || safeAlarm != SavedRemainingAlarm;
  if (!changed) {
    BoardRemoteConfig::setError("");
    return;
  }

  // Same guard as the USB install: a reset half-way must not boot a mixed assignment.
  bool saved = preferences.putBool("install_pending", true);
  if (saved && machineChanged) {
    for (const char* key : {"index", "qty", "prev_idx", "prev_qty"}) {
      if (preferences.isKey(key)) { saved = preferences.remove(key) && saved; }
    }
  }
  if (saved && ipChanged && !unboundMode && BoardProvisioning::validIpLastOctet(savedIp)) {
    saved = preferences.putString("ip_prev", savedIp) == savedIp.length() && preferences.putBool("ip_trial", true);
  }
  saved = saved && BoardProvisioning::save(preferences, "ip", ip) &&
          BoardProvisioning::save(preferences, "board_type", BoardProvisioning::hardwareType) &&
          BoardProvisioning::save(preferences, "cavity", cavity) &&
          BoardProvisioning::save(preferences, "remaining_alarm", safeAlarm) &&
          BoardProvisioning::save(preferences, "machine", machine);
  if (!saved || !preferences.remove("install_pending")) {
    BoardRemoteConfig::setError("配置写入板子存储失败");
    return;
  }
  const uint32_t version = preferences.getUInt("cfg_ver", 0) + 1;
  preferences.putUInt("cfg_ver", version);
  BoardRemoteConfig::setVersion(version);
  BoardRemoteConfig::setError("");
  SavedCavity = cavity;
  SavedRemainingAlarm = safeAlarm;
  Serial.printf("[Config] Applied v%lu: machine %s, ip .%s, cavity %s, alarm %s\n", (unsigned long)version,
                machine.c_str(), ip.c_str(), cavity.c_str(), safeAlarm.c_str());
  if (machineChanged || ipChanged || unboundMode) {
    ThingsBoardOta::restartRequested.store(true);
  }
}

// After a remote IP change: keep it once a server is reachable, otherwise go back
// to the previous IP after 5 minutes and refuse the new one.
void checkIpTrial(bool legacyConnected) {
  if (!ipTrial) {
    return;
  }
  if (legacyConnected || BoardDiagnostics::snapshot().tbConnected) {
    preferences.remove("ip_trial");
    preferences.remove("ip_prev");
    ipTrial = false;
    return;
  }
  if (millis() < ipTrialTimeoutMs) {
    return;
  }
  const String previous = preferences.getString("ip_prev", "");
  ipTrial = false;
  preferences.remove("ip_trial");
  if (!BoardProvisioning::validIpLastOctet(previous)) {
    return;
  }
  Serial.println("New IP ." + storedIP + " reached no server in 5 min, going back to ." + previous);
  preferences.putString("ip_rejected", storedIP);
  preferences.putString("ip", previous);
  preferences.remove("ip_prev");
  ThingsBoardOta::restartRequested.store(true);
}

// Drop the current association and join again; begin() rescans and picks the strongest AP.
void forceWiFiReconnect() {
  Serial.println("Forcing WiFi reconnect (rescan for strongest AP)...");
  WiFi.disconnect();
  delay(100);
  WiFi.begin(ssid, password);
  wifiLastAttempt = millis();
}

// Same SSID, different AP: move to a clearly stronger one when the current link stays weak.
void roamIfWeak() {
  int rssi = WiFi.RSSI();
  if (rssi > weakRssiThreshold) {
    weakRssiCount = 0;
    return;
  }

  weakRssiCount++;
  Serial.printf("Weak WiFi signal: %d dBm (%d/%d)\n", rssi, weakRssiCount, weakRssiChecksBeforeRoam);
  if (weakRssiCount < weakRssiChecksBeforeRoam) return;
  weakRssiCount = 0;

  int n = WiFi.scanNetworks(false, false, false, 120);
  int best = -1;
  for (int i = 0; i < n; i++) {
    if (WiFi.SSID(i) != ssid) continue;
    if (best < 0 || WiFi.RSSI(i) > WiFi.RSSI(best)) best = i;
  }

  if (best >= 0 && WiFi.RSSI(best) >= rssi + roamMinGainDb && WiFi.BSSIDstr(best) != WiFi.BSSIDstr()) {
    Serial.printf("Roaming to %s (%d dBm, ch %d), current %s (%d dBm)\n",
                  WiFi.BSSIDstr(best).c_str(), WiFi.RSSI(best), WiFi.channel(best),
                  WiFi.BSSIDstr().c_str(), rssi);
    uint8_t bssid[6];
    memcpy(bssid, WiFi.BSSID(best), 6);
    int32_t channel = WiFi.channel(best);
    WiFi.scanDelete();
    WiFi.disconnect();
    delay(100);
    WiFi.begin(ssid, password, channel, bssid);
    wifiLastAttempt = millis();
  } else {
    Serial.println("No stronger AP found, staying");
    WiFi.scanDelete();
  }
}

// Non-blocking WiFi/MQTT watchdog, called every loop().
void maintainWiFi() {
  unsigned long now = millis();

  if (WiFi.status() == WL_CONNECTED) {
    if (wifiDownSince != 0) {
      Serial.printf("WiFi reconnected after %lus, IP %s, RSSI %d dBm, BSSID %s\n",
                    (now - wifiDownSince) / 1000, WiFi.localIP().toString().c_str(),
                    WiFi.RSSI(), WiFi.BSSIDstr().c_str());
      wifiDownSince = 0;
    }

    if (now - wifiLastRssiCheck >= rssiCheckInterval) {
      wifiLastRssiCheck = now;
      roamIfWeak();
    }

    // Associated with the AP but the broker is unreachable: the link is probably dead.
    if (!offlineMode && mqttDownSince != 0) {
      if (now - mqttDownSince >= mqttRestartTimeout) {
        Serial.println("MQTT down for 10 min with WiFi up, restarting...");
        delay(100);
        ESP.restart();
      }
      if (now - mqttDownSince >= mqttForceWifiTimeout && now - wifiLastAttempt >= mqttForceWifiTimeout) {
        forceWiFiReconnect();
      }
    }
    return;
  }

  if (wifiDownSince == 0) {
    wifiDownSince = now;
    wifiLastAttempt = now;
    BoardDiagnostics::wifiLost();
    Serial.println("WiFi lost");
    return;
  }

  unsigned long downFor = now - wifiDownSince;
  if (downFor >= wifiRestartTimeout) {
    Serial.println("WiFi down for 10 min, restarting...");
    delay(100);
    ESP.restart();
  }

  if (now - wifiLastAttempt >= wifiRetryInterval) {
    if ((downFor / wifiRescanInterval) != ((wifiLastAttempt - wifiDownSince) / wifiRescanInterval)) {
      forceWiFiReconnect();
    } else {
      Serial.printf("WiFi down %lus, reconnecting...\n", downFor / 1000);
      WiFi.reconnect();
      wifiLastAttempt = now;
    }
  }
}

void resetIndexAfterCertainTime() {
  unsigned long currentMillis = millis();
  if (currentMillis - previousMillisScanner1 >= interval) {
    previousMillisScanner1 = currentMillis;  // reset timer
    qr_missing = true;
    
    print("qr_missing has been FLAGGED AS TRUE after 5 mins...\n");
  }
}

void loop(void) {
  if (unboundMode) {
    if (ThingsBoardOta::restartRequested.load()) {
      delay(200);
      ESP.restart();
    }
    maintainWiFi();
    applyRemoteConfig();
    delay(250);
    return;
  }
  if (!productionConfigured) {
    delay(250);
    return;
  }
  if (ThingsBoardOta::restartRequested.load() && !rs232Waiting && commandQueue.isEmpty()) {
    delay(200);  // let the ThingsBoard task send its last reply
    ESP.restart();
    return;
  }
  maintainWiFi();
  if (!rs232Waiting) { applyRemoteConfig(); }
  checkIpTrial(!offlineMode && client.connected());
  delay(1);
  unsigned long currentMillis = millis();
  if (!rs232Waiting && currentMillis - previousMillisScanner >= checkScanInterval + 1) {
    previousMillisScanner = currentMillis;  // reset timer
    Serial.println("qr");
    loop_qrCodeScanner();
  }
  const bool legacyConnected = !offlineMode && client.connected();
  BoardDiagnostics::legacyMqtt(legacyConnected, client.state());
  if (legacyConnected) {
    mqttDownSince = 0;
    loop_mqtt();
    loop_boardHealthCheck();
  } else if (!offlineMode) {
    if (rs232Waiting) { finishRs232Poll(millis()); }
    if (mqttDownSince == 0) mqttDownSince = millis();
    // Use reconnectMQTT() with exponential backoff instead of calling setup()
    // again — calling setup() from loop() was re-initialising all hardware
    // and triggering a connect storm on every single loop iteration.
    reconnectMQTT();
  }
  if (!rs232Waiting) { loop_commandQueue(); }
  prodEndNotification();
  prodEndAlert();
  machineStopAlert();
  checkAndSendCommand();    // Check if it's time to send a command
  resetIndexAfterCertainTime();

  // readModbusData();         // Read any available data
  // processModbusMessage();   // Process complete messages
}
