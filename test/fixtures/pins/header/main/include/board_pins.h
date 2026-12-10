// The main board's pins, as the firmware names them.
#ifndef BOARD_PINS_H
#define BOARD_PINS_H

#include "driver/gpio.h"

#define LED_STATUS GPIO_NUM_48
#define BUTTON_PIN 0 // the BOOT button
#define I2C_SDA 8
#define I2C_SCL 9
#define DISPLAY_SDA 8 // the same I2C bus
#define UART_TX_PIN 43
#define FLASH_LED GPIO_NUM_30
#define VBAT_ADC GPIO_NUM_11
#define PIN_COUNT 12
#define BAUD_RATE 115200

#if BOARD_REV == 1
#define BUZZER_PIN 5
#else
#define FAN_PIN 5
#endif

#define RELAY_PIN 9

#endif
