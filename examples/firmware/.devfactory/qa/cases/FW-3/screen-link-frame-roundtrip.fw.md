# Screen link frames survive a round trip

Run in the fw container (the `exec` of `.dev-factory/env.json` in front), on the linux target, keeping the serial log and the
exit status:
`bash -c 'timeout 600 pytest components/screen_link/test_apps --target linux -s --junitxml=.dev-factory/qa/screen-link.xml 2>&1 | tee .dev-factory/qa/screen-link.log; exit ${PIPESTATUS[0]}'`

## Expect

-   `screen_link: round trip ok for 6 frame types`
-   `screen_link: dropped 1 frame with a bad CRC`

## Fail

-   `screen_link: decode mismatch`
