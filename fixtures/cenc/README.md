# CENC fixture

Synthetic only. One second of black video + a 440 Hz tone, CENC-encrypted
with a fixture key that protects nothing.

- Clear source: `sample-clear.mp4` (160x120 H.264 + AAC, 1 s)
- Encrypted: `sample-cenc.mp4` (Bento4 `mp4encrypt --method MPEG-CENC`)
- KID: `00112233445566778899aabbccddeeff`
- Key: `00112233445566778899aabbccddeeff`

The encrypted sample keeps `mp4decrypt`/executor tests hermetic. The
decrypted `mdat` must equal the clear sample's `mdat` byte for byte; the
container metadata differs because `mp4decrypt` rewrites the box layout.

Regenerate (Bento4 1.6+ and ffmpeg):

```bash
ffmpeg -y -f lavfi -i "color=c=black:s=160x120:r=10:d=1" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=1" \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest \
  -fflags +bitexact -flags +bitexact sample-clear.mp4
mp4encrypt --method MPEG-CENC \
  --key 1:00112233445566778899aabbccddeeff:0000000000000000 \
  --property 1:KID:00112233445566778899aabbccddeeff \
  --key 2:00112233445566778899aabbccddeeff:0000000000000000 \
  --property 2:KID:00112233445566778899aabbccddeeff \
  sample-clear.mp4 sample-cenc.mp4
```
