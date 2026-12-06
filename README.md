# roster-api

消防志愿队排班后端，负责把 Cheese 课表 API 代理给小程序。

## 环境变量

在云托管服务里配置：

```text
CHEESE_API_KEY=新的 chk_... Key
PORT=8080
```

**不要把 Key 写进代码，也不要返回给小程序。**

## 接口

```text
GET  /health
GET  /api/timetable/class?name=信安2601班
GET  /api/timetable/classes
POST /api/timetable/sync   { "classes": ["信安2601", "机制2604"] }
POST /api/count            兼容原模板测试
```

`/api/timetable/sync` 返回：

```json
{
  "ok": true,
  "classes": {
    "信安2601": {
      "class": "信安2601",
      "courses": [ ... Cheese 原始课程 ... ]
    }
  },
  "errors": []
}
```

## 部署

1. 把本目录推到 Git 仓库；
2. 云托管 → `express-sr3x` → 新建版本；
3. 构建目录选本目录，Dockerfile 路径 `Dockerfile`；
4. 端口 `8080`；
5. 配置 `CHEESE_API_KEY`；
6. 部署后访问：

```text
https://你的公网地址/health
https://你的公网地址/api/timetable/class?name=信安2601班
```

看到 JSON 就说明真实课表通了。

## 本地测试

```bash
npm install
set CHEESE_API_KEY=chk_xxx
npm start
```

然后访问：

```text
http://localhost:8080/health
```
