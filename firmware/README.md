# firmware

One Arduino sketch for the ESP32-C3 and ESP32-S3 boards on the machines (`viva_board_v21_3_tb1.ino`, v21.3).

- Reads the machine counter over RS485 and queues readings so a short network drop loses nothing.
- First connect: derives its ThingsBoard token from the MAC address (HMAC-SHA256 with the device profile's provision secret) and registers itself.
- Telemetry over MQTT on port 1886. Machine, cavity count and alarm threshold arrive as shared attributes.
- ThingsBoard OTA: upload the application `.bin` with package title `VIVA-C3` or `VIVA-S3`. A package that fails verification is remembered and not retried.
- WebSerial at `http://<board IP>:443/webserial`; type `diag` for a status snapshot, `restart` to reboot.

`flash_usb.ps1` flashes a board over USB with arduino-cli. Pick the board type to match the chip, or the sketch stops at `#error`.
