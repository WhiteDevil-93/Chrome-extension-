'use strict';

// Every host launch probes yt-dlp and ffmpeg for the startup record. That is one
// pair of processes per launch, which is nothing in production and ~50 process
// pairs across a parallel suite run — enough to push frame round-trips past their
// timeout. The verify lane has its own test that switches this back on.
process.env.ABLIERATED_TOOL_VERIFY = '0';
