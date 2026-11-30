import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import {
  platformName,
  readPlatformPlayers,
  readRumblePlayer,
  makeSourceCandidate,
  addSourceCandidate,
  downloadError,
} from "../lib/platforms.js";
import { parseHls } from "../lib/streams.js";

function read({
  url = "https://example.test/watch",
  players = {},
  scripts = [],
  media = [],
  jw = [],
  wistia = [],
  resources = [],
} = {}) {
  const window = { ...players };
  window.top = window;
  const document = {
    title: "Fixture video",
    querySelectorAll(selector) {
      if (selector === "video, audio") return media;
      if (selector === ".jwplayer") return jw;
      if (selector === ".wistia_embed") return wistia;
      if (selector.startsWith("script"))
        return scripts.map((value) => ({ textContent: JSON.stringify(value) }));
      return [];
    },
  };
  return vm.runInNewContext(`(${readPlatformPlayers.toString()})()`, {
    window,
    document,
    location: { href: url },
    URL,
    performance: {
      getEntriesByType: () => resources.map((name) => ({ name })),
    },
  });
}
const mediaUrl = (id, token = "old") =>
  `https://cdn.example.test/${id}.mp4?token=${token}`;
const candidate = (id, metadata = {}) =>
  makeSourceCandidate(mediaUrl(id), {
    url: "https://example.test/watch",
    ...metadata,
  });

test("every requested platform and embedded domain is classified without suffix spoofing or implied DRM", () => {
  for (const [url, name] of [
    ["https://www.primevideo.com/", "Amazon Prime Video"],
    ["https://www.amazon.com/", "Amazon Prime Video"],
    ["https://players.brightcove.net/", "Brightcove"],
    ["https://www.kaltura.com/", "Kaltura"],
    ["https://www.disneyplus.com/", "Disney+"],
    ["https://www.hulu.com/", "Hulu"],
    ["https://www.instagram.com/", "Instagram"],
    ["https://www.facebook.com/", "Facebook"],
    ["https://www.max.com/", "Max"],
    ["https://www.hbomax.com/", "Max"],
    ["https://www.netflix.com/", "Netflix"],
    ["https://www.tiktok.com/", "TikTok"],
    ["https://player.twitch.tv/", "Twitch"],
    ["https://player.vimeo.com/", "Vimeo"],
    ["https://fast.wistia.net/", "Wistia"],
    ["https://www.youtube.com/", "YouTube"],
    ["https://www.youtube-nocookie.com/", "YouTube"],
    ["https://rumble.com/", "Rumble"],
  ]) {
    assert.equal(platformName(url), name);
    assert.equal(
      makeSourceCandidate(mediaUrl("clear"), { url }).has_drm,
      false,
    );
  }
  assert.equal(platformName("https://netflix.com.evil.test/"), null);
});

test("Brightcove variants form one asset; reused videojs DOM IDs do not join separate assets", () => {
  const result = read({
    players: {
      videojs: {
        getPlayers: () => ({
          one: {
            mediainfo: {
              id: "asset-1",
              account_id: "account",
              name: "News",
              sources: [
                { src: mediaUrl("hd"), height: 1080 },
                { src: mediaUrl("sd"), height: 360 },
              ],
            },
          },
          two: {
            mediainfo: {
              id: "asset-2",
              account_id: "account",
              name: "News",
              sources: [{ src: mediaUrl("other") }],
            },
          },
        }),
      },
    },
  });
  assert.equal(result.groups.length, 2);
  assert.equal(result.groups[0].sources.length, 2);
  assert.equal(result.groups[0].platform, "Brightcove");
  const noIds = read({
    players: {
      videojs: {
        getPlayers: () => ({
          one: { currentSources: () => [{ src: mediaUrl("first") }] },
          two: { currentSources: () => [{ src: mediaUrl("second") }] },
        }),
      },
    },
  });
  assert.equal(noIds.groups.length, 2);
  assert.notEqual(noIds.groups[0].id, noIds.groups[1].id);
});

test("Kaltura sources and Wistia video assets exclude poster/caption files", () => {
  const result = read({
    players: {
      KalturaPlayer: {
        getPlayers: () => ({
          one: {
            config: {
              provider: { partnerId: 22 },
              sources: {
                id: "entry",
                metadata: { name: "Lesson" },
                hls: [
                  {
                    url: "https://cdn.example.test/lesson.m3u8",
                    mimeType: "application/x-mpegURL",
                  },
                ],
                progressive: [{ url: mediaUrl("lesson"), height: 720 }],
              },
            },
          },
        }),
      },
      Wistia: {
        all: () => [
          {
            hashedId: () => "hashed",
            _mediaData: {
              name: "Course",
              assets: [
                { url: mediaUrl("wistia"), type: "hd_mp4_video" },
                {
                  url: "https://cdn.example.test/poster.jpg",
                  type: "still_image",
                },
              ],
            },
          },
        ],
      },
    },
  });
  assert.equal(result.groups.length, 2);
  assert.equal(
    result.groups.find((group) => group.platform === "Kaltura").title,
    "Lesson",
  );
  assert.equal(
    result.groups.find((group) => group.platform === "Kaltura").sources.length,
    2,
  );
  assert.equal(
    result.groups.find((group) => group.platform === "Wistia").sources.length,
    1,
  );
});

test("Vimeo configuration includes progressive and selected HLS CDN in the same group", () => {
  const result = read({
    players: {
      playerConfig: {
        video: {
          id: 123,
          title: "Film",
          duration: 300,
          thumbs: { base: "https://cdn.example.test/poster.jpg" },
        },
        request: {
          files: {
            progressive: [{ url: mediaUrl("vimeo"), height: 720 }],
            hls: {
              default_cdn: "fast",
              cdns: { fast: { url: "https://cdn.example.test/vimeo.m3u8" } },
            },
          },
        },
      },
    },
  });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].sources.length, 2);
  assert.equal(result.groups[0].duration, 300);
  assert.equal(
    result.groups[0].thumbnail,
    "https://cdn.example.test/poster.jpg",
  );
});

test("Wistia public api container lookup finds initialized embeds without all() helpers", () => {
  const player = {
    hashedId: () => "hashed",
    name: () => "Player title",
    data: {
      media: {
        assets: [
          { url: mediaUrl("api-video"), type: "hd_mp4_video" },
          { url: "https://cdn.example.test/poster.webp" },
        ],
      },
    },
  };
  const result = read({
    wistia: [{ id: "embed" }],
    players: { Wistia: { api: (id) => (id === "embed" ? player : null) } },
  });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].title, "Player title");
  assert.equal(result.groups[0].sources.length, 1);
});

test("TikTok, Instagram, Facebook and JSON-LD readers merge nesting aliases but preserve independent videos", () => {
  const result = read({
    scripts: [
      {
        itemInfo: {
          itemStruct: {
            id: "tt",
            desc: "Clip",
            video: {
              playAddr: "https://cdn.example.test/tt.mp4",
              height: 1280,
              width: 720,
            },
          },
        },
      },
      {
        id: "ig",
        caption: "Clip",
        video_versions: [
          { url: mediaUrl("ig"), height: 720 },
          { url: mediaUrl("ig-hd"), height: 1080 },
        ],
      },
      {
        id: "fb",
        title: "Clip",
        browser_native_sd_url: mediaUrl("fb-sd"),
        browser_native_hd_url: mediaUrl("fb-hd"),
      },
      { "@type": "VideoObject", name: "Clip", contentUrl: mediaUrl("ld") },
    ],
  });
  assert.equal(result.groups.length, 4);
  assert.equal(
    result.groups.find((group) => group.id === "json:ig").sources.length,
    2,
  );
  assert.equal(
    result.groups.find((group) => group.id === "json:fb").sources.length,
    2,
  );
});

test("embedded YouTube pairs accessible audio, refuses lone video tracks and omits ciphered formats", () => {
  const info = {
    videoDetails: {
      videoId: "abcdefghijk",
      title: "Embedded",
      lengthSeconds: 42,
    },
    streamingData: {
      formats: [
        {
          itag: 18,
          url: mediaUrl("combined"),
          mimeType: "video/mp4",
          height: 360,
        },
      ],
      adaptiveFormats: [
        {
          itag: 137,
          url: mediaUrl("video"),
          mimeType: "video/mp4",
          height: 1080,
        },
        {
          itag: 140,
          url: "https://cdn.example.test/audio.m4a",
          mimeType: "audio/mp4",
          bitrate: 128000,
        },
        {
          itag: 248,
          url: "https://cdn.example.test/lone.webm",
          mimeType: "video/webm",
          height: 1080,
        },
        { itag: 299, signatureCipher: "cipher", mimeType: "video/mp4" },
      ],
    },
  };
  const result = read({ players: { ytInitialPlayerResponse: info } });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].sources.length, 3);
  assert.equal(
    result.groups[0].sources[1].audioUrl,
    "https://cdn.example.test/audio.m4a",
  );
  assert.equal(
    downloadError(
      makeSourceCandidate(
        result.groups[0].sources[1].url,
        result.groups[0].sources[1],
      ),
    ),
    null,
  );
  assert.match(
    downloadError(
      makeSourceCandidate(
        result.groups[0].sources[2].url,
        result.groups[0].sources[2],
      ),
    ),
    /audio track/,
  );
});

test("Rumble quality files group by exact asset stem across CDNs and refresh signed URLs", () => {
  const map = new Map();
  const create = (url) =>
    makeSourceCandidate(url, {
      url: "https://rumble.com/v123.html",
      platform: "Rumble",
    });
  addSourceCandidate(
    map,
    create("https://a.1a-1791.com/video/AAIOA.haa.tar?r_type=mp4&token=old"),
  );
  const hash = [...map.keys()][0];
  addSourceCandidate(map, create("https://b.rumble.video/video/AAIOA.faa.mp4"));
  addSourceCandidate(
    map,
    create(
      "https://hugh.cdn.rumble.cloud/video/fww1/a3/s8/6/A/A/I/O/AAIOA.caa.mp4",
    ),
  );
  addSourceCandidate(
    map,
    create("https://a.1a-1791.com/video/AAIOA.haa.tar?r_type=mp4&token=new"),
  );
  assert.equal(map.size, 1);
  assert.equal([...map.keys()][0], hash);
  assert.equal(map.get(hash).playlist.length, 3);
  assert.match(
    map.get(hash).playlist.find((entry) => entry.source.url.includes("haa.tar"))
      .source.url,
    /token=new/,
  );
  addSourceCandidate(
    map,
    create("https://a.1a-1791.com/video/BBIOA.haa.tar?r_type=mp4"),
  );
  assert.equal(map.size, 2);
});

async function rumbleRead({
  current = null,
  inline = [],
  queue = [],
  fetcher,
  url = "https://rumble.com/vslug.html",
} = {}) {
  const window = {
    playerApi: { getCurrentVideo: () => current },
    Rumble: { _: queue },
  };
  window.top = window;
  return vm.runInNewContext(`(${readRumblePlayer.toString()})()`, {
    window,
    location: { href: url },
    URL,
    AbortSignal,
    document: {
      title: "Rumble fixture",
      querySelectorAll: (selector) =>
        selector === "script:not([src])"
          ? inline.map((textContent) => ({ textContent }))
          : [],
    },
    fetch:
      fetcher ||
      (() => {
        throw new Error("Unexpected request");
      }),
  });
}

test("Rumble exposed current player ua groups every quality and avoids a redundant API request", async () => {
  const info = await rumbleRead({
    inline: ['Rumble("play", {"video":"voldplaylist"});'],
    current: {
      id: "v7buofi",
      title: "Bloomberg",
      duration: 135,
      i: "https://cdn.example.test/thumb.jpg",
      ua: {
        mp4: {
          360: {
            url: "https://a.1a-1791.com/video/AAIOA.haa.mp4",
            meta: { w: 640, h: 360, size: 1234 },
          },
          1080: {
            url: "https://a.1a-1791.com/video/AAIOA.faa.mp4",
            meta: { w: 1920, h: 1080 },
          },
        },
        hls: {
          auto: {
            url: "https://a.1a-1791.com/video/AAIOA.haa.tar?r_type=m3u8",
          },
        },
      },
    },
  });
  assert.equal(info.groups.length, 1);
  assert.equal(info.groups[0].sources.length, 3);
  assert.equal(info.groups[0].id, "rumble:v7buofi");
  assert.equal(info.groups[0].sources[0].height, 360);
  assert.equal(info.groups[0].sources[0].size, 1234);
  assert.equal(info.hasDrm, false);
});

test("Rumble player API uses the observed play ID, normal session credentials and a single derived endpoint", async () => {
  const requests = [];
  const result = await rumbleRead({
    inline: [
      'Rumble("play", {"opts":[],"video":"v7buofi","div":"videoPlayer","api":function(api) { handler(api) }});',
    ],
    queue: [["play", { video: "v7buofi" }]],
    fetcher: async (url, options) => {
      requests.push({ url: new URL(url), options });
      return {
        ok: true,
        json: async () => ({
          v7buofi: {
            duration: 135,
            title: "Bloomberg",
            ua: {
              mp4: {
                480: { url: "https://a.1a-1791.com/video/AAIOA.caa.mp4" },
              },
            },
          },
        }),
      };
    },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, "/embedJS/u3/");
  assert.equal(requests[0].url.searchParams.get("request"), "video");
  assert.equal(requests[0].url.searchParams.get("v"), "v7buofi");
  assert.equal(requests[0].options.credentials, "include");
  assert.equal(result.groups[0].sources.length, 1);
  const blocked = await rumbleRead({
    inline: ['Rumble("play", {"video":"v7buofi"});'],
    fetcher: async () => ({ ok: false, status: 403 }),
  });
  assert.equal(blocked.groups.length, 0);
  assert.equal(blocked.hasPlayer, true);
  assert.equal(blocked.hasDrm, false);
  assert.match(blocked.error, /HTTP 403/);
  assert.equal(
    await rumbleRead({ url: "https://rumble.com.evil.test/" }),
    null,
  );
});

test("reader URL aliases retain unknown content tokens and normalize known CDN signing tokens", () => {
  const scripts = [
    { contentUrl: "https://example.test/video?token=first" },
    { contentUrl: "https://example.test/video?token=second" },
    { contentUrl: "https://cdn.vimeocdn.com/video.mp4?token=old" },
    { contentUrl: "https://cdn.vimeocdn.com/video.mp4?token=new" },
  ];
  const result = read({ scripts });
  assert.equal(result.groups.length, 3);
  assert.match(result.groups.at(-1).sources[0].url, /token=new/);
});

test("source aliases across frames preserve card ID and DRM, while shared title does not merge assets", () => {
  const map = new Map();
  const initial = makeSourceCandidate(
    "https://cdn.vimeocdn.com/same.mp4?token=old",
    { frameId: 0, hasDrm: true, title: "Title" },
  );
  addSourceCandidate(map, initial);
  const rich = makeSourceCandidate(
    "https://cdn.vimeocdn.com/same.mp4?token=fresh",
    { frameId: 5, title: "Title" },
  );
  rich.group_id = "brightcove:asset";
  rich.hash = "new-player-id";
  addSourceCandidate(map, rich);
  assert.equal(map.size, 1);
  assert.equal([...map.keys()][0], initial.hash);
  assert.equal(map.get(initial.hash).has_drm, true);
  assert.match(downloadError(map.get(initial.hash)), /DRM/);
  addSourceCandidate(map, candidate("other", { frameId: 5, title: "Title" }));
  assert.equal(map.size, 2);
});

test("masters sharing an audio/init segment remain distinct; observed children do not replace masters", () => {
  const map = new Map();
  const hls = (id) =>
    makeSourceCandidate(
      `https://cdn.example.test/${id}.m3u8`,
      {},
      {
        kind: "hls",
        hasDrm: false,
        live: false,
        duration: 20,
        variants: [
          { url: `https://cdn.example.test/${id}-720.m3u8`, height: 720 },
        ],
        audio: [],
        init: { url: "https://cdn.example.test/shared-init.mp4" },
        segments: [{ url: "https://cdn.example.test/shared.ts" }],
      },
    );
  addSourceCandidate(map, hls("first"));
  addSourceCandidate(map, hls("second"));
  assert.equal(map.size, 2);
  const hash = [...map.keys()][0];
  const child = makeSourceCandidate("https://cdn.example.test/first-720.m3u8", {
    hasDrm: true,
  });
  addSourceCandidate(map, child);
  assert.equal(map.size, 2);
  assert.equal(map.get(hash).type, "m3u8_playlist");
  assert.equal(map.get(hash).has_drm, true);
});

test("HLS initialization responses before and after their owner become aliases rather than video cards", () => {
  const initUrl = "https://cdn.example.test/init.mp4";
  const playlistUrl = "https://cdn.example.test/video.m3u8";
  const description = parseHls(
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\npart.m4s\n#EXT-X-ENDLIST',
    playlistUrl,
  );
  for (const order of ["before", "after"]) {
    const map = new Map();
    if (order === "before")
      addSourceCandidate(map, makeSourceCandidate(initUrl));
    addSourceCandidate(map, makeSourceCandidate(playlistUrl, {}, description));
    if (order === "after")
      addSourceCandidate(map, makeSourceCandidate(initUrl));
    assert.equal(map.size, 1, order);
    const video = [...map.values()][0];
    assert.equal(video.type, "m3u8_playlist");
    assert.equal(video.playlist.length, 1);
    assert.ok(video.source_urls.includes(initUrl));
    assert.ok(!video.source_urls.includes("https://cdn.example.test/part.m4s"));
  }
});

test("DASH owning earlier direct video/audio/init responses retains only the manifest's real qualities", () => {
  const map = new Map();
  const initUrl = "https://cdn.example.test/init.mp4",
    audioUrl = "https://cdn.example.test/audio.m4a";
  addSourceCandidate(map, makeSourceCandidate(initUrl));
  addSourceCandidate(map, makeSourceCandidate(audioUrl));
  addSourceCandidate(
    map,
    makeSourceCandidate("https://cdn.example.test/720.mp4", {
      height: 720,
      title: "Asset title",
    }),
  );
  const track = (url) => ({ init: { url: initUrl }, segments: [{ url }] });
  const description = {
    kind: "dash",
    hasDrm: false,
    live: false,
    duration: 40,
    variants: [
      {
        key: "video720",
        width: 1280,
        height: 720,
        bitrate: 2000000,
        video: track("https://cdn.example.test/720.mp4"),
        audio: track(audioUrl),
      },
      {
        key: "video1080",
        width: 1920,
        height: 1080,
        bitrate: 4000000,
        video: track("https://cdn.example.test/1080.mp4"),
        audio: track(audioUrl),
      },
    ],
  };
  addSourceCandidate(
    map,
    makeSourceCandidate("https://cdn.example.test/master.mpd", {}, description),
  );
  assert.equal(map.size, 1);
  const current = [...map.values()][0];
  assert.equal(current.type, "mpd_playlist");
  assert.equal(current.playlist.length, 2);
  assert.deepEqual(
    current.playlist.map((entry) => entry.quality.size.height),
    [720, 1080],
  );
  assert.equal(current.title, "Asset title");
  addSourceCandidate(map, makeSourceCandidate(initUrl));
  addSourceCandidate(map, makeSourceCandidate(audioUrl));
  assert.equal(map.size, 1);
  assert.equal([...map.values()][0].playlist.length, 2);
});

test("a later observed CDN byte-range URL cannot replace a previously detected full-file source", () => {
  const map = new Map();
  const full = "https://cdn.vimeocdn.com/video.mp4?token=old";
  addSourceCandidate(map, makeSourceCandidate(full));
  addSourceCandidate(
    map,
    makeSourceCandidate(
      "https://cdn.vimeocdn.com/video.mp4?token=new&range=0-1023",
    ),
  );
  assert.equal(map.size, 1);
  assert.equal([...map.values()][0].playlist[0].source.url, full);
  const refreshed = "https://cdn.vimeocdn.com/video.mp4?token=fresh";
  addSourceCandidate(map, makeSourceCandidate(refreshed));
  assert.equal([...map.values()][0].playlist[0].source.url, refreshed);
});

test("HLS child refreshes preserve master qualities and paired audio without creating fake variants", () => {
  const map = new Map();
  const base = "https://cdn.vimeocdn.com/master.m3u8?token=old";
  const masterText =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",DEFAULT=YES,URI="audio.m3u8?token=old"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio"\n720.m3u8?token=old\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio"\n1080.m3u8?token=old';
  const group = (value) => {
    value.group_id = "vimeo:asset";
    value.hash = "player_card";
    return value;
  };
  addSourceCandidate(
    map,
    group(makeSourceCandidate(base, {}, parseHls(masterText, base))),
  );
  const childText = "#EXTM3U\n#EXTINF:4,\nsegment.ts\n#EXT-X-ENDLIST";
  for (const height of [720, 1080, 720]) {
    const url = `https://cdn.vimeocdn.com/${height}.m3u8?token=fresh`;
    addSourceCandidate(
      map,
      group(makeSourceCandidate(url, {}, parseHls(childText, url))),
    );
  }
  const current = [...map.values()][0];
  assert.equal(map.size, 1);
  assert.equal(current.playlist.length, 2);
  assert.deepEqual(
    current.playlist.map((entry) => entry.quality.size.height),
    [1080, 720],
  );
  assert.equal(current.playlist[1].quality.size.width, 1280);
  assert.equal(current.playlist[1].quality.bitrate, 2000000);
  assert.equal(current.playlist[1].codecs, "avc1.4d401f,mp4a.40.2");
  assert.match(current.playlist[1].source.url, /token=fresh/);
  assert.equal(current.playlist[1].source.masterUrl, base);
  assert.equal(current.master_url.href, base);
  assert.match(current.playlist[1].source.audioUrl, /audio\.m3u8/);
  const audioUrl = "https://cdn.vimeocdn.com/audio.m3u8?token=refreshed";
  addSourceCandidate(
    map,
    group(makeSourceCandidate(audioUrl, {}, parseHls(childText, audioUrl))),
  );
  assert.equal(map.size, 1);
  assert.equal([...map.values()][0].playlist.length, 2);
  assert.ok(
    [...map.values()][0].playlist.every(
      (entry) =>
        entry.source.audioUrl === audioUrl && entry.av.audio.href === audioUrl,
    ),
  );
  // A current master owns its variant set; progressive alternatives remain valid independent sources.
  addSourceCandidate(
    map,
    group(
      makeSourceCandidate("https://cdn.vimeocdn.com/alternate.mp4", {
        height: 360,
      }),
    ),
  );
  const refreshedBase = "https://cdn.vimeocdn.com/master.m3u8?token=new";
  const refreshedText =
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080.m3u8?token=new";
  addSourceCandidate(
    map,
    group(
      makeSourceCandidate(
        refreshedBase,
        {},
        parseHls(refreshedText, refreshedBase),
      ),
    ),
  );
  const refreshed = [...map.values()][0];
  assert.equal(refreshed.playlist.length, 2);
  assert.deepEqual(
    refreshed.playlist.map((entry) => entry.quality.size.height),
    [1080, 360],
  );
  assert.equal(refreshed.playlist[0].source.audioUrl, null);
  // A stale removed child observed later is a known alias, never a newly offered quality.
  const removedUrl = "https://cdn.vimeocdn.com/720.m3u8?token=latest";
  addSourceCandidate(
    map,
    group(makeSourceCandidate(removedUrl, {}, parseHls(childText, removedUrl))),
  );
  assert.equal([...map.values()][0].playlist.length, 2);
});

test("silent standalone videos remain downloadable, while unsupported audio exports have precise reasons", () => {
  const silent = makeSourceCandidate(mediaUrl("silent"), { hasAudio: false });
  assert.equal(downloadError(silent), null);
  assert.match(downloadError(silent, 0, true), /does not include/);
  const webm = makeSourceCandidate("https://cdn.example.test/video.webm", {
    type: "video/webm",
    hasAudio: true,
  });
  assert.equal(downloadError(webm), null);
  assert.match(downloadError(webm, 0, true), /WebM\/Opus requires conversion/);
});

test("YouTube is never offered as a browser download, whatever addresses the page exposes", () => {
  const video = { url: "https://rr1.googlevideo.com/videoplayback?itag=18" };
  const audio = { url: "https://rr1.googlevideo.com/videoplayback?itag=140" };
  const youtube = (changes = {}) => ({
    is_youtube: true,
    type: "youtube_format",
    duration: 60,
    playlist: [
      { itag: 18, combined: true, demuxer: "mp4", av: { video, audio: false } },
      { itag: 137, combined: false, demuxer: "mp4", av: { video, audio } },
    ],
    ...changes,
  });
  for (const [index, audioOnly] of [[0, false], [1, false], [0, true], [5, false]])
    assert.match(
      downloadError(youtube(), index, audioOnly),
      /cannot be downloaded in the browser.*Send to ClipFeed/,
    );
  assert.match(downloadError(youtube({ playlist: [] })), /Send to ClipFeed/);
  // More specific reasons still win.
  assert.match(downloadError(youtube({ has_drm: true })), /DRM/);
  assert.match(downloadError(youtube({ duration: "live" })), /Watch live or Record live/);
  // The same media shape from any other site is unaffected.
  assert.equal(downloadError({ ...youtube(), is_youtube: false, type: "http_playlist" }), null);
});

test("player observations report actual MediaKeys, frame metadata and recover earlier manifests", () => {
  const result = read({
    url: "https://www.netflix.com/watch/123",
    media: [{ duration: 55, mediaKeys: {}, poster: "/poster.jpg" }],
    resources: [
      "https://cdn.example.test/index.mpd",
      "https://cdn.example.test/segment.m4s",
      "https://cdn.example.test/movie.mp4",
    ],
  });
  assert.equal(result.hasPlayer, true);
  assert.equal(result.hasDrm, true);
  assert.equal(result.duration, 55);
  assert.equal(result.frameUrl, "https://www.netflix.com/watch/123");
  assert.equal(result.title, "Fixture video");
  assert.equal(result.thumbnail_url, "https://www.netflix.com/poster.jpg");
  assert.equal(result.resources.length, 2);
  assert.equal(
    read({
      url: "https://www.netflix.com/watch/123",
      media: [{ duration: 55 }],
    }).hasDrm,
    false,
  );
});

test("content publishes encrypted player placeholders and tracks loaded duration without HTTP media", async () => {
  const code = await fs.readFile(
    new URL("../content/content.js", import.meta.url),
    "utf8",
  );
  const published = [],
    listeners = new Map();
  const media = {
    currentSrc: "blob:https://www.netflix.com/player",
    src: "",
    duration: Infinity,
    tagName: "VIDEO",
    querySelectorAll: () => [],
  };
  const window = {
    location: { href: "https://www.netflix.com/watch/123", protocol: "https:" },
    addEventListener() {},
  };
  window.top = window;
  const context = vm.createContext({
    window,
    URL,
    console,
    WeakSet,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        sendMessage: async (message) => published.push(message),
        onMessage: { addListener() {} },
      },
    },
    document: {
      title: "Playback",
      body: {},
      querySelectorAll: (selector) =>
        selector === "video, audio" ? [media] : [],
      addEventListener: (name, fn) => listeners.set(name, fn),
    },
    MutationObserver: class {
      observe() {}
    },
    Node: { ELEMENT_NODE: 1 },
  });
  vm.runInContext(code, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published[0].data.hasPlayer, true);
  assert.equal(published[0].data.duration, "live");
  assert.equal(published[0].data.hasDrm, false);
  assert.equal(published[0].data.domMedia.length, 0);
  listeners.get("encrypted")({ target: media });
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(published.at(-1).data.hasDrm, true);
});
