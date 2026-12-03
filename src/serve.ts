import axios from "axios";
import * as cheerio from "cheerio";
import express, { Request, Response, NextFunction } from "express";
import fs from "fs-extra";
import chalk from "chalk";
import lodash from "lodash";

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

// 子分类筛选项：key 会出现在分类请求返回的 filters 中，客户端选择后通过 f 参数回传
const lxtvFilters = [
  {
    key: "class",
    name: "剧情",
    value: [
      { n: "全部", v: "" },
      { n: "动作", v: "动作" },
      { n: "喜剧", v: "喜剧" },
      { n: "爱情", v: "爱情" },
    ],
  },
  {
    key: "area",
    name: "地区",
    value: [
      { n: "全部", v: "" },
      { n: "大陆", v: "大陆" },
      { n: "美国", v: "美国" },
      { n: "韩国", v: "韩国" },
    ],
  },
  {
    key: "year",
    name: "年份",
    value: [
      { n: "全部", v: "" },
      { n: "2026", v: "2026" },
      { n: "2025", v: "2025" },
      { n: "2024", v: "2024" },
    ],
  },
];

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

const lxtvVideos: LxVod[] = [
  {
    vod_id: "1",
    vod_name: "示例动作电影",
    vod_pic: LX_PIC,
    vod_remarks: "更新至HD",
    type_id: "1",
    class: "动作",
    area: "大陆",
    year: "2026",
    vod_play_from: "默认线路",
    vod_play_url: "正片$https://example.com/movie/1.m3u8",
  },
  {
    vod_id: "2",
    vod_name: "示例喜剧电影",
    vod_pic: LX_PIC,
    vod_remarks: "HD国语",
    type_id: "1",
    class: "喜剧",
    area: "美国",
    year: "2025",
    vod_play_from: "默认线路",
    vod_play_url: "正片$https://example.com/movie/2.m3u8",
  },
  {
    vod_id: "3",
    vod_name: "示例爱情电视剧",
    vod_pic: LX_PIC,
    vod_remarks: "更新至08集",
    type_id: "2",
    class: "爱情",
    area: "韩国",
    year: "2026",
    vod_play_from: "默认线路",
    vod_play_url:
      "第1集$https://example.com/tv/3-1.m3u8#第2集$https://example.com/tv/3-2.m3u8",
  },
  {
    vod_id: "4",
    vod_name: "示例动作电视剧",
    vod_pic: LX_PIC,
    vod_remarks: "全24集",
    type_id: "2",
    class: "动作",
    area: "大陆",
    year: "2024",
    vod_play_from: "默认线路",
    vod_play_url: "第1集$https://example.com/tv/4-1.m3u8",
  },
  {
    vod_id: "5",
    vod_name: "示例综艺",
    vod_pic: LX_PIC,
    vod_remarks: "更新至第3期",
    type_id: "3",
    class: "喜剧",
    area: "大陆",
    year: "2026",
    vod_play_from: "默认线路",
    vod_play_url: "第1期$https://example.com/show/5-1.m3u8",
  },
  {
    vod_id: "6",
    vod_name: "示例动漫",
    vod_pic: LX_PIC,
    vod_remarks: "更新至12话",
    type_id: "4",
    class: "动作",
    area: "韩国",
    year: "2025",
    vod_play_from: "默认线路",
    vod_play_url: "第1话$https://example.com/anime/6-1.m3u8",
  },
];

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
    const lxtvClasses = parseLxtvClasses(String(data));
    return res.json({
      code: 1,
      msg: "ok",
      class: lxtvClasses,
      filters: Object.fromEntries(
        lxtvClasses.map((c) => [c.type_id, lxtvFilters]),
      ),
      list: [],
    });
  }

  // 分类影片：t=分类id，f=子分类筛选（JSON），pg=页码
  let selected: Record<string, string> = {};
  try {
    selected = f ? JSON.parse(String(f)) : {};
  } catch {
    selected = {};
  }

  const page = Number(pg) || 1;
  const limit = 10;
  const filtered = lxtvVideos
    .filter((v) => v.type_id === String(t))
    .filter((v) =>
      Object.entries(selected).every(
        ([key, value]) => !value || v[key as keyof LxVod] === value,
      ),
    );
  const list = filtered.slice((page - 1) * limit, page * limit).map((v) => ({
    vod_id: v.vod_id,
    vod_name: v.vod_name,
    vod_pic: v.vod_pic,
    vod_remarks: v.vod_remarks,
  }));

  return res.json({
    code: 1,
    msg: "ok",
    page,
    pagecount: Math.max(1, Math.ceil(filtered.length / limit)),
    limit,
    total: filtered.length,
    list,
  });
});

app.get("/lxtv/parse", async (req: Request, res: Response) => {});

app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});
