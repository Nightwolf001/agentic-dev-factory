# The boot check of flasher.mjs flash (/dev-factory:flash-verify): pytest-embedded flashes the build to the board the flasher holds,
# and the firmware must reach app_main. ESP-IDF 5 and later log "main_task: Calling app_main()"; earlier releases log
# "cpu_start: Starting scheduler" just before it. A panic or a reset loop on the way fails it in the serial verdict.
import re


def test_boot(dut):
    dut.expect(re.compile(rb'main_task: Calling app_main\(\)|cpu_start: Starting scheduler'), timeout=30)
