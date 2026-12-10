# Architecture

The main board (ESP32-S3) runs the audio, the buttons, the fuel gauge, Wi-Fi and the updates, and decides what the screen shows. The display board (ESP32) only draws: it receives screens and backlight levels from the main board over the screen link (`IF-LINK`, a UART, [icd/screen-link.md](icd/screen-link.md)) and reports its status back. A parent provisions Wi-Fi over BLE from a phone; updates come signed from an update server. The container ids are the `board` names of the pinmux files.

```mermaid
C4Container
    title Bedside companion: containers
    Person(child, "Child", "Presses the buttons, talks, listens, looks at the screen")
    Person(parent, "Parent", "Sets the device up, caps the volume")
    System_Boundary(device, "Bedside companion") {
        Container(main, "Main board", "ESP32-S3, ESP-IDF", "Audio, buttons, fuel gauge, Wi-Fi, updates; screen-link master")
        Container(display, "Display board", "ESP32, ESP-IDF", "Draws the screens it is sent; backlight")
    }
    System_Ext(updates, "Update server", "Serves signed firmware images for both boards")
    Rel(child, main, "Buttons, push-to-talk voice")
    Rel(child, display, "Looks at")
    Rel(parent, main, "Provisions Wi-Fi, sets the volume cap", "BLE")
    Rel(main, display, "Screens, backlight; status back", "UART 460800 8N1, IF-LINK")
    Rel(main, updates, "Fetches signed images", "HTTPS")
```
