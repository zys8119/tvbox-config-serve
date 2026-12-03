import axios from "axios";
import * as cheerio from "cheerio";
import express, { Request, Response, NextFunction } from "express";
import fs from "fs-extra";
import chalk from "chalk";
import lodash from "lodash";
import * as vm from "node:vm";

await Promise.resolve();
const app = express();
const port = 3333;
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
app.get("/", async (req: Request, res: Response) => {
  const { data: configData } = await axios.get(
    "https://tv.lxyy.club/api/proxy.php",
    { params: { action: "config", cv: version } },
  );
  const json = fs.readJsonSync(import.meta.dirname + "/tvbox.json");
  // json.parses = configData.official_routes.map((e: any) => ({
  //   name: e.name,
  //   type: 1,
  //   url: e.api,
  //   flag: ["qq"],
  // }));
  return res.json(json);
});
const res = await axios.get("https://tv.lxyy.club/api/public-cache.php");
const { version } = res.data;

const LX_PIC =
  "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024";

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
      const playUrl = groups
        .map((group) =>
          group
            .episodes!.map((ep) => `${ep.name ?? ""}$${ep.url ?? ""}`)
            .join("#"),
        )
        .join("$$$");
      // console.log(playUrl, configData.official_routes);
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

    return res.json({
      code: 1,
      msg: "ok",
      list: [
        {
          vod_id: String(ids),
          vod_name: detail.title ?? detail.name ?? "",
          vod_pic: poster ? `https://image.tmdb.org/t/p/w500${poster}` : LX_PIC,
          vod_remarks: detail.vote_average
            ? `评分 ${detail.vote_average}`
            : String(detail.status ?? ""),
          vod_year: date.slice(0, 4),
          vod_area: areas.join(" / "),
          vod_lang: langs.join(" / "),
          vod_class: genres,
          vod_tag: genres,
          vod_actor: actors.join(","),
          vod_director: directors.join(","),
          vod_content: String(detail.overview ?? ""),
          vod_play_from: "",
          vod_play_url: "",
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
  const limit = 10;
  const { data } = await axios.get(
    `https://tv.lxyy.club/api/ranking.php?ca=${version}`,
  );

  // 榜单数据字段 -> TVBox 影片字段
  const all = (data.items ?? []).map((item: any) => ({
    vod_id: String(JSON.stringify(item)),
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

app.get("/lxtv/parse", async (req: Request, res: Response) => {
  return res.redirect(
    "https://tv.lxyy.club/json-player.php?route=official_musbpyqz&url=https%3A%2F%2Fv.qq.com%2Fx%2Fcover%2Fmzc002004cljbwx%2Fd4100ddl7f3.html&source=qilin&grant=1796301971.cXE.e77a1cc7c754045776a477e7c67588d8927c1fb367dc32ce2eefd3ea4898a968",
  );
});

app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});
