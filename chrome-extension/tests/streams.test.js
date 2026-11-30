import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  canonicalMediaUrl,
  hlsAttributes,
  isMediaFragment,
  mediaUrl,
  parseDash,
  parseHls,
  parseXml,
  sniffMedia,
  streamHash,
} from "../lib/streams.js";

const base = "https://media.example/video/index.m3u8?token=signed";
const hls = (...lines) => ["#EXTM3U", ...lines].join("\n");
const mpd = (body, attrs = 'mediaPresentationDuration="PT6S"') =>
  `<MPD ${attrs}><Period>${body}</Period></MPD>`;
const video = (source, attrs = 'id="v1" bandwidth="100000"') =>
  `<AdaptationSet mimeType="video/mp4"><Representation ${attrs}>${source}</Representation></AdaptationSet>`;

test("media URL identity preserves generic tokens and content selectors", () => {
  assert.notEqual(
    canonicalMediaUrl("https://example.test/play?token=movie1"),
    canonicalMediaUrl("https://example.test/play?token=movie2"),
  );
  assert.notEqual(
    canonicalMediaUrl("https://example.test/play?auth=movie1"),
    canonicalMediaUrl("https://example.test/play?auth=movie2"),
  );
  assert.notEqual(
    canonicalMediaUrl("https://example.test/play?range=0-10"),
    canonicalMediaUrl("https://example.test/play?range=10-20"),
  );
  assert.equal(
    canonicalMediaUrl(
      "https://example.test/play?id=1&utm_source=home&trackid=x#time",
    ),
    "https://example.test/play?id=1",
  );
  assert.equal(canonicalMediaUrl("invalid"), null);
});

test("known media CDN identity ignores rotating signatures without changing fetch URLs", () => {
  for (const host of [
    "a.bilivideo.com",
    "1a-1791.com",
    "a.vimeocdn.com",
    "a.tiktokcdn.com",
    "video.xx.fbcdn.net",
  ]) {
    const first = `https://${host}/video.mp4?token=one&expires=1&quality=720&id=42`;
    const second = `https://${host}/video.mp4?token=two&expires=2&id=42&quality=720`;
    assert.equal(canonicalMediaUrl(first), canonicalMediaUrl(second), host);
    assert.equal(streamHash(first), streamHash(second));
    assert.notEqual(
      canonicalMediaUrl(first),
      canonicalMediaUrl(second.replace("quality=720", "quality=1080")),
      host,
    );
  }
  assert.notEqual(
    canonicalMediaUrl("https://fbcdn.net.evil.test/v?token=one"),
    canonicalMediaUrl("https://fbcdn.net.evil.test/v?token=two"),
  );
  assert.equal(
    canonicalMediaUrl(
      "https://video.xx.fbcdn.net/v.mp4?oh=one&oe=1&__gda__=one&id=42",
    ),
    "https://video.xx.fbcdn.net/v.mp4?id=42",
  );
  assert.notEqual(
    canonicalMediaUrl("https://example.test/v?oh=one"),
    canonicalMediaUrl("https://example.test/v?oh=two"),
  );
});

test("explicit AWS and CloudFront signature schemes remain distinct by object version", () => {
  assert.equal(
    canonicalMediaUrl(
      "https://objects.example/v?X-Amz-Signature=one&X-Amz-Expires=60&versionId=1",
    ),
    "https://objects.example/v?versionId=1",
  );
  assert.equal(
    canonicalMediaUrl(
      "https://objects.example/v?Signature=one&Key-Pair-Id=key&Expires=10&quality=720",
    ),
    "https://objects.example/v?quality=720",
  );
  assert.equal(
    canonicalMediaUrl("https://example.test/v?X-Amz-Expires=60"),
    "https://example.test/v?X-Amz-Expires=60",
  );
});

test("media fetch URLs retain signed query strings and refuse executable schemes", () => {
  assert.equal(
    mediaUrl("segment.ts?signature=abc&expires=42", base).href,
    "https://media.example/video/segment.ts?signature=abc&expires=42",
  );
  for (const uri of [
    "file:///movie.mp4",
    "javascript:alert(1)",
    "data:video/mp4,AAAA",
    "blob:https://example.test/video",
  ])
    assert.throws(() => mediaUrl(uri, base), /Unsupported/);
});

test("stream fragments are identified separately from downloadable videos", () => {
  for (const url of [
    "https://cdn.test/a.ts",
    "https://cdn.test/a.m4s?x=1",
    "https://cdn.test/play?r_file=a.m4s",
    "https://cdn.test/play?r_type=video/mp2t",
    "https://rr1.googlevideo.com/videoplayback?itag=137&sq=1",
    "https://rr1.googlevideo.com/videoplayback?itag=137&range=0-1023&sparams=id,range",
  ])
    assert.equal(isMediaFragment(url), true);
  assert.equal(isMediaFragment("https://cdn.test/play", "video/mp2t"), true);
  assert.equal(
    isMediaFragment("https://cdn.test/movie.mp4", "video/mp4"),
    false,
  );
  assert.equal(
    isMediaFragment(
      "https://rr1.googlevideo.com/videoplayback?itag=18&range=0-1023",
    ),
    false,
  );
  assert.equal(
    isMediaFragment("https://googlevideo.com.evil.test/videoplayback?sq=1"),
    false,
  );
});

test("sniffing identifies playlists, real TS/fMP4, and web server error pages", async () => {
  assert.equal(sniffMedia(new TextEncoder().encode("\uFEFF #EXTM3U\n")), "hls");
  assert.equal(
    sniffMedia(new TextEncoder().encode('<?xml version="1.0"?>\n<MPD/>')),
    "dash",
  );
  assert.equal(
    sniffMedia(
      new TextEncoder().encode(
        '<?xml version="1.0"?>\n<!-- generated -->\n<dash:MPD/>',
      ),
    ),
    "dash",
  );
  assert.equal(
    sniffMedia(
      await fs.readFile(
        new URL("fixtures/streaming/hls/segment-0.ts", import.meta.url),
      ),
    ),
    "ts",
  );
  assert.equal(
    sniffMedia(
      await fs.readFile(
        new URL("fixtures/streaming/dash/init-stream0.m4s", import.meta.url),
      ),
    ),
    "mp4",
  );
  assert.equal(
    sniffMedia(
      await fs.readFile(
        new URL(
          "fixtures/streaming/dash/chunk-stream0-00001.m4s",
          import.meta.url,
        ),
      ),
    ),
    "mp4",
  );
  for (const text of [
    "<!doctype html><h1>Forbidden</h1>",
    "<html>Login</html>",
    '{"error":"expired"}',
  ])
    assert.equal(sniffMedia(new TextEncoder().encode(text)), "error");
  assert.equal(sniffMedia(new Uint8Array()), "unknown");
});

test("HLS master retains actual signed qualities and their separate audio group", () => {
  const parsed = parseHls(
    hls(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English, stereo",DEFAULT=YES,URI="audio.m3u8?token=a"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="aud"',
      "720.m3u8?token=v",
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="aud"',
      "1080.m3u8?token=v2",
    ),
    base,
  );
  assert.equal(parsed.live, false);
  assert.equal(parsed.audio[0].NAME, "English, stereo");
  assert.deepEqual(
    parsed.variants.map((v) => [v.height, v.audioGroup]),
    [
      [720, "aud"],
      [1080, "aud"],
    ],
  );
  assert.equal(
    parsed.variants[0].url,
    "https://media.example/video/720.m3u8?token=v",
  );
  assert.equal(
    parsed.audio[0].url,
    "https://media.example/video/audio.m3u8?token=a",
  );
  assert.deepEqual(hlsAttributes('CODECS="avc1.4,mp4a.40",BANDWIDTH=42'), {
    CODECS: "avc1.4,mp4a.40",
    BANDWIDTH: "42",
  });
});

test("finite HLS carries sequence, duration and identity AES-128 keys per segment", () => {
  const parsed = parseHls(
    hls(
      "#EXT-X-MEDIA-SEQUENCE:257",
      '#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity",URI="key.bin"',
      "#EXTINF:1.25,",
      "first.ts",
      "#EXT-X-KEY:METHOD=NONE",
      "#EXTINF:2.5,",
      "second.ts",
      "#EXT-X-ENDLIST",
    ),
    base,
  );
  assert.equal(parsed.hasDrm, false);
  assert.equal(parsed.live, false);
  assert.equal(parsed.duration, 3.75);
  assert.equal(parsed.segments[0].sequence, 257);
  assert.equal(
    parsed.segments[0].key.url,
    "https://media.example/video/key.bin",
  );
  assert.equal(parsed.segments[1].sequence, 258);
  assert.equal(parsed.segments[1].key, null);
});

test("HLS range offsets follow the immediately preceding range on the same URI", () => {
  const parsed = parseHls(
    hls(
      '#EXT-X-MAP:URI="one.mp4",BYTERANGE="10@0"',
      "#EXT-X-BYTERANGE:20@10",
      "one.mp4",
      "#EXT-X-BYTERANGE:30",
      "one.mp4",
      "#EXT-X-ENDLIST",
    ),
    base,
  );
  assert.deepEqual(parsed.init.range, { start: 0, end: 9 });
  assert.deepEqual(
    parsed.segments.map((s) => s.range),
    [
      { start: 10, end: 29 },
      { start: 30, end: 59 },
    ],
  );
  for (const lines of [
    ["#EXT-X-BYTERANGE:20", "one.mp4"],
    ["#EXT-X-BYTERANGE:20@10", "one.mp4", "#EXT-X-BYTERANGE:30", "two.mp4"],
    [
      "#EXT-X-BYTERANGE:20@10",
      "one.mp4",
      "one.mp4",
      "#EXT-X-BYTERANGE:30",
      "one.mp4",
    ],
    ["#EXT-X-BYTERANGE:0@0", "one.mp4"],
    ["#EXT-X-BYTERANGE:20@9007199254740991", "one.mp4"],
  ])
    assert.throws(
      () => parseHls(hls(...lines, "#EXT-X-ENDLIST"), base),
      /byte range/,
    );
});

test("AES-128 initialization maps retain their explicit IV and active identity key", () => {
  const parsed = parseHls(
    hls(
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01',
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:1,",
      "first.m4s",
      "#EXT-X-ENDLIST",
    ),
    base,
  );
  assert.equal(parsed.init.key.IV, "0x01");
  assert.equal(parsed.init.key.url, "https://media.example/video/key.bin");
  assert.throws(
    () =>
      parseHls(
        hls(
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          '#EXT-X-MAP:URI="init.mp4"',
        ),
        base,
      ),
    /explicit IV/,
  );
});

test("DRM on an HLS master is detected before following variants or custom key URIs", () => {
  for (const tag of ["#EXT-X-SESSION-KEY", "#EXT-X-KEY"]) {
    const parsed = parseHls(
      hls(
        `${tag}:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://license"`,
        "#EXT-X-STREAM-INF:BANDWIDTH=42",
        "video.m3u8",
      ),
      base,
    );
    assert.equal(parsed.hasDrm, true);
    assert.equal(parsed.variants.length, 1);
  }
  const identitySession = parseHls(
    hls(
      '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="key.bin"',
      "#EXTINF:1,",
      "one.ts",
      "#EXT-X-ENDLIST",
    ),
    base,
  );
  assert.equal(identitySession.hasDrm, false);
  assert.equal(identitySession.segments[0].key, null);
});

test("HLS distinguishes finished media from live media and rejects malformed/oversized playlists", () => {
  assert.equal(parseHls(hls("#EXTINF:1,", "one.ts"), base).live, true);
  for (const lines of [
    ["#EXT-X-STREAM-INF:BANDWIDTH=1"],
    ["#EXT-X-BYTERANGE:10@0"],
    ["#EXT-X-MEDIA-SEQUENCE:-1", "one.ts"],
    ["#EXT-X-MEDIA-SEQUENCE:9007199254740992", "one.ts"],
    ["#EXTINF:nan,", "one.ts"],
    ["#EXTINF:-1,", "one.ts"],
    ["#EXT-X-KEY:METHOD=AES-128"],
    ['#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0xNOTHEX'],
    ['#EXT-X-MAP:BYTERANGE="10@0"'],
  ])
    assert.throws(() => parseHls(hls(...lines), base));
  assert.throws(() => parseHls("#EXTM3UNOTREAL\none.ts", base), /Not an HLS/);
  assert.throws(
    () =>
      parseHls(
        hls(
          ...Array.from({ length: 10001 }, (_, i) => `segment${i}.ts`),
          "#EXT-X-ENDLIST",
        ),
        base,
      ),
    /segment count/,
  );
});

test("DASH resolves inherited BaseURLs and SegmentTemplate attributes at every level", () => {
  const parsed = parseDash(
    `<MPD mediaPresentationDuration="PT6S"><BaseURL>https://cdn.example/root/</BaseURL><Period>
    <SegmentTemplate timescale="10" duration="20" initialization="init-$RepresentationID$.mp4" startNumber="5"/>
    <AdaptationSet mimeType="video/mp4"><BaseURL>tracks/</BaseURL><SegmentTemplate media="video-$Number%03d$.m4s"/>
      <Representation id="720" width="1280" height="720" bandwidth="500000"><BaseURL>720/</BaseURL><SegmentTemplate media="part-$Number%03d$.m4s?rate=$Bandwidth$"/></Representation>
    </AdaptationSet></Period></MPD>`,
    "https://example.test/index.mpd",
  );
  const variant = parsed.variants[0];
  assert.equal(variant.height, 720);
  assert.equal(
    variant.video.init.url,
    "https://cdn.example/root/tracks/720/init-720.mp4",
  );
  assert.deepEqual(
    variant.video.segments.map((s) => s.url),
    [5, 6, 7].map(
      (n) => `https://cdn.example/root/tracks/720/part-00${n}.m4s?rate=500000`,
    ),
  );
});

test("DASH SegmentTimeline expands repeats, next start and presentation offsets", () => {
  const source = `<SegmentTemplate timescale="10" presentationTimeOffset="100" media="$Time$.m4s" initialization="init.mp4">
    <SegmentTimeline><S t="100" d="20" r="-1"/><S t="140" d="10" r="-1"/></SegmentTimeline></SegmentTemplate>`;
  const parsed = parseDash(mpd(video(source)), "https://cdn.test/index.mpd");
  assert.deepEqual(
    parsed.variants[0].video.segments.map((s) => s.url),
    [100, 120, 140, 150].map((t) => `https://cdn.test/${t}.m4s`),
  );
  assert.equal(parsed.duration, 6);
  const numbered = parseDash(
    mpd(
      video(
        '<SegmentTemplate media="seg-$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="2"/></SegmentTimeline></SegmentTemplate>',
      ),
    ),
    "https://cdn.test/index.mpd",
  );
  assert.equal(numbered.variants[0].video.segments.length, 3);
});

test("DASH selects one highest-bitrate audio track for all video qualities", () => {
  const source =
    '<SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.mp4" duration="2"/>';
  const parsed = parseDash(
    mpd(`${video(source)}
    <AdaptationSet mimeType="audio/mp4">${source}<Representation id="a-low" bandwidth="32000"/><Representation id="a-high" bandwidth="128000"/></AdaptationSet>`),
    "https://cdn.test/index.mpd",
  );
  assert.equal(parsed.variants[0].audio.id, "a-high");
  assert.equal(
    parsed.variants[0].audio.init.url,
    "https://cdn.test/a-high-init.mp4",
  );
  assert.equal(parsed.variants[0].audio.segments.length, 3);
});

test("DASH SegmentList inherits initialization and retains absolute byte ranges", () => {
  const parsed = parseDash(
    mpd(`<AdaptationSet mimeType="video/mp4"><SegmentList><Initialization sourceURL="init.mp4" range="0-9"/></SegmentList>
    <Representation id="v"><SegmentList><SegmentURL media="one.mp4" mediaRange="10-29"/><SegmentURL media="one.mp4" mediaRange="30-49"/></SegmentList></Representation></AdaptationSet>`),
    "https://cdn.test/index.mpd",
  );
  assert.deepEqual(parsed.variants[0].video.init, {
    url: "https://cdn.test/init.mp4",
    range: { start: 0, end: 9 },
  });
  assert.deepEqual(
    parsed.variants[0].video.segments.map((s) => s.range),
    [
      { start: 10, end: 29 },
      { start: 30, end: 49 },
    ],
  );
  assert.throws(
    () =>
      parseDash(
        mpd(
          video(
            '<SegmentList><SegmentURL media="one.mp4" mediaRange="29-10"/></SegmentList>',
          ),
        ),
        "https://cdn.test/index.mpd",
      ),
    /byte range/,
  );
});

test("DASH indexed SegmentBase uses the complete single file including initialization", () => {
  const parsed = parseDash(
    mpd(
      video(
        '<BaseURL>movie.mp4?token=actual</BaseURL><SegmentBase indexRange="100-200"><Initialization range="0-99"/></SegmentBase>',
      ),
    ),
    "https://cdn.test/index.mpd",
  );
  assert.equal(parsed.variants[0].video.init, null);
  assert.deepEqual(parsed.variants[0].video.segments, [
    { url: "https://cdn.test/movie.mp4?token=actual" },
  ]);
  assert.throws(
    () =>
      parseDash(
        mpd(video("<BaseURL>folder/</BaseURL>")),
        "https://cdn.test/index.mpd",
      ),
    /segment source/,
  );
  const override = parseDash(
    mpd(
      '<SegmentTemplate media="wrong-$Number$.m4s" duration="2"/>' +
        video("<BaseURL>movie.mp4</BaseURL><SegmentBase/>"),
    ),
    "https://cdn.test/index.mpd",
  );
  assert.deepEqual(override.variants[0].video.segments, [
    { url: "https://cdn.test/movie.mp4" },
  ]);
});

test("DASH recognizes DRM, dynamic streams and unsupported multiple periods", () => {
  assert.equal(
    parseDash(
      '<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/></AdaptationSet></Period></MPD>',
      "https://cdn.test/index.mpd",
    ).hasDrm,
    true,
  );
  assert.equal(
    parseDash(
      '<MPD type="dynamic"><Period/></MPD>',
      "https://cdn.test/index.mpd",
    ).live,
    true,
  );
  assert.equal(
    parseDash(
      mpd(
        video("<BaseURL>movie.mp4</BaseURL>") + "<!-- <ContentProtection/> -->",
      ),
      "https://cdn.test/index.mpd",
    ).hasDrm,
    false,
  );
  assert.throws(
    () =>
      parseDash("<MPD><Period/><Period/></MPD>", "https://cdn.test/index.mpd"),
    /Multi-period/,
  );
});

test("DASH rejects invalid timeline counts, unavailable duration and segment limits", () => {
  for (const source of [
    '<SegmentTemplate media="$Number$.m4s" duration="0"/>',
    '<SegmentTemplate media="$Number$.m4s" timescale="0" duration="2"/>',
    '<SegmentTemplate media="$Number$.m4s" duration="2" startNumber="1.5"/>',
    '<SegmentTemplate media="$Number$.m4s"><SegmentTimeline><S d="2" r="1.5"/></SegmentTimeline></SegmentTemplate>',
    '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline><S d="2" r="-2"/></SegmentTimeline></SegmentTemplate>',
    '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline><S d="0"/></SegmentTimeline></SegmentTemplate>',
    '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline><S d="1" r="10000"/></SegmentTimeline></SegmentTemplate>',
  ])
    assert.throws(() =>
      parseDash(mpd(video(source)), "https://cdn.test/index.mpd"),
    );
  assert.throws(
    () =>
      parseDash(
        mpd(
          video(
            '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline><S d="2" r="-1"/></SegmentTimeline></SegmentTemplate>',
          ),
          "",
        ),
        "https://cdn.test/index.mpd",
      ),
    /timeline length/,
  );
});

test("DASH XML rejects entities, malformed attributes, mismatched tags and multiple roots", () => {
  for (const xml of [
    '<!DOCTYPE MPD [<!ENTITY external SYSTEM "file:///private">]><MPD/>',
    "<MPD><Period></MPD>",
    "<MPD/ ><Period/>",
    "<MPD/><MPD/>",
    "<MPD type=static/>",
    '<MPD type="static" type="dynamic"/>',
    "<MPD><x:Period></y:Period></MPD>",
    "<MPD",
    "not xml<MPD/>",
  ])
    assert.throws(() => parseXml(xml));
  assert.throws(
    () => parseXml("<MPD>" + "<A>".repeat(51) + "</A>".repeat(51) + "</MPD>"),
    /nested/,
  );
  const parsed = parseXml(
    "<MPD><BaseURL>https://cdn.test/v?id=1&amp;q=720&#x26;lang=en</BaseURL><Label><![CDATA[A > B]]></Label></MPD>",
  );
  assert.equal(
    parsed.children[0].text,
    "https://cdn.test/v?id=1&q=720&lang=en",
  );
  assert.equal(parsed.children[1].text, "A > B");
});
