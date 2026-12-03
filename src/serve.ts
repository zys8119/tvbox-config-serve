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
app.get("/", (req: Request, res: Response) => {
  return res.json(fs.readJsonSync(import.meta.dirname + "/tvbox.json"));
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
  const { t, pg, f, ids } = req.query;

  // 详情：ac=detail&ids=<vod_id>
  if (ids) {
    const vod = lxtvVideos.find((v) => v.vod_id === String(ids));
    if (!vod) {
      return res.json({ code: 0, msg: "not found", list: [] });
    }
    return res.json({
      code: 1,
      msg: "ok",
      list: [
        {
          vod_id: vod.vod_id,
          vod_name: vod.vod_name,
          vod_pic: vod.vod_pic,
          vod_remarks: vod.vod_remarks,
          vod_year: vod.year,
          vod_area: vod.area,
          vod_class: vod.class,
          vod_play_from: vod.vod_play_from,
          vod_play_url: vod.vod_play_url,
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
    vod_id: String(item.tmdbId),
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

app.get("/lxtv/parse", async (req: Request, res: Response) => {});

app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});
