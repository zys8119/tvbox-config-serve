import express, { Request, Response, NextFunction } from "express";
import fs from "fs-extra";
import chalk from "chalk";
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
  const { wd, ac, ids } = req.query;
  if (wd && ac === "detail") {
    return res.json({
      code: 1,
      msg: "ok",
      page: 1,
      pagecount: 1,
      limit: 20,
      total: 1,
      list: [
        {
          vod_id: "1",
          vod_name: `搜索：${wd}`,
          vod_pic:
            "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024",
          vod_remarks: "Node测试",
        },
        {
          vod_id: "2",
          vod_name: `搜索：${wd}`,
          vod_pic:
            "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024",
          vod_remarks: "Node测试2",
        },
      ],
    });
  }
  if (ac == "detail" && ids) {
    return res.json({
      code: 1,
      msg: "ok",
      page: 1,
      pagecount: 1,
      limit: 20,
      total: 1,
      list: [
        // {
        //   vod_id: "1",
        //   vod_name: "测试电影",
        //   vod_pic:
        //     "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024",
        //   vod_remarks: "测试",
        //   vod_year: "2026",
        //   vod_area: "中国",
        //   vod_lang: "国语",
        //   vod_actor: "测试演员",
        //   vod_director: "测试导演",
        //   vod_content: "这是一个 TVBox Node API 测试影片",
        //   // 播放地址
        //   vod_play_from: "默认线路",
        //   // 格式：
        //   // 第1集$播放地址#第2集$播放地址
        //   vod_play_url:
        //     "第1集$https://example.com/video/1.m3u8#第2集$https://example.com/video/2.m3u8",
        // },
        {
          vod_id: "1",
          vod_name: "测试电影",
          vod_play_from: "线路A$$$线路B",
          vod_play_url:
            "第1集$https://a.com/1.m3u8#第2集$https://a.com/2.m3u8#第3集$https://a.com/3.m3u8$$$第1集$https://b.com/1.m3u8#第2集$https://b.com/2.m3u8#第3集$https://b.com/3.m3u8",
        },
      ],
    });
  }
  return res.json(fs.readJsonSync(import.meta.dirname + "/tvbox.json"));
});
app.get("/vod", (req: Request, res: Response) => {
  res.json({
    code: 200,
    msg: "success",
    data: {
      list: [
        {
          id: 1,
          name: "我的影视",
          cover: "https://example.com/cover.jpg",
          url: "https://example.com/play.mp4",
        },
      ],
    },
  });
});
app.get("/lxtv/api", async (req: Request, res: Response) => {
  const { t, pg, f } = req.query;
  // 子分类配置：filters 按 type_id 区分，key 为参数名，value 为可选项
  const subFilters = [
    {
      key: "class",
      name: "剧情",
      value: [{ n: "喜剧", v: "喜剧" }],
    },
    {
      key: "area",
      name: "地区",
      value: [
        { n: "全部", v: "" },
        { n: "大陆", v: "大陆" },
        { n: "香港", v: "香港" },
        { n: "台湾", v: "台湾" },
        { n: "美国", v: "美国" },
        { n: "韩国", v: "韩国" },
        { n: "日本", v: "日本" },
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
        { n: "2023", v: "2023" },
      ],
    },
    {
      key: "sort",
      name: "排序",
      value: [
        { n: "最新", v: "time" },
        { n: "最热", v: "hot" },
        { n: "评分", v: "score" },
      ],
    },
  ];
  if (t) {
    // 带上子分类参数后的列表，f 形如 {"class":"喜剧","area":"大陆","year":"2024"}
    let selected: Record<string, string> = {};
    try {
      selected = f ? JSON.parse(String(f)) : {};
    } catch {
      selected = {};
    }
    const desc = Object.entries(selected)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    return res.json({
      code: 1,
      msg: "ok",
      page: Number(pg) || 1,
      pagecount: 1,
      limit: 20,
      total: 1,
      list: [
        {
          vod_id: "1",
          vod_name: `分类：${t}${desc ? `（${desc}）` : ""} 第${Number(pg) || 1}页`,
          vod_pic:
            "https://gips0.baidu.com/it/u=1690853528,2506870245&fm=3028&app=3028&f=JPEG&fmt=auto?w=1024&h=1024",
          vod_remarks: "更新至03集",
        },
      ],
    });
  }
  res.json({
    code: 1,
    msg: "ok",
    class: [
      { type_id: "1", type_name: "电影" },
      { type_id: "2", type_name: "电视剧" },
      { type_id: "3", type_name: "综艺" },
      { type_id: "4", type_name: "动漫" },
    ],
    filters: {
      "1": subFilters,
      "2": subFilters,
      "3": subFilters,
      "4": subFilters,
    },
    list: [],
  });
});
app.listen(port, () => {
  console.log(`Example app listening at http://localhost:${port}`);
});
