import { describe, expect, it } from "vitest";

import {
  buildNoWatermarkPlayUrls,
  extractDouyinRouterVideo,
  parseDouyinAwemeId,
} from "@/lib/engine/douyin";
import { cleanTitleFromHashtags, extractHashtags } from "@/lib/engine/types";

describe("parseDouyinAwemeId", () => {
  it("parses web and mobile Douyin video URLs", () => {
    expect(parseDouyinAwemeId("https://www.douyin.com/video/7711691900692073766")).toBe(
      "7711691900692073766",
    );
    expect(
      parseDouyinAwemeId("https://www.iesdouyin.com/share/video/7711691900692073766/?region=CN"),
    ).toBe("7711691900692073766");
    expect(parseDouyinAwemeId("https://www.douyin.com/note/7711691900692073766")).toBe(
      "7711691900692073766",
    );
    expect(parseDouyinAwemeId("https://www.douyin.com/discover?modal_id=7711691900692073766")).toBe(
      "7711691900692073766",
    );
    expect(parseDouyinAwemeId("https://www.iesdouyin.com/share/slides/7711691900692073766/")).toBe(
      "7711691900692073766",
    );
  });

  it("returns null for unresolved short links or non-Douyin hosts", () => {
    expect(parseDouyinAwemeId("https://v.douyin.com/BnMV6vkfTfw/")).toBeNull();
    expect(parseDouyinAwemeId("https://www.bilibili.com/video/BV1XKyfzEEx1/")).toBeNull();
    expect(parseDouyinAwemeId("not a url")).toBeNull();
  });
});

describe("buildNoWatermarkPlayUrls", () => {
  it("converts playwm URLs to watermark-free play URLs and appends URI fallback", () => {
    const urls = buildNoWatermarkPlayUrls(
      [
        "http://aweme.snssdk.com/aweme/v1/playwm/?video_id=v0200fg1&ratio=720p&line=0",
        "https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v0200fg1&ratio=720p&line=0",
      ],
      "v0200fg1",
    );
    expect(urls).toEqual([
      "https://aweme.snssdk.com/aweme/v1/play/?video_id=v0200fg1&ratio=720p&line=0",
      "https://www.iesdouyin.com/aweme/v1/play/?video_id=v0200fg1&ratio=1080p&line=0",
    ]);
  });
});

describe("extractDouyinRouterVideo", () => {
  it("parses _ROUTER_DATA with escaped route keys, hashtags, create_time, and portrait dimensions", () => {
    const html = `
      <!doctype html>
      <html><body>
      <script>
        window._ROUTER_DATA = {"loaderData":{"video_\\u002Fid\\u002Fpage":{"videoInfoRes":{"item_list":[{"aweme_id":"7711691900692073766","desc":"一镜到底，展示小蠢的 5 套衣服 #换装挑战 #OOTD #OOTD","create_time":1700000000,"author":{"nickname":"清纯男程序员蠢蠢"},"video":{"duration":23634,"width":2160,"height":3840,"cover":{"url_list":["http://p3-sign.douyinpic.com/cover.jpeg"]},"play_addr":{"uri":"v0200fg10000test","width":1080,"height":1920,"url_list":["https://www.iesdouyin.com/aweme/v1/playwm/?video_id=v0200fg10000test&ratio=1080p"]}}}]}}}};
      </script>
      </body></html>
    `;

    const parsed = extractDouyinRouterVideo(html);
    expect(parsed).toEqual({
      awemeId: "7711691900692073766",
      title: "一镜到底，展示小蠢的 5 套衣服",
      author: "清纯男程序员蠢蠢",
      durationSec: 24,
      width: 2160,
      height: 3840,
      shortEdge: 2160,
      playShortEdge: 1080,
      thumbnailUrl: "https://p3-sign.douyinpic.com/cover.jpeg",
      playUrls: [
        "https://www.iesdouyin.com/aweme/v1/play/?video_id=v0200fg10000test&ratio=1080p",
        "https://www.iesdouyin.com/aweme/v1/play/?video_id=v0200fg10000test&ratio=1080p&line=0",
      ],
      description: "一镜到底，展示小蠢的 5 套衣服 #换装挑战 #OOTD #OOTD",
      tags: ["换装挑战", "OOTD"],
      publishedAt: "2023-11-14",
    });
  });

  it("extracts hashtags and strips trailing hashtags safely", () => {
    expect(extractHashtags("演示 #换装 #OOTD #123 #ootd #AI视频")).toEqual([
      "换装",
      "OOTD",
      "AI视频",
    ]);
    expect(cleanTitleFromHashtags("主标题内容 #换装 #OOTD")).toBe("主标题内容");
    expect(cleanTitleFromHashtags("#只有标签")).toBe("#只有标签");
  });

  it("returns null when videoInfoRes is absent or empty", () => {
    expect(
      extractDouyinRouterVideo(`<script>window._ROUTER_DATA = {"loaderData":{}};</script>`),
    ).toBeNull();
    expect(
      extractDouyinRouterVideo(
        `<script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[]}}}};</script>`,
      ),
    ).toBeNull();
    expect(extractDouyinRouterVideo("<html><body>no data</body></html>")).toBeNull();
  });
});
