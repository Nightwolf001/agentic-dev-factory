// Device telemetry sources for post-merge validation of firmware, one file each, chosen by telemetry.device.source. A source is a
// module that exports:
//   id                  the name telemetry.device.source takes
//   SECRET              the variable that holds its token, read from the state folder's .env.local by device-telemetry.mjs only
//   fetchWindow(opts)   -> the aggregates of one window: { since, until, release, devices, hours, hoursEstimated, crashes,
//                       reboots: { panic, watchdog, brownout, other, expected, unknown }, signatureCount, events, truncated }
//                       opts: { fetch, token, project, cohort, release, since, until, signature, maxEvents }. It reads, never writes,
//                       goes to the network only through the `fetch` it is given (tests pass fixtures), and returns counts alone:
//                       no device serial, user identifier or location leaves it.
//   probe(opts)         -> { ok, status }: one small read for the hand-run doctor. opts: { fetch, token, project }
// Another source (ESP Insights, say) is another file here and an entry below; config.mjs DEVICE_TELEMETRY_SOURCES lists the names.
import * as memfault from './memfault.mjs';

export const SOURCES = { memfault };
