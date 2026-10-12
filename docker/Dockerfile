# EchoAnswer — 零依赖 Node.js 服务（Node 24 内置 node:sqlite）
FROM node:24-alpine

ENV NODE_ENV=production
# P8.113：容器默认 UTC——匿名开放时段/安全监控/仪表盘按「本地时间」判定，UTC 容器会把
# 配置的北京时间窗口整体判错（22:10 CST = 14:10 UTC → 18:00–23:30 窗口被判未开放）。
# Node 24 自带 full-ICU 时区数据，TZ 环境变量即可生效（node:24-alpine 无系统 tzdata 亦可用）。
ENV TZ=Asia/Shanghai
WORKDIR /app

# 无 npm 依赖：直接拷贝运行文件（前端构建产物 web/dist 随仓库提交，部署不跑构建；P7 起站点根 = web/dist）
COPY package.json ./
COPY server.js ./
# P8.79：P2 模块化后 server.js 依赖 ./server/app，此层缺失则容器启动 MODULE_NOT_FOUND（101 升级 v58→v116 时暴露）
COPY server ./server
COPY lib ./lib
COPY web/dist ./web/dist

# 会话数据目录（建议挂载卷持久化）
VOLUME ["/app/data"]
EXPOSE 8787

CMD ["node", "--no-warnings", "server.js"]
