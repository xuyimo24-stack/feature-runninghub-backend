# MotionLab 动画创作前端原型

## 项目简介

这是一个面向 HCI 用户研究的动画创作工具原型，包含 React 前端和本地 Node 后端。Create / Text Edit 使用 Doubao Seedance 生成视频，Motion Edit 使用 RunningHub Wan-Move 工作流。

## 技术栈

- React 19
- Vite 7
- TypeScript
- 浏览器 `localStorage`（保存本机 API key 与界面设置）
- ESLint

## 环境要求

- Node.js 20.19+、22.12+ 或更高兼容版本
- npm

本次交付在 Node.js 25.1.0 下完成安装、构建、预览与检查。

## 安装方式

```bash
npm install
```

## 本地启动

前端 `.env.local`：

```env
VITE_API_BASE_URL=http://localhost:3000
```

分别启动后端和前端：

```bash
npm run dev:backend
npm run dev -- --host 127.0.0.1 --port 5174
```

前后端同域部署时，`VITE_API_BASE_URL` 留空即可。API key 也可以在网页 Setting 中填写。

## 构建与预览

```bash
npm run build
npm run preview
```

构建结果位于 `dist/`。最终公共访问、域名、服务器、多用户隔离和 `dist/` 托管由合作者后端负责。

## 项目目录

```text
src/api/           ApiService、真实 API 和请求客户端
src/types/         稳定的接口、任务、版本、项目和 Gesture 类型
src/hooks/         Session、版本读取和任务轮询
src/utils/         请求 ID、动画下载和项目 JSON 导出
src/components/    保留的原型组件
docs/              中文接口和交接文档
```

## 环境变量

| 变量名 | 必填 | 默认值 | 用途 |
| --- | --- | --- | --- |
| `VITE_API_BASE_URL` | 否 | 空 | 真实后端根地址；同域时留空 |
| `VITE_JOB_POLL_INTERVAL_MS` | 否 | `3000` | 任务状态轮询间隔，单位毫秒 |
| `VITE_MAX_UPLOAD_SIZE_MB` | 否 | `30` | 文件上传的前端预检查上限 |
| `RUNNINGHUB_API_KEY` | 否 | 空 | 后端专用 RunningHub Key；也可在本机控制台设置 |
| `ARK_API_KEY` | 否 | 空 | 后端专用 Seedance Key；也可在本机控制台设置 |
| `RUNNINGHUB_WAN_MOVE_WORKFLOW_ID` | 否 | `2081628606010322945` | 后端使用的 Wan-Move 工作流 |

## 常用命令

```bash
npm run dev
npm run build
npm run preview
npm run lint
npm run study
```

## 新版页面结构

新版桌面工作区使用统一左侧导航和顶部项目栏，核心流程拆分为三个页面：

- `/create`：上传或替换 Reference、输入 Initial Motion Intent、生成与预览完整动画，并通过缩略图时间轴选择 Segment。选中已有动画版本后，可进入两种独立编辑方式。
- `/edit/text`：显示选中 Segment 的动画预览与下方 Control Target，以及 Text Instruction 和生成/应用操作；不包含 Timeline、运动参数快捷项或动捕设置。
- `/edit/motion`：显示选中 Segment 的大尺寸预览与下方 Control Target；右侧依次提供左右手关节、Live Camera / Trajectory Preview、动态 Motion Property、校准与录制状态；不包含 Timeline、Reference、文本编辑或 Mapping Settings。
- `/versions`：独立版本工作区。所有已生成版本以预览卡片共同展示，显示生成来源和关联 Segment；可选择预览，并将版本应用回其对应片段后返回 Create。

本地启动方式保持不变：

```bash
npm install
npm run dev:backend
npm run dev -- --host 127.0.0.1 --port 5174
```

页面使用浏览器 History 路由，默认入口为 `/create`。Create 中的 Segment 与前端记录的版本片段关联会保存到 `sessionStorage`，Text Edit、Motion Edit 和 Versions 通过统一应用状态读取；Versions 与 Export 继续复用已有 API、版本 Hook 和项目 JSON 导出逻辑。

## 临时公网演示

运行研究分享命令：

```bash
npm run study
```

命令会在需要时启动本地后端，构建不含 Setting 的参与者版本，并通过 Cloudflare Tunnel 的 HTTP/2 模式输出一个临时 HTTPS 地址。本机控制台固定为 `http://127.0.0.1:3000/admin`。前端和参与者 API 通过公网入口访问，但管理接口、API Key、研究数据与生成文件仍保留在本机。Cloudflare 进程会在同一个地址内恢复临时网络中断；只有进程彻底退出后脚本才会重新申请地址。分享终端必须保持运行，按 `Ctrl+C` 后地址立即失效。

真实能力边界：

- Create 和 Text Edit 使用 Doubao Seedance 2.0。Create 需要上传 Reference 图片；Text Edit 必须在 Create 成功生成真实视频后才能进入。
- Motion Edit 使用 RunningHub Wan-Move，并读取本机研究控制台中的 prompt、negative prompt、宽高、帧数和帧率。
- Doubao Seedance API Key 与 RunningHub API Key 只保存在 `backend/storage/study-settings.json`，文件权限为仅当前用户可读写。参与者页面不会读取、接收或发送 API Key。
- 本机控制台可以查看参与者、会话、事件、生成、版本和作品数量，并导出 CSV 或完整 JSON。
- Live Camera 在用户点击 `Enable Camera` 后调用浏览器 `getUserMedia()`，需要摄像头权限；拒绝权限时会保留可重试的占位状态。
- 当前手部关键点、Input Path、Mapped Path 和录制轨迹会作为结构化 `GestureData` 传给后端 RunningHub 任务。

## 真实后端接入

合作者应先阅读 [前端交接说明](docs/前端交接说明.md) 和 [接口约定](docs/接口约定.md)，按约定实现 Session、上传、任务、版本和事件接口。

## 安全说明

- 不得在任何 `VITE_` 环境变量中放置 API Key 或服务器密钥。
- 不得在前端代码或浏览器 localStorage 中写入 Doubao、RunningHub、Workflow Secret 或数据库凭据。
- `/admin` 与 `/api/admin/*` 仅允许本机直连；临时分享代理会明确拒绝这些路径。
- 不得把真实用户研究数据、上传文件或导出结果提交进 Git。
- 前端上传限制只是体验层预检查，真实权限和文件限制必须由后端再次验证。

## 已知限制

- 任务进度目前是状态级，而不是百分比级。
- 本地 Gesture 演示使用归一化示例轨迹，真实摄像头/手势采集可继续接入同一 `GestureData`。
- 跨域结果下载是否可用取决于合作者后端的 CORS 和下载响应头。
