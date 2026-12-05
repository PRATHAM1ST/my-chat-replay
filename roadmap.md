# Large-export optimization

- [x] Stream transcript decoding and parsing without whole-file strings or line arrays.
- [x] Store message fields and timestamps in compact typed indexes; hydrate visible rows on demand.
- [x] Accelerate search and date/media navigation with worker-side indexes.
- [x] Bound media decoding and remove eager full-image dimension reads.
- [x] Cache the compact parsed index locally for instant reopening, with archive fingerprint validation.
- [x] Add regression and scale tests, then verify a large export in the browser.
