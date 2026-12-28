# 第三方组件与许可

本仓库中随源码分发的第三方文件保留各自的版权及许可证。项目根目录的许可证适用于项目自有代码，不替代下列许可。

| 组件 | 用途 | 来源与随附许可 |
| --- | --- | --- |
| Source Han Sans SC VF | 自托管的可变字体子集 | [构建与来源](web/fonts/README.md) · [SIL OFL 1.1](web/fonts/OFL.txt) |
| KaTeX | 数学公式排版 | [MIT](web/vendor/KaTeX-LICENSE.txt) |
| Marked | Markdown 解析 | [许可证和版权声明](web/vendor/marked-LICENSE.txt) |
| Mozilla PDF.js | 浏览器本地 PDF 解析与渲染 | [来源与校验](scripts/pdfjs-5.6.205.md) · [Apache-2.0](web/vendor/pdfjs-5.6.205/LICENSE) |
| PDF.js 附属资源 | 字体、字符映射、颜色配置和解码器 | [字符映射](web/vendor/pdfjs-5.6.205/cmaps/LICENSE) · [颜色配置](web/vendor/pdfjs-5.6.205/iccs/LICENSE) · [字体](web/vendor/pdfjs-5.6.205/standard_fonts/) · [Wasm](web/vendor/pdfjs-5.6.205/wasm/) |
| shadcn/ui | 界面控件源码 | [固定上游版本与构建](ui/README.md) · [MIT](ui/registry/LICENSE.md) |

开发时另外安装的包记录于 [UI 锁文件](ui/package-lock.json) 和 [Worker 锁文件](cloudflare/package-lock.json)。发布编译后的分发包时，应按实际打入的依赖保留相应许可与声明，包括 JPEG 解码器及其底层组件。外部模型、模型权重、服务账号和 API 额度不随项目提供。
