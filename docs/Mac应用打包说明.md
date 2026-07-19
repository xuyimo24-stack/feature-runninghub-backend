# Mac 应用打包说明

## 生成可发送版本

在项目根目录运行：

```bash
npm run desktop:pack
```

生成结果在：

```text
release/Motexture Prototype-0.1.0-arm64-mac.zip
```

把这个 zip 发给朋友即可。朋友解压后双击 `Motexture Prototype.app` 打开。

## 数据和 API Key

打包文件不会包含本机的 `backend/storage`、生成历史、归档版本、上传素材或 API key。

每个朋友打开 App 后会使用自己电脑上的本地应用数据目录，API key 也需要他们自己在 Setting 页面填写。

## 首次打开提示

当前是未公证的体验版。朋友第一次打开时，macOS 可能提示无法验证开发者。

可以让朋友在 Finder 中右键点击 `Motexture Prototype.app`，选择 `打开`，再确认打开。

## DMG

如果需要 `.dmg`，可以运行：

```bash
npm run desktop:dmg
```

如果 macOS 的镜像工具暂时不可用，优先使用 zip 版本分发。
