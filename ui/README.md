# 会会的 shadcn/ui 组件

首次构建在仓库根目录运行以下命令。启动会会时直接使用已生成的网页文件。

```sh
npm --prefix ui ci --ignore-scripts
npm --prefix ui run build
npm --prefix ui run check
```

`sections.tsx` 使用 Button、Input、Textarea 和 InputGroup 组合导航、登录、题图工具栏、提问与复习控件。`build.tsx` 通过 React 的 `renderToStaticMarkup` 写入 `web/index.html` 的三个命名区域。追问发送、复习统计和搜索框的静态模板输出到 `web/ui-controls.js`。个人设置表单单独输出到 `web/profile-form.js`，点击头像时按需加载。请在 `sections.tsx` 修改这些控件，重新构建后用 `check` 核对生成文件。

`registry/` 保存官方组件的原始 TSX 和 MIT 许可证，固定在 [shadcn-ui/ui 提交 0e5b2e6](https://github.com/shadcn-ui/ui/tree/0e5b2e621a9ee4cf6a604bbe6c5c0d5b70561eb4/apps/v4/registry/new-york-v4/ui)。`tsconfig.json` 将注册表导入解析至随仓库保存的源文件。`theme.ts` 将控件的 CSS 类映射到会会样式表，组件提供原生元素、slot、variant 和尺寸属性。Radix 导入指向官方的 React Slot 包。页面交互由现有浏览器模块处理，React 与构建依赖仅在 Node 中运行。

锁文件记录构建时使用的确切依赖和完整性摘要。本地验证环境为 Node.js 24 和 npm 11。
