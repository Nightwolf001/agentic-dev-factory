---
project: firmware/main-dfr1154
---

# The main board acknowledges a screen frame

Run in the main board's toolchain service (`firmware["firmware/main-dfr1154"].exec` of `.dev-factory/env.json` in front), on the
linux target, keeping the serial log and the exit status:
`bash -c 'mkdir -p .dev-factory/fw && timeout 600 pytest firmware/main-dfr1154/components/screen_link/test_apps --target linux -s --junitxml=.dev-factory/fw/screen-link-ack.xml 2>&1 | tee .dev-factory/fw/screen-link-ack.log; exit ${PIPESTATUS[0]}'`

## Expect

-   `screen_link: ack sent for frame 7`

## Fail

-   `screen_link: decode mismatch`

## Heap

-   not measured: the linux target has no ESP heap to report
