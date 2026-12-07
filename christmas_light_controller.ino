// Arduino 1.8.12
// LOLIN (WEMOS) D1 R2 & mini

#include "luminance.h"

#define LED_PIN D1
#define BUTTON_UP_PIN D7
#define BUTTON_DOWN_PIN D6

uint8_t button_pressed = 0;
uint8_t button_pressed_old = 0;

uint16_t led_value = 0;
uint16_t requested_led_value = 0;
const uint8_t LED_VALUE_MAX = 100;

unsigned long current_millis = 0;
unsigned long dimmer_timer = 0;
const unsigned long DIMMER_DELAY = 5;
unsigned long button_timer = 0;
const unsigned long BUTTON_DELAY = 10;

bool next_is_instant = false;

const uint8_t incomingBytesCount = 5;
char incomingBytes[incomingBytesCount];
uint8_t incomingBytesIndex = 0;

void update_led_value() {
    analogWrite(LED_PIN, luminance[led_value]);
    digitalWrite(LED_BUILTIN, !next_is_instant);
}

void setup() {
    pinMode(LED_BUILTIN, OUTPUT);
    digitalWrite(LED_BUILTIN, 1);

    analogWriteRange(1023);
    analogWriteFreq(10000);

    update_led_value();

    pinMode(BUTTON_UP_PIN, INPUT_PULLUP);
    pinMode(BUTTON_DOWN_PIN, INPUT_PULLUP);

    Serial.begin(115200);
    Serial.println("");
    Serial.println("");
    Serial.println("Simple christmas lights");
}

void loop() {
    current_millis = millis();
    command_loop();

    if (current_millis - dimmer_timer >= DIMMER_DELAY) {
        dimmer_timer = current_millis;
        if (requested_led_value > led_value) {
            if (next_is_instant) {
                next_is_instant = false;
                led_value = requested_led_value;
            } else {
                led_value++;
            }
            update_led_value();
        } else if (requested_led_value < led_value) {
            if (next_is_instant) {
                next_is_instant = false;
                led_value = requested_led_value;
            } else {
                led_value--;
            }
            update_led_value();
        }
    }

    if (current_millis - button_timer >= BUTTON_DELAY) {
        button_timer = current_millis;
        if (digitalRead(BUTTON_UP_PIN) == 0) {
            button_pressed = 2;
        } else if (digitalRead(BUTTON_DOWN_PIN) == 0) {
            button_pressed = 1;
        } else {
            button_pressed = 0;
        }

        if (button_pressed_old != button_pressed) {
            if (button_pressed == 0) {
                if (button_pressed_old == 2) {
                    handle_inc(10);
                } else {
                    handle_dec(10);
                }
            }
            button_pressed_old = button_pressed;
        }
    }
}

void handle_inc(uint8_t value) {
    if (requested_led_value < LED_VALUE_MAX-value) {
        requested_led_value = requested_led_value + value;
    } else {
        requested_led_value = LED_VALUE_MAX;
    }
    Serial.println(requested_led_value);
}

void handle_dec(uint8_t value) {
    if (requested_led_value > value) {
        requested_led_value = requested_led_value - value;
    } else {
        requested_led_value = 0;
    }
    Serial.println(requested_led_value);
}

void clear_buffer() {
    // Reset array
    for (uint8_t i=0;i<incomingBytesCount;i++) {
        incomingBytes[i] = 0;
    }
    incomingBytesIndex = 0;

    // Clear serial buffer
    while(Serial.available()){Serial.read();}
}

bool command_loop() {
    while (Serial.available() > 0) {
        char incomingByte = Serial.read();
        if (incomingByte == '\n' || incomingBytesIndex == incomingBytesCount) {
            // Serial.print("CMD: ");
            // Serial.println(incomingBytes);

            // Handle commands
            if (incomingBytes[0] == '?') {
                // Report the requested value
                // Serial.println("incomingBytes[0] == '?'");
                Serial.println(requested_led_value);
                clear_buffer();
                return false;
            } else if (incomingBytesIndex == 0) {
                // We have only received a newline without any content.
                // Serial.println("incomingBytesIndex == 0");
                clear_buffer();
                return false;
            }

            // ! is a special command,  it can prefix a level value.
            if (incomingBytes[0] == '!') {
                next_is_instant = true;
                if (incomingBytes[1] == 0) {
                    // Serial.println("incomingBytes[0] == '!' as a command");
                    digitalWrite(LED_BUILTIN, 0);
                    clear_buffer();
                    return true;
                }
                incomingBytes[0] = '0';
                // Serial.print("incomingBytes[0] == '!' with data ");
                Serial.println(incomingBytes);
            }

            // Calculate and set the requested value.
            incomingBytes[incomingBytesIndex] = 0;
            uint8_t val = atoi(incomingBytes);
            if (val > LED_VALUE_MAX) {
                val = LED_VALUE_MAX;
            }
            requested_led_value = val;
            Serial.println(requested_led_value);

            clear_buffer();
            return true;
        } else {
            incomingBytes[incomingBytesIndex++] = incomingByte;
        }
    }
    return false;
}
