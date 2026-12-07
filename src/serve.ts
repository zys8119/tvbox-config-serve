import axios from "axios";
import * as cheerio from "cheerio";
import express, { Request, Response, NextFunction } from "express";
import fs from "fs-extra";
import chalk from "chalk";
import lodash from "lodash";
import * as vm from "node:vm";

await Promise.resolve();
const app = express();
const port = 7228;
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req: Request, res: Response, next: NextFunction) => {
  console.info(
    chalk.blue(new Date().toISOString()),
    chalk.green(req.method),
    chalk.yellow(decodeURIComponent(req.originalUrl)),
  );
  next();
});
app.get("/", (req: Request, res: Response) => {
  const json = fs.readJsonSync(import.meta.dirname + "/tvbox.json");
  // 订阅里的 api/playUrl 若写死 127.0.0.1，真机访问会指向设备自身，
  // 这里按请求 Host 重写成本机在局域网里的实际地址。
  const base = requestBase(req);
  const absolute = (value: unknown) =>
    typeof value === "string"
      ? value.replace(/^https?:\/\/[^/]+/, base)
      : value;
  json.sites = (json.sites ?? []).map((site: any) => ({
    ...site,
    api: absolute(site.api),
    playUrl: absolute(site.playUrl),
  }));
  json.parses = (json.parses ?? []).map((parse: any) => ({
    ...parse,
    url: absolute(parse.url),
  }));
  return res.json(json);
});
const res = await axios.get("https://tv.lxyy.club/api/public-cache.php");
const { version } = res.data;

const LX_PIC =
  "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024";

/**
 * 用请求本身的 Host 生成对外地址。
 * 写死 127.0.0.1 时，电视盒子/手机等其它设备访问会指向自身导致播放失败；
 * 按请求 Host 生成后，局域网 IP、localhost、端口映射都能正常回落。
 */
function requestBase(req: Request): string {
  const host = req.get("host") || `127.0.0.1:${port}`;
  return `http://${host}`;
}

/**
 * 把原始剧集地址包装成本地解析地址。
 * 路径带 .m3u8，TVBox 会判定为可直接播放的视频地址，从而用原生播放器播放，
 * 而不是丢给 WebView 嗅探（WebView 嗅探本地接口会导致播放器无法唤起）。
 * 内部地址里的点编码成 %2E，避免触发 TVBox 对 .html/.js 等地址的排除规则。
 */
function wrapPlayUrl(
  base: string,
  source: string,
  id: string,
  url: string,
): string {
  // 点编码成 %2E，且把 http(s) 的首字母编码，避免出现 "=http" 被 TVBox 判定为非视频地址
  const encoded = encodeURIComponent(url)
    .replace(/\./g, "%2E")
    .replace(
      /^https?/,
      (scheme) => `%${scheme.charCodeAt(0).toString(16)}${scheme.slice(1)}`,
    );
  // 参数名用 u 而不是 url，避免出现 "rl=" 被 TVBox 判定为非视频地址
  return (
    `${base}/lxtv/parse.m3u8?source=` +
    `${encodeURIComponent(source)}&id=${encodeURIComponent(id)}&u=${encoded}`
  );
}

/** 从 TVBox 传来的 f 参数里取出子分类 id（兼容 "catalog=xxx" 与直接传值两种形式） */
function parseCatalogId(f: unknown): string {
  const raw = String(f ?? "");
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // 保持原值
  }
  const matched = /(?:^|&)catalog=([^&]+)/.exec(decoded);
  return matched ? matched[1] : decoded;
}

interface LxVod {
  vod_id: string;
  vod_name: string;
  vod_pic: string;
  vod_remarks: string;
  /** 所属分类 type_id */
  type_id: string;
  /** 子分类字段，与 lxtvFilters 的 key 对应 */
  class: string;
  area: string;
  year: string;
  vod_play_from: string;
  vod_play_url: string;
}

/** 使用 cheerio 解析首页 HTML，从侧边栏分类按钮中提取影视分类 */
function parseLxtvClasses(
  html: string,
): { type_id: string; type_name: string }[] {
  const $ = cheerio.load(html);
  let classes: { type_id: string; type_name: string }[] = [];
  $("script").each((_, el) => {
    const script = $(el).text().trim();
    const matched = /(?:CESHI_WEBHOME_SETTINGS\s*=\s*(.*);)/.exec(script) || [];
    const settings = matched?.[1] ? JSON.parse(matched[1]) : {};
    classes = classes.concat(
      lodash
        .get(settings, "sidebar.items", [])
        .filter(
          (e: any) =>
            e.enabled &&
            e.type === "internal" &&
            ["推荐", "片单", "电影", "剧集", "动漫"].includes(e.title),
        )
        .map((e: any) => ({
          ...e,
          type_id: e.id,
          type_name: e.title,
        })),
    );
  });
  return classes;
}

interface CatalogList {
  id: string;
  group: string;
  tabTitle: string;
  title: string;
  hint: string;
  mediaType: string;
  endpoint: string;
  params: Record<string, string>;
  countries: string[] | null;
}

/** 在 vm 沙箱中执行 catalog-categories.js，取出 window.CESHI_CATALOG_LISTS */
function parseCatalogLists(js: string): CatalogList[] {
  const sandbox: { window: Record<string, unknown> } = { window: {} };
  vm.runInNewContext(js, sandbox, { timeout: 1000 });
  return (sandbox.window.CESHI_CATALOG_LISTS ?? []) as CatalogList[];
}

/** 按分类分组，把 CESHI_CATALOG_LISTS 转成 TVBox 子分类筛选项 */
function buildCatalogFilters(
  group: string,
  catalogLists: CatalogList[],
): { key: string; name: string; value: { n: string; v: string }[] }[] {
  const value = catalogLists
    .filter((item) => item.group === group)
    .map((item) => ({ n: item.tabTitle, v: item.id }));
  return value.length ? [{ key: "catalog", name: "分类", value }] : [];
}

app.get("/lxtv/api", async (req: Request, res: Response) => {
  const { t, pg, f, ids, ac, wd } = req.query;
  // 按源分组：同一来源的结果排在一起，源顺序优先取配置里的 source_order
  const { data: configData } = await axios.get(
    "https://tv.lxyy.club/api/proxy.php",
    { params: { action: "config", cv: version } },
  );
  // 搜索
  if (wd) {
    const page = Number(pg) || 1;

    const { data: searchData } = await axios.get(
      "https://tv.lxyy.club/api/proxy.php",
      {
        params: { action: "search", wd: String(wd), page },
      },
    );
    const results: any[] = searchData.results ?? [];

    // 搜索结果通常没有封面，再批量取一次海报
    const { data: posterData } = await axios.get(
      "https://tv.lxyy.club/api/proxy.php",
      {
        params: {
          action: "posters",
          items: JSON.stringify(
            results
              .filter((row) => row && row.source && row.id && !row.pic)
              .map((row) => ({ source: row.source, id: row.id })),
          ),
        },
      },
    );

    const sourceOrder: string[] =
      configData.source_order ?? Object.keys(configData.sources ?? {});
    const posterItems: any[] = posterData.items ?? posterData.results ?? [];
    const pics = new Map<string, string>(
      posterItems.map((item) => [`${item.source}|${item.id}`, item.pic]),
    );

    const grouped = lodash.groupBy(results, "source");
    const orderedResults = [
      ...sourceOrder.filter((source) => grouped[source]),
      ...Object.keys(grouped).filter((source) => !sourceOrder.includes(source)),
    ].flatMap((source) => grouped[source]);
    const list = orderedResults.map((item) => ({
      vod_id: JSON.stringify({ source: item.source, id: item.id }),
      vod_name: String(item.name ?? ""),
      vod_pic: pics.get(`${item.source}|${item.id}`) || item.pic || LX_PIC,
      vod_remarks: [item.source_name, item.remarks].filter(Boolean).join(" · "),
    }));

    return res.json({
      code: 1,
      msg: "ok",
      page,
      pagecount: 1,
      limit: list.length || 20,
      total: Number(searchData.total) || list.length,
      list,
    });
  }
  // 详情：ac=detail&ids=<vod_id>
  if (ids && ac === "detail") {
    const parsed = JSON.parse(ids as string);

    // 采集源详情：ids = { source, id }
    if (parsed.source && parsed.id) {
      const { data } = await axios.get("https://tv.lxyy.club/api/proxy.php", {
        params: {
          action: "detail",
          source: parsed.source,
          id: parsed.id,
        },
      });
      const detail: any = lodash.get(data, "details[0]", {});
      const groups: {
        group?: string;
        episodes?: { name?: string; url?: string }[];
      }[] = (detail.episodes ?? []).filter(
        (group: any) => group?.episodes?.length,
      );

      // 每个 episodes 分组就是一条播放线路
      const playFrom = groups
        .map((group) => group.group || detail.source_name || detail.source)
        .join("$$$");

      // 所有剧集都包装成本地解析地址，强制走 /lxtv/parse
      const playUrl = groups
        .map((group) =>
          group
            .episodes!.map(
              (ep) =>
                `${ep.name ?? ""}$${wrapPlayUrl(
                  requestBase(req),
                  String(parsed.source),
                  String(parsed.id),
                  ep.url ?? "",
                )}`,
            )
            .join("#"),
        )
        .join("$$$");
      return res.json({
        code: 1,
        msg: "ok",
        list: [
          {
            vod_id: String(ids),
            vod_name: detail.name ?? "",
            vod_pic: detail.pic || LX_PIC,
            vod_remarks: detail.remarks ?? "",
            vod_year: String(detail.year ?? ""),
            vod_area: detail.area ?? "",
            vod_lang: detail.lang ?? "",
            vod_class: detail.type ?? "",
            vod_tag: detail.type ?? "",
            vod_actor: detail.actor ?? "",
            vod_director: detail.director ?? "",
            vod_content: detail.content ?? "",
            vod_play_from: playFrom,
            vod_play_url: playUrl,
          },
        ],
      });
    }

    // TMDB 详情：ids = { mediaType, tmdbId, ... }
    const { mediaType, tmdbId } = parsed;
    const { data: detail } = await axios({
      url: `https://tv.lxyy.club/api/tmdb.php`,
      method: "get",
      params: {
        path: `/${mediaType}/${tmdbId}`,
        api_key: "server-configured",
        language: "zh-CN",
        append_to_response:
          mediaType === "tv" ? "credits,images,season/1" : "credits,images",
        include_image_language: "zh,null,en",
        cv: version,
      },
    });
    const date = String(detail.release_date ?? detail.first_air_date ?? "");
    const year = date.slice(0, 4);
    const poster = detail.poster_path ?? detail.backdrop_path ?? "";
    const genres = (detail.genres ?? []).map((g: any) => g.name).join(",");
    const areas = [
      ...(detail.production_countries ?? []).map((c: any) => c.name),
      ...(detail.origin_country ?? []),
    ];
    const langs = (detail.spoken_languages ?? []).map((l: any) => l.name);
    const actors = (detail.credits?.cast ?? [])
      .slice(0, 12)
      .map((c: any) => c.name);
    const directors = (detail.credits?.crew ?? [])
      .filter((c: any) => c.job === "Director")
      .map((c: any) => c.name);

    // TMDB 只有元数据，用标题去采集源搜索可播放资源
    const title = String(detail.title ?? detail.name ?? "");
    let playFrom = "";
    let playUrl = "";
    // 若采集源能匹配到，优先用采集源详情，保证与搜索进入的详情页展示一致
    let sourceDetail: any = null;
    if (title) {
      try {
        const { data: searchData } = await axios.get(
          `${SITE_BASE}/api/proxy.php`,
          { params: { action: "search", wd: title, page: 1 } },
        );
        const normalized = (value: unknown) =>
          String(value ?? "")
            .replace(/[\s·:：\-—_()（）[\]【】]/g, "")
            .toLowerCase();
        const wanted = normalized(title);
        // 与搜索列表保持同样的源顺序，保证详情信息取自同一个源
        const sourceOrder: string[] =
          configData.source_order ?? Object.keys(configData.sources ?? {});
        const sourceRank = (source: string) => {
          const index = sourceOrder.indexOf(source);
          return index < 0 ? sourceOrder.length : index;
        };

        const candidates = (searchData.results ?? [])
          .filter((item: any) => item?.source && item?.id)
          .map((item: any) => ({
            item,
            score:
              (normalized(item.name) === wanted ? 100 : 0) +
              (year && String(item.year) === year ? 10 : 0),
          }))
          .filter(({ item }: { item: any }) => {
            const name = normalized(item.name);
            return (
              name === wanted || name.includes(wanted) || wanted.includes(name)
            );
          })
          .sort(
            (a: any, b: any) =>
              sourceRank(a.item.source) - sourceRank(b.item.source) ||
              b.score - a.score,
          );

        // 同一采集源只取一条最匹配的结果，尽量覆盖全部采集源
        const picked: any[] = [];
        const seen = new Set<string>();
        for (const { item } of candidates) {
          if (seen.has(item.source)) continue;
          seen.add(item.source);
          picked.push(item);
          if (picked.length >= 8) break;
        }

        const resolved = await Promise.all(
          picked.map(async (item) => {
            try {
              const { data: detailData } = await axios.get(
                `${SITE_BASE}/api/proxy.php`,
                {
                  params: {
                    action: "detail",
                    source: item.source,
                    id: item.id,
                  },
                },
              );
              return {
                item,
                detail: lodash.get(detailData, "details[0]", {}),
              };
            } catch {
              return null;
            }
          }),
        );

        // 排序后的第一条就是最匹配的采集源详情
        sourceDetail = resolved.find((entry) => entry)?.detail ?? null;

        const lines: { from: string; urls: string[] }[] = [];
        for (const entry of resolved) {
          if (!entry) continue;
          const groups = (entry.detail.episodes ?? []).filter(
            (group: any) => group?.episodes?.length,
          );
          for (const group of groups) {
            const from = [
              entry.item.source_name || entry.item.source,
              group.group,
            ]
              .filter(Boolean)
              .join("-");
            const urls = group.episodes.map((ep: any) => {
              return `${ep.name ?? ""}$${wrapPlayUrl(
                requestBase(req),
                String(entry.item.source),
                String(entry.item.id),
                String(ep.url ?? ""),
              )}`;
            });
            lines.push({ from, urls });
          }
        }

        playFrom = lines.map((line) => line.from).join("$$$");
        playUrl = lines.map((line) => line.urls.join("#")).join("$$$");
      } catch {
        // 搜索资源失败时仍返回 TMDB 元数据
      }
    }

    return res.json({
      code: 1,
      msg: "ok",
      list: [
        {
          vod_id: String(ids),
          vod_name: sourceDetail?.name || detail.title || detail.name || "",
          vod_pic:
            sourceDetail?.pic ||
            (poster ? `https://image.tmdb.org/t/p/w500${poster}` : LX_PIC),
          vod_remarks:
            sourceDetail?.remarks ||
            (detail.vote_average
              ? `评分 ${detail.vote_average}`
              : String(detail.status ?? "")),
          vod_year: String(sourceDetail?.year || year),
          vod_area: sourceDetail?.area || areas.join(" / "),
          vod_lang: sourceDetail?.lang || langs.join(" / "),
          vod_class: sourceDetail?.type || genres,
          vod_tag: sourceDetail?.type || genres,
          vod_actor: sourceDetail?.actor || actors.join(","),
          vod_director: sourceDetail?.director || directors.join(","),
          vod_content: sourceDetail?.content || String(detail.overview ?? ""),
          vod_play_from: playFrom,
          vod_play_url: playUrl,
        },
      ],
    });
  }

  // 首页：解析 HTML 得到分类，并返回每个分类下的子分类筛选项
  if (!t) {
    const { data } = await axios.get("https://tv.lxyy.club/");
    const { data: jsData } = await axios.get(
      "https://tv.lxyy.club/js/catalog-categories.js",
    );
    const catalogLists = parseCatalogLists(String(jsData));
    const lxtvClasses = parseLxtvClasses(String(data));
    return res.json({
      code: 1,
      msg: "ok",
      class: lxtvClasses,
      filters: Object.fromEntries(
        lxtvClasses.map((c) => [
          c.type_id,
          buildCatalogFilters(c.type_id, catalogLists),
        ]),
      ),
      list: [],
    });
  }

  const page = Number(pg) || 1;

  // 电影/剧集/动漫：子分类对应 TMDB discover，按选择的分组拉取真实片单
  if (["movie", "series", "anime"].includes(String(t))) {
    const { data: jsData } = await axios.get(
      `${SITE_BASE}/js/catalog-categories.js`,
    );
    const catalogLists = parseCatalogLists(String(jsData));
    const typeId = String(t);
    const catalogId = parseCatalogId(f);
    const catalog =
      catalogLists.find((item) => item.id === catalogId) ??
      catalogLists.find((item) => item.group === typeId);
    if (catalog) {
      const params: Record<string, unknown> = {
        path: `/${catalog.endpoint}`,
        api_key: "server-configured",
        language: "zh-CN",
        page,
        cv: version,
        ...catalog.params,
      };
      if (catalog.countries?.length) {
        params.with_origin_country = catalog.countries.join("|");
      }
      const { data: discover } = await axios.get(`${SITE_BASE}/api/tmdb.php`, {
        params,
      });
      const list = (discover.results ?? []).map((item: any) => ({
        vod_id: JSON.stringify({
          mediaType: catalog.mediaType,
          tmdbId: String(item.id),
        }),
        vod_name: String(item.title ?? item.name ?? ""),
        vod_pic: item.poster_path
          ? `https://image.tmdb.org/t/p/w500${item.poster_path}`
          : LX_PIC,
        vod_remarks: [
          String(item.release_date ?? item.first_air_date ?? "").slice(0, 4),
          item.vote_average ? `评分 ${item.vote_average}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
      }));
      return res.json({
        code: 1,
        msg: "ok",
        page,
        pagecount: Math.min(Number(discover.total_pages) || 1, 500),
        limit: list.length || 20,
        total: Number(discover.total_results) || list.length,
        list,
      });
    }
  }

  const limit = 10;
  // 推荐/片单：站点只有榜单聚合，直接用榜单兜底
  const { data } = await axios.get(
    `https://tv.lxyy.club/api/ranking.php?ca=${version}`,
  );

  // 榜单数据字段 -> TVBox 影片字段
  const all = (data.items ?? []).map((item: any) => ({
    vod_id: JSON.stringify({
      mediaType: item.mediaType,
      tmdbId: String(item.tmdbId),
    }),
    vod_name: String(item.title ?? ""),
    vod_pic: item.posterPath
      ? `https://image.tmdb.org/t/p/w500${item.posterPath}`
      : LX_PIC,
    vod_remarks: item.mediaType === "tv" ? "剧集" : "电影",
  }));
  const list = all.slice((page - 1) * limit, page * limit);

  return res.json({
    code: 1,
    msg: "ok",
    page,
    pagecount: Math.max(1, Math.ceil(all.length / limit)),
    limit,
    total: all.length,
    list,
  });
});

const SITE_BASE = "https://tv.lxyy.club";

/** 当前播放会话；新会话开始后，旧会话的清单/分片请求会被拒绝，保证只保留一套音画 */
let playbackSession: { key: string; id: string } | null = null;
let playbackIdSeed = 0;

/** 上次输出 H.264 的解析线路，下次优先使用，避免每次都重新探测编码 */
let preferredRouteId: string | null = null;

/** 同一剧集复用同一个会话，切换剧集才创建新会话 */
function ensurePlaybackSession(key: string): string {
  if (playbackSession && playbackSession.key === key) {
    return playbackSession.id;
  }
  const id = String(++playbackIdSeed);
  playbackSession = { key, id };
  return id;
}

interface OfficialRoute {
  id: string;
  type: string;
  player_codes?: string[];
  player_codes_enabled?: boolean;
}

/** 创建播放会话，返回后续请求要用的 Cookie */
async function createPlaybackCookie(signal?: AbortSignal): Promise<string> {
  const { headers } = await axios.post(
    `${SITE_BASE}/api/playback-session.php`,
    null,
    { signal },
  );
  const cookies: string[] = headers["set-cookie"] ?? [];
  return cookies.map((item) => String(item).split(";")[0]).join("; ");
}

/** 带会话拉取采集源详情（这样才能拿到 playback_grant） */
async function fetchSourceDetail(
  source: string,
  id: string,
  cookie: string,
  signal?: AbortSignal,
) {
  const { data } = await axios.get(`${SITE_BASE}/api/proxy.php`, {
    params: { action: "detail", source, id },
    headers: cookie ? { Cookie: cookie } : {},
    signal,
  });
  return lodash.get(data, "details[0]", {});
}

const normalizeName = (value: unknown) =>
  String(value ?? "")
    .replace(/\s+/g, "")
    .toLowerCase();

/**
 * 直链失效时（部分采集源会返回 403），到官方源里找同一集的地址。
 * 找到后可以复用官方 JSON 解析线路，避免订阅里直接播放失败。
 */
async function findOfficialEpisode(
  source: string,
  id: string,
  targetUrl: string,
  signal?: AbortSignal,
): Promise<{ source: string; id: string; url: string } | null> {
  try {
    const detail: any = await fetchSourceDetail(source, id, "", signal);
    const groups: any[] = (detail.episodes ?? []).filter(
      (group: any) => group?.episodes?.length,
    );

    let index = -1;
    let episodeName = "";
    for (const group of groups) {
      const foundIndex = group.episodes.findIndex(
        (item: any) => item.url === targetUrl,
      );
      if (foundIndex >= 0) {
        index = foundIndex;
        episodeName = group.episodes[foundIndex].name ?? "";
        break;
      }
    }

    const title = String(detail.name ?? "");
    if (!title) return null;

    const { data } = await axios.get(`${SITE_BASE}/api/proxy.php`, {
      params: { action: "search", wd: title, page: 1 },
      signal,
    });
    const wanted = normalizeName(title);
    const pick = (data.results ?? []).find(
      (item: any) =>
        item.source === "qilin" && normalizeName(item.name) === wanted,
    );
    if (!pick) return null;

    const official: any = await fetchSourceDetail(
      "qilin",
      String(pick.id),
      "",
      signal,
    );
    const officialGroups: any[] = (official.episodes ?? [])
      .filter((group: any) => group?.episodes?.length)
      // qq 分组才走得到可用的 JSON 解析线路，优先匹配它
      .sort(
        (a: any, b: any) =>
          (a.group === "qq" ? 0 : 1) - (b.group === "qq" ? 0 : 1),
      );

    // 优先按剧集名匹配，其次按序号
    const wantedEpisode = normalizeName(episodeName);
    if (wantedEpisode) {
      for (const group of officialGroups) {
        const found = group.episodes.find(
          (item: any) => normalizeName(item.name) === wantedEpisode,
        );
        if (found) {
          return { source: "qilin", id: String(pick.id), url: found.url };
        }
      }
    }
    if (index >= 0) {
      const flat = officialGroups.flatMap((group: any) => group.episodes ?? []);
      if (flat[index]) {
        return { source: "qilin", id: String(pick.id), url: flat[index].url };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 获取站点的 JSON 解析线路 */
async function fetchJsonRoutes(signal?: AbortSignal): Promise<OfficialRoute[]> {
  const { data } = await axios.get(`${SITE_BASE}/api/proxy.php`, {
    params: { action: "config", cv: version },
    signal,
  });
  return (data.official_routes ?? []).filter(
    (route: any) => route.type === "json" && route.id,
  );
}

/** 打开 json-player 页，取出 data-authorization */
async function fetchAuthorization(
  route: string,
  url: string,
  source: string,
  grant: string,
  cookie: string,
  signal?: AbortSignal,
): Promise<string> {
  const { data } = await axios.get(`${SITE_BASE}/json-player.php`, {
    params: { route, url, source, grant },
    headers: { Cookie: cookie },
    signal,
  });
  const $ = cheerio.load(String(data));
  const authorization = $("#player").attr("data-authorization") ?? "";
  const error = $("#player").attr("data-authorization-error") ?? "";
  if (!authorization || error) {
    throw new Error(error || "未获取到播放授权");
  }
  return authorization;
}

/** 用 authorization 换取真实播放地址 */
async function resolvePlayUrl(
  route: string,
  url: string,
  source: string,
  authorization: string,
  cookie: string,
  signal?: AbortSignal,
): Promise<string> {
  const { data } = await axios.post(
    `${SITE_BASE}/api/json-parse.php`,
    { route, url, source, authorization },
    {
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      signal,
    },
  );
  if (!data?.success || !data.url) {
    throw new Error(data?.message || "解析播放地址失败");
  }
  return String(data.url);
}

interface RouteProbeResult {
  route: OfficialRoute;
  playUrl: string;
  text: string | null;
  codec: "H264" | "H265" | "unknown" | "direct";
}

/**
 * 记录每条解析线路在某个站点下返回的编码。
 * qq 的洛雪4K 线路固定是 H.265，缓存后可直接跳过，避免每集都重新探测。
 */
const routeCodecCache = new Map<
  string,
  { codec: "H264" | "H265"; at: number }
>();
const ROUTE_CODEC_TTL = 10 * 60 * 1000;

interface InspectedManifest {
  text: string;
  url: string;
  codec: "H264" | "H265" | "unknown";
}

/**
 * 检查清单编码：多码率 master 会逐个分支检测，优先返回非 H.265 的分支。
 * 这样无论播放器怎么自适应，都不会选到 H.265 分支导致只有声音没画面。
 */
async function inspectManifest(
  manifestUrl: string,
  text: string,
  signal?: AbortSignal,
  depth = 0,
): Promise<InspectedManifest> {
  if (depth > 1) return { text, url: manifestUrl, codec: "unknown" };

  // 收集 master 里的所有分支地址（#EXT-X-STREAM-INF 下一行）
  const lines = text.split(/\r?\n/);
  const variants: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const uri = lines
      .slice(i + 1)
      .find((line) => line.trim() && !line.startsWith("#"));
    if (uri) variants.push(uri.trim());
  }

  if (variants.length) {
    let hevc: InspectedManifest | null = null;
    for (const variant of variants) {
      let variantUrl: string;
      try {
        variantUrl = new URL(variant, manifestUrl).href;
      } catch {
        continue;
      }
      const sub = await fetchManifestText(variantUrl, signal);
      if (!sub) continue;
      const inspected = await inspectManifest(
        variantUrl,
        sub,
        signal,
        depth + 1,
      );
      if (inspected.codec !== "H265") return inspected;
      if (!hevc) hevc = inspected;
    }
    return hevc ?? { text, url: manifestUrl, codec: "unknown" };
  }

  const codec = await detectCodec(manifestUrl, text, signal);
  return { text, url: manifestUrl, codec };
}

/** 探测单条 JSON 解析线路，返回真实清单与视频编码 */
async function probeRoute(
  route: OfficialRoute,
  target: string,
  source: string,
  grant: string,
  cookie: string,
  signal?: AbortSignal,
  knownCodec?: "H264" | "H265",
): Promise<RouteProbeResult> {
  const authorization = await fetchAuthorization(
    route.id,
    target,
    source,
    grant,
    cookie,
    signal,
  );
  const playUrl = await resolvePlayUrl(
    route.id,
    target,
    source,
    authorization,
    cookie,
    signal,
  );
  if (!/\.m3u8(\?|$)/i.test(playUrl)) {
    return { route, playUrl, text: null, codec: "direct" };
  }
  const text = await fetchManifestText(playUrl, signal);
  if (!text) throw new Error("获取播放清单失败");
  // 已知编码时跳过下载分片探测，直接按缓存返回，显著降低翻集延迟
  if (knownCodec) {
    return { route, playUrl, text, codec: knownCodec };
  }
  const inspected = await inspectManifest(playUrl, text, signal);
  return {
    route,
    playUrl: inspected.url,
    text: inspected.text,
    codec: inspected.codec,
  };
}

/** 媒体代理地址：清单和分片都通过本地会话代理，旧会话会失效 */
function proxiedMediaUrl(base: string, sessionId: string, url: string): string {
  return (
    `${base}/lxtv/media?sid=` +
    `${encodeURIComponent(sessionId)}&u=${encodeURIComponent(url)}`
  );
}

/** 把 m3u8 里的清单/分片地址全部改写成本地会话代理地址 */
function rewriteManifestForSession(
  text: string,
  manifestUrl: string,
  sessionId: string,
  base: string,
): string {
  const manifestBase = new URL(manifestUrl);
  const toProxy = (value: string) => {
    let absolute = value;
    try {
      absolute = new URL(value, manifestBase).href;
    } catch {
      // 保持原值
    }
    return proxiedMediaUrl(base, sessionId, absolute);
  };

  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // 重写 #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 等标签里的 URI="..."
        return line.replace(/URI="([^"]+)"/g, (_, uri: string) => {
          return `URI="${toProxy(uri)}"`;
        });
      }
      // 重写分片或子清单地址
      return toProxy(trimmed);
    })
    .join("\n");
}

/** 拉取 m3u8 文本 */
async function fetchManifestText(
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { data } = await axios.get<string>(manifestUrl, {
      responseType: "text",
      timeout: 15000,
      signal,
      headers: {
        "User-Agent": "okhttp/3.12.1",
        Accept: "application/vnd.apple.mpegurl,*/*",
      },
    });
    const text = String(data ?? "");
    return text.startsWith("#EXTM3U") ? text : null;
  } catch {
    return null;
  }
}

/** 按当前播放会话改写清单并返回 */
function sendManifestText(
  res: Response,
  text: string,
  manifestUrl: string,
  sessionKey: string,
  base: string,
): void {
  const sessionId = ensurePlaybackSession(sessionKey);
  res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.send(rewriteManifestForSession(text, manifestUrl, sessionId, base));
}

/**
 * 从 TS/裸流里判断视频编码。
 * - 兼容 3 字节（00 00 01）与 4 字节（00 00 00 01）起始码；
 * - TS 先去掉 188 字节包头再拼接，避免起始码跨包被漏检（如 ik 源）。
 */
function detectCodecFromBuffer(buf: Buffer): "H264" | "H265" | "unknown" {
  let data = buf;
  if (buf.length > 376 && buf[0] === 0x47 && buf[188] === 0x47) {
    const payload = Buffer.allocUnsafe(buf.length);
    let offset = 0;
    for (let i = 0; i + 188 <= buf.length; i += 188) {
      const packet = buf.subarray(i, i + 188);
      if (packet[0] !== 0x47) continue;
      const pid = ((packet[1] & 0x1f) << 8) | packet[2];
      if (pid === 0x1fff) continue;
      const afc = (packet[3] >> 4) & 0x3;
      let start = 4;
      if (afc & 0x2) start += 1 + packet[4];
      if ((afc & 0x1) === 0 || start >= 188) continue;
      offset += packet.copy(payload, offset, start);
    }
    data = payload.subarray(0, offset);
  }
  // 3 字节起始码 + NAL：H.265 VPS=0x40 0x01；H.264 SPS=0x67（4 字节起始码内含该子串）
  if (data.includes(Buffer.from("0000014001", "hex"))) return "H265";
  if (data.includes(Buffer.from("00000167", "hex"))) return "H264";
  return "unknown";
}

/**
 * 探测 m3u8 首个分片的视频编码。
 * 部分设备的播放器解不了 H.265，会表现为只有声音没画面。
 */
async function detectCodec(
  manifestUrl: string,
  text: string,
  signal?: AbortSignal,
  depth = 0,
): Promise<"H264" | "H265" | "unknown"> {
  if (depth > 2) return "unknown";
  const base = new URL(manifestUrl);
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#"));
  if (!first) return "unknown";

  let segmentUrl: string;
  try {
    segmentUrl = new URL(first, base).href;
  } catch {
    return "unknown";
  }

  // master 清单：继续取下一层
  if (/\.m3u8(\?|$)/i.test(segmentUrl)) {
    const sub = await fetchManifestText(segmentUrl, signal);
    return sub ? detectCodec(segmentUrl, sub, signal, depth + 1) : "unknown";
  }

  try {
    const { data } = await axios.get<ArrayBuffer>(segmentUrl, {
      responseType: "arraybuffer",
      timeout: 15000,
      signal,
      headers: {
        // 只需分片开头即可看到 SPS/VPS，读取过多会拖慢首帧
        Range: "bytes=0-65535",
        "User-Agent": "okhttp/3.12.1",
      },
      validateStatus: () => true,
    });
    return detectCodecFromBuffer(Buffer.from(data));
  } catch {
    return "unknown";
  }
}

/** 本地媒体代理：只服务当前播放会话，支持 Range 拖动 */
app.get("/lxtv/media", async (req: Request, res: Response) => {
  const sid = String(req.query.sid ?? "");
  const target = String(req.query.u ?? "");
  if (!playbackSession || sid !== playbackSession.id) {
    return res.status(403).end();
  }
  if (!target) {
    return res.status(400).end();
  }

  try {
    const range = req.headers.range;
    const upstream = await axios.get(target, {
      responseType: "stream",
      timeout: 20000,
      decompress: false,
      validateStatus: () => true,
      headers: {
        "User-Agent": "okhttp/3.12.1",
        ...(range ? { Range: range } : {}),
      },
    });

    const type = String(upstream.headers["content-type"] ?? "");
    if (/mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(target)) {
      const chunks: Buffer[] = [];
      for await (const chunk of upstream.data) {
        chunks.push(Buffer.from(chunk));
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.startsWith("#EXTM3U")) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.send(
          rewriteManifestForSession(text, target, sid, requestBase(req)),
        );
      }
    }

    res.status(upstream.status);
    for (const key of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "last-modified",
      "etag",
    ]) {
      const value = upstream.headers[key];
      if (value) res.setHeader(key, String(value));
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    upstream.data.pipe(res);
  } catch {
    res.status(502).end();
  }
});

type JsonPlaybackOutcome =
  | { kind: "manifest"; text: string; url: string }
  | { kind: "redirect"; wrap: true; source: string; id: string; url: string }
  | { kind: "redirect"; wrap: false; url: string };

/** 同一集的并发请求复用同一次解析，避免 WebView + 播放器重复打站点触发限流 */
const inflightParse = new Map<string, Promise<JsonPlaybackOutcome>>();

/**
 * 解析非直链地址（qq/官方平台页面等）：
 * 1. 建会话拿 Cookie，再拉详情拿当前剧集的 playback_grant；
 * 2. 顺序尝试 JSON 解析线路，优先已知能出 H.264 的线路；
 * 3. 全部失败时换官方源同一集。
 */
async function resolveJsonPlayback(
  source: string,
  id: string,
  target: string,
): Promise<JsonPlaybackOutcome> {
  const O = (
    source: string,
    id: string,
    url: string,
  ): JsonPlaybackOutcome => ({ kind: "redirect", wrap: true, source, id, url });

  const officialFallback = async (): Promise<JsonPlaybackOutcome | null> => {
    const official = await findOfficialEpisode(source, id, target);
    if (!official) return null;
    if (
      official.source === source &&
      official.id === id &&
      official.url === target
    ) {
      return null;
    }
    return O(official.source, official.id, official.url);
  };

  // 1. 建会话，拿 Cookie
  const cookie = await createPlaybackCookie();
  if (!cookie) throw new Error("获取播放会话失败");

  // 2. 拉详情，找到当前剧集的 playback_grant
  const detail: any = await fetchSourceDetail(source, id, cookie);
  const episodes = (detail.episodes ?? []).flatMap(
    (group: any) => group.episodes ?? [],
  );
  const grant =
    episodes.find((item: any) => item.url === target)?.playback_grant ?? "";
  if (!grant) throw new Error("未找到该剧集的播放授权");

  const host = (() => {
    try {
      return new URL(target).host;
    } catch {
      return "";
    }
  })();

  // jimaoys 播放页站点无法用站内 JSON 线路解析，直接换官方源，避免无谓请求触发限流
  if (/jimaoys/i.test(host)) {
    const fallback = await officialFallback();
    if (fallback) return fallback;
    throw new Error("该线路暂不可用");
  }

  // 3. 顺序尝试解析线路，优先已知能出 H.264 的线路。
  //    站点对解析有频率限制（短时间打太多会提示“解析请求较多”），
  //    所以不能并行打满所有线路，正常一集只发 1 次解析请求。
  const routes = await fetchJsonRoutes();
  const cacheKeyOf = (route: OfficialRoute) => `${route.id}|${host}`;
  const cachedCodec = (route: OfficialRoute) => {
    const entry = routeCodecCache.get(cacheKeyOf(route));
    return entry && Date.now() - entry.at < ROUTE_CODEC_TTL
      ? entry.codec
      : null;
  };
  // 实测 qq：蓝光/洛雪备用/789/麒麟 是 H.264，4K 线路（洛雪4K/无名4K）是 H.265
  const H264_ROUTE_ORDER = [
    "official_mx9d9te9",
    "official_muh2fkp2",
    "official_mwieue15",
    "official_mv83mv2y",
  ];
  const H265_ROUTES = ["official_musbpyqz", "official_mx0bc9vn"];
  const routeRank = (route: OfficialRoute) => {
    const cached = cachedCodec(route);
    if (cached === "H264") return -20;
    if (cached === "H265") return 90;
    if (route.id === preferredRouteId) return -10;
    const h264Index = H264_ROUTE_ORDER.indexOf(route.id);
    if (h264Index >= 0) return h264Index;
    if (route.id === "official_musbpyqz") return 40;
    if (route.id === "official_mx0bc9vn") return 50;
    return 10;
  };
  routes.sort((a, b) => routeRank(a) - routeRank(b));

  let lastError = "解析播放地址失败";
  let hevcCandidate: RouteProbeResult | null = null;

  for (const route of routes) {
    const attempt = () =>
      probeRoute(
        route,
        target,
        source,
        grant,
        cookie,
        undefined,
        cachedCodec(route) ?? undefined,
      );
    try {
      const result = await attempt();
      if (result.codec === "direct") {
        return { kind: "redirect", wrap: false, url: result.playUrl };
      }
      if (result.codec === "H265") {
        routeCodecCache.set(cacheKeyOf(route), { codec: "H265", at: Date.now() });
        if (!hevcCandidate) hevcCandidate = result;
        continue;
      }
      // H.264（或加密/无法识别编码但可播放）直接返回
      routeCodecCache.set(cacheKeyOf(route), { codec: "H264", at: Date.now() });
      preferredRouteId = route.id;
      console.info(
        chalk.cyan("[stream]"),
        route.id,
        host,
        result.codec,
      );
      return { kind: "manifest", text: result.text!, url: result.playUrl };
    } catch (error) {
      lastError = (error as Error).message;
      // 命中站点频率限制时稍等后重试一次，避免直接失败
      if (!H265_ROUTES.includes(route.id) && /解析请求较多/.test(lastError)) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        try {
          const retry = await attempt();
          if (retry.codec === "H264" || retry.codec === "unknown") {
            routeCodecCache.set(cacheKeyOf(route), {
              codec: "H264",
              at: Date.now(),
            });
            preferredRouteId = route.id;
            return { kind: "manifest", text: retry.text!, url: retry.playUrl };
          }
          if (retry.codec === "H265" && !hevcCandidate) {
            hevcCandidate = retry;
          }
        } catch (retryError) {
          lastError = (retryError as Error).message;
        }
      }
    }
  }

  // 没有 H.264 线路时，优先尝试换官方源同一集（换源后可能就有 H.264）
  const fallback = await officialFallback();
  if (fallback) return fallback;

  // 所有线路都是 H.265，只能返回其中一个（设备支持 HEVC 时仍可播放）
  if (hevcCandidate) {
    console.info(
      chalk.cyan("[stream]"),
      hevcCandidate.route.id,
      host,
      "H265(仅剩H265)",
    );
    return {
      kind: "manifest",
      text: hevcCandidate.text!,
      url: hevcCandidate.playUrl,
    };
  }
  throw new Error(lastError);
}

app.get(
  ["/lxtv/parse", "/lxtv/parse.m3u8"],
  async (req: Request, res: Response) => {
    // 兼容两种入参：
    // 1. 详情包装地址：/lxtv/parse.m3u8?source=&id=&url=
    // 2. TVBox 拼接：/lxtv/parse?url=<包装地址>
    let source = String(req.query.source ?? "");
    let id = String(req.query.id ?? "");
    let target = String(req.query.u ?? req.query.url ?? "");

    const marker = ["/lxtv/parse.m3u8?url=", "/lxtv/parse?url="].find((item) =>
      req.originalUrl.includes(item),
    );
    const pos = marker ? req.originalUrl.indexOf(marker) : -1;
    if (marker && pos >= 0) {
      try {
        const wrapper = new URL(req.originalUrl.slice(pos + marker.length));
        if (
          wrapper.pathname === "/lxtv/parse" ||
          wrapper.pathname === "/lxtv/parse.m3u8"
        ) {
          source = wrapper.searchParams.get("source") ?? "";
          id = wrapper.searchParams.get("id") ?? "";
          target =
            wrapper.searchParams.get("u") ??
            wrapper.searchParams.get("url") ??
            "";
        } else {
          target = wrapper.href;
        }
      } catch {
        // 解析失败时沿用上面的 query 参数
      }
    }

    if (!target) {
      return res.status(400).send("缺少播放地址");
    }

    // 播放器探测请求，直接返回清单类型，避免重复走解析
    if (req.method === "HEAD") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res.status(200).end();
    }

    const base = requestBase(req);

    // qq 官方地址只有 qilin 这个源能拿到 H.264 解析授权；
    // 其它源（如官方源 fy）直接解析时 H.264 线路一律提示“缺少播放授权”，
    // 最终只能落到 H.265，表现为只有声音没画面。这里统一映射到 qilin 的同一集。
    if (
      /^https?:\/\/[^/]*qq\.com\//i.test(target) &&
      source &&
      source !== "qilin"
    ) {
      const official = await findOfficialEpisode(source, id, target);
      if (official && official.source === "qilin") {
        source = official.source;
        id = official.id;
        target = official.url;
      }
    }

    const targetKey = `${source}|${id}|${target}`;

    // 直链：m3u8 返回重写后的清单，其它格式直接跳转
    if (/\.(m3u8|mp4|flv|avi|mkv|rm|wmv|mpg)(\?.*)?$/i.test(target)) {
      if (/\.m3u8(\?|$)/i.test(target)) {
        const text = await fetchManifestText(target);
        if (text) {
          // 直链同样校验编码：只有 H.265 分支时换官方源，避免只有声音没画面
          const inspected = await inspectManifest(target, text);
          console.info(
            chalk.cyan("[stream]"),
            "direct",
            (() => {
              try {
                return new URL(inspected.url).host;
              } catch {
                return target.slice(0, 40);
              }
            })(),
            inspected.codec,
          );
          if (inspected.codec === "H265" && source && id) {
            const official = await findOfficialEpisode(source, id, target);
            if (
              official &&
              !(
                official.source === source &&
                official.id === id &&
                official.url === target
              )
            ) {
              return res.redirect(
                wrapPlayUrl(base, official.source, official.id, official.url),
              );
            }
          }
          sendManifestText(
            res,
            inspected.text,
            inspected.url,
            targetKey,
            base,
          );
          return;
        }
        // 直链清单失效（例如自营源返回 403）时，换成官方源的同一集再解析
        if (source && id) {
          const official = await findOfficialEpisode(source, id, target);
          if (
            official &&
            !(
              official.source === source &&
              official.id === id &&
              official.url === target
            )
          ) {
            return res.redirect(
              wrapPlayUrl(base, official.source, official.id, official.url),
            );
          }
        }
        return res.redirect(target);
      }
      // 非 m3u8 直链直接跳转
      return res.redirect(target);
    }
    if (!source || !id) {
      return res.redirect(target);
    }

    // 同一集的重复请求（WebView 预加载 + 播放器）复用同一次解析，避免重复打站点触发限流
    let pending = inflightParse.get(targetKey);
    if (!pending) {
      const task = resolveJsonPlayback(source, id, target);
      pending = task;
      inflightParse.set(targetKey, task);
      const cleanup = () => {
        if (inflightParse.get(targetKey) === task) {
          inflightParse.delete(targetKey);
        }
      };
      task.then(cleanup, cleanup);
    }

    try {
      const outcome = await pending;
      if (outcome.kind === "manifest") {
        sendManifestText(res, outcome.text, outcome.url, targetKey, base);
        return;
      }
      if (outcome.wrap) {
        return res.redirect(
          wrapPlayUrl(base, outcome.source, outcome.id, outcome.url),
        );
      }
      return res.redirect(outcome.url);
    } catch (error) {
      return res.status(502).send((error as Error).message);
    }
  },
);

app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});
