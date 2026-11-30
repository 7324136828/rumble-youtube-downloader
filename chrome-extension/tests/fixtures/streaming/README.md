# Synthetic streaming media

These small, locally generated fixtures contain a two-second 64 × 48 test pattern (10 fps, H.264 baseline) and a synthetic 440 Hz tone (44.1 kHz AAC). They contain no third-party video or platform session data. HLS stores two multiplexed MPEG-TS segments. DASH stores separate video/audio initialization and fMP4 fragments.

Generated using FFmpeg 9.0.1 on 2026-10-12. From the repository root, create `tests/fixtures/streaming/hls` and `tests/fixtures/streaming/dash`, then run:

```powershell
ffmpeg -nostdin -hide_banner -loglevel error -y -f lavfi -i 'testsrc=size=64x48:rate=10:duration=2' -f lavfi -i 'sine=frequency=440:sample_rate=44100:duration=2' -c:v libx264 -pix_fmt yuv420p -profile:v baseline -g 10 -keyint_min 10 -sc_threshold 0 -c:a aac -b:a 32k -f hls -hls_time 1 -hls_list_size 0 -hls_segment_filename tests/fixtures/streaming/hls/segment-%d.ts tests/fixtures/streaming/hls/index.m3u8

ffmpeg -nostdin -hide_banner -loglevel error -y -f lavfi -i 'testsrc=size=64x48:rate=10:duration=2' -f lavfi -i 'sine=frequency=440:sample_rate=44100:duration=2' -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -profile:v baseline -g 10 -keyint_min 10 -sc_threshold 0 -c:a aac -b:a 32k -f dash -seg_duration 1 -use_template 1 -use_timeline 1 -adaptation_sets 'id=0,streams=v id=1,streams=a' tests/fixtures/streaming/dash/index.mpd
```

Tests use the committed bytes and the original project's bundled LibAV engine. FFmpeg is needed only to regenerate fixtures, not to run the tests. Byte-range playlists, separate-audio HLS manifests and ordinary identity AES-128 encryption are constructed in the tests from these same bytes. Assertions verify actual video/audio packets after remuxing, not just file extensions.
